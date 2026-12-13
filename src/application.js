import { Config } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Database } from './db.js';
import { ExportService } from './domain/export-service.js';
import { ExportApi } from './http/export-api.js';
import { MediaClient } from './net/media-client.js';
import { CompletionEvents } from './net/completion-events.js';
import { Notifier } from './net/notifier.js';
import { ServiceHttp } from './net/service-http.js';
import { SourceRegistry } from './sources/registry.js';
import { JobStore } from './store/job-store.js';
import { ScheduleStore } from './store/schedule-store.js';
import { ScheduleService } from './domain/schedule-service.js';
import { ScheduleRunner } from './schedule-runner.js';
import { Worker } from './worker.js';

/** Composition root: wires configuration, storage, domain, HTTP and the worker, and owns the process lifecycle. */
export class Application {
  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.jobs = new JobStore(this.db);
    const w = config.worker;
    const http = (/** @type {string} */ id, /** @type {import('./types.js').Upstream} */ upstream) => new ServiceHttp({ id, upstream, timeoutMs: w.upstreamTimeoutMs, retries: w.requestRetries });
    this.sources = SourceRegistry.fromConfig(config.sources, { timeoutMs: w.upstreamTimeoutMs, retries: w.requestRetries });
    this.media = new MediaClient(http('atc-media', config.media));
    this.notifier = new Notifier(config.notify ? http('atc-notify', config.notify) : null, config.appName);
    this.events = new CompletionEvents({ webhook: config.completionWebhook, webhookOut: config.webhookOut ? http('atc-webhook-out', config.webhookOut) : null, timeoutMs: w.upstreamTimeoutMs, retries: w.requestRetries });
    this.service = new ExportService({ jobs: this.jobs, sources: this.sources, media: this.media, notifier: this.notifier, options: w, limits: config.limits, log: /** @type {any} */ (console) });
    this.scheduleStore = new ScheduleStore(this.db);
    this.schedules = new ScheduleService({ schedules: this.scheduleStore, exports: this.service, max: config.schedules.max });
    /** @type {Worker|null} */
    this.worker = null;
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  /**
   * The ordered shutdown steps (core README "Shutdown order"): HTTP drains, then the worker (which
   * also runs the schedule tick and hands the schedule lease back), then the audit backlog, then the database.
   * @param {{ warn: (o: object, m: string) => void }} log
   * @returns {(() => void|Promise<void>)[]}
   */
  shutdownSteps(log) {
    return [
      async () => { await this.app?.close(); },
      async () => { await this.worker?.stop(); },
      async () => { const left = await this.audit.drain({ timeoutMs: this.config.auditDrainMs }); if (left.pending) log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
      () => this.audit.close(),
      () => this.db.close(),
    ];
  }

  async start() {
    const { config } = this;
    // The worker logs through Fastify's logger, so the app is built first with a placeholder worker reference.
    const runner = new ScheduleRunner({ schedules: this.scheduleStore, exports: this.service, audit: this.audit, log: console, enabled: config.schedules.enabled, leaseMs: config.worker.leaseMs });
    const worker = new Worker({ jobs: this.jobs, sources: this.sources, media: this.media, notifier: this.notifier, events: this.events, schedules: runner, log: console, options: config.worker, limits: config.limits });
    this.worker = worker;
    const api = new ExportApi({ config, audit: this.audit, service: this.service, schedules: this.schedules, runner, jobs: this.jobs, sources: this.sources, worker, db: this.db, version: this.version });
    const app = await api.build();
    this.app = app;
    worker.log = app.log.child({ component: 'worker' });
    runner.log = app.log.child({ component: 'schedules' });
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: this.shutdownSteps(app.log),
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.audit.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, sources: Object.keys(config.sources), notify: config.notify !== null, completionEvents: this.events.enabled }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    await worker.prepare();
    worker.start();
    if (process.send) process.send('ready'); // PM2 wait_ready
  }
}
