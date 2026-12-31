import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGzip } from 'node:zlib';
import { Encoder } from './domain/encoder.js';
import { ExportError } from './domain/errors.js';
import { XlsxPackage } from './output/xlsx-package.js';
import { ZlibStream } from './output/zlib-stream.js';

/** @typedef {import('./types.js').JobRow} JobRow */
/** @typedef {import('./types.js').MinimalLogger} MinimalLogger */
/** @typedef {'shutdown'|'cancel'|'lease'} StopReason */

/**
 * Background loop: claims due export jobs up to the concurrency limit, pages through the source,
 * encodes rows and streams them into a private media file, then records the outcome. A heartbeat
 * renews each job's lease and picks up cancel requests while it runs. Leases that expire (a crash
 * or a hung worker) are reclaimed; transient upstream failures are retried with backoff; finished
 * jobs and their files are deleted after the retention window.
 *
 * Lease ownership follows atc-webhook-out: `claim()` hands out an `owner_token` + `lease_until`,
 * the heartbeat renews it, and every finishing write is fenced on that token.
 *
 * Several worker processes may share one SQLite file on one host (same `DB_PATH` and `SPOOL_DIR`):
 * claims are `BEGIN IMMEDIATE` transactions, so a job goes to one claimant; every run is keyed by its
 * owner token (`inFlight`, the spool file name), so a run that lost its lease and a new run of the
 * same job never write the same file; recovery takes only jobs whose lease expired, never a job a
 * live process still renews.
 */
export class Worker {
  static MAINTENANCE_INTERVAL_MS = 3_600_000;
  static CHUNK_BYTES = 64 * 1024;

  /**
   * @param {object} deps
   * @param {import('./store/job-store.js').JobStore} deps.jobs
   * @param {import('./sources/registry.js').SourceRegistry} deps.sources
   * @param {import('./net/media-client.js').MediaClient} deps.media
   * @param {import('./net/notifier.js').Notifier} deps.notifier
   * @param {MinimalLogger} deps.log
   * @param {import('./types.js').WorkerOptions} deps.options
   * @param {import('./types.js').Limits} deps.limits
   * @param {import('./net/completion-events.js').CompletionEvents|null} [deps.events]  export.completed / export.failed announcements.
   * @param {import('./schedule-runner.js').ScheduleRunner|null} [deps.schedules]  The schedule tick, run before each claim.
   * @param {() => number} [deps.now]
   */
  constructor({ jobs, sources, media, notifier, log, options, limits, events = null, schedules = null, now = Date.now }) {
    this.schedules = schedules;
    this.events = events;
    /** Completion events of jobs finished outside a run (expired leases); awaited by stop() within DRAIN_MS. @type {Set<Promise<void>>} */
    this.announcing = new Set();
    this.announceAbort = new AbortController();
    this.jobs = jobs;
    this.sources = sources;
    this.media = media;
    this.notifier = notifier;
    this.log = log;
    this.options = options;
    this.limits = limits;
    this.now = now;
    this.running = false;
    this.claiming = true;
    /** @type {Promise<void>|null} */
    this.loop = null;
    this.abort = new AbortController();
    /** Runs of this process by owner token (one claim = one token = one spool file). @type {Map<string, { id: string, controller: AbortController, done: Promise<void> }>} */
    this.inFlight = new Map();
    this.lastMaintenance = 0;
    this.counters = { succeeded: 0, failed: 0, retried: 0, cancelled: 0, purged: 0, rows: 0, bytes: 0, resumed: 0, event_sent: 0, event_failed: 0 };
  }

  /** Create the spool directory; call once before {@link start}. */
  async prepare() {
    await mkdir(this.options.spoolDir, { recursive: true, mode: 0o700 });
    return this;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.claiming = true;
    this.abort = new AbortController();
    this.announceAbort = new AbortController();
    this.recover();
    this.loop = this.#run();
    this.log.info({ concurrency: this.options.concurrency, pollMs: this.options.pollMs, leaseMs: this.options.leaseMs }, 'worker started');
  }

  /**
   * Stop claiming, hand running jobs back to the queue (their attempt is not counted, their partial
   * upload is discarded by media) and wait for them, bounded by `drainMs`.
   */
  async stop() {
    if (!this.running) return;
    this.running = false;
    this.claiming = false;
    this.abort.abort();
    await this.loop;
    this.schedules?.stop();
    for (const f of this.inFlight.values()) f.controller.abort('shutdown');
    const drainAbort = new AbortController();
    const outcome = await Promise.race([
      Promise.allSettled([...[...this.inFlight.values()].map((f) => f.done), ...this.announcing]).then(() => 'drained'),
      sleep(this.options.drainMs, undefined, { signal: drainAbort.signal }).then(() => 'timed-out').catch(() => 'timed-out'),
    ]);
    drainAbort.abort();
    // Completion events still being delivered are abandoned (recorded as failed where possible).
    if (outcome === 'timed-out') this.announceAbort.abort();
    if (outcome === 'timed-out') this.log.error({ inFlight: this.inFlight.size }, 'drain timed out; their leases expire and they are reclaimed by the next pass of any worker');
    this.loop = null;
    this.log.info('worker stopped');
  }

  /**
   * At startup: jobs whose lease already expired (a process that crashed) are queued again or
   * failed. A `running` job with a live lease may belong to another worker process on the same
   * database, so it is left alone; if its process is gone, the lease runs out within `LEASE_MS` and
   * the regular pass reclaims it.
   */
  recover() {
    const r = this.jobs.reclaimExpired(this.now(), 'interrupted: the worker that ran it stopped renewing its lease');
    if (r.length) this.log.warn({ n: r.length }, 'recovered export jobs interrupted by a previous process');
    this.#announceFailed(r);
    return r;
  }

  /** Ids of the jobs this process runs now. */
  runningIds() {
    return [...this.inFlight.values()].map((f) => f.id);
  }

  /** One pass, awaiting the jobs it started (tests). @param {number} [now] */
  async tick(now = this.now()) {
    this.#pass(now);
    await Promise.allSettled([...[...this.inFlight.values()].map((f) => f.done), ...this.announcing]);
  }

  /** @param {number} now */
  #pass(now) {
    const reclaimed = this.jobs.reclaimExpired(now, 'lease expired');
    if (reclaimed.length) this.log.warn({ jobs: reclaimed }, 'reclaimed export jobs with an expired lease');
    this.#announceFailed(reclaimed);
    if (now - this.lastMaintenance >= Worker.MAINTENANCE_INTERVAL_MS) { this.lastMaintenance = now; void this.purge(now); }
    if (!this.claiming) return;
    // Scheduled exports become ordinary queued jobs first, so this pass can already claim them.
    if (this.schedules) { try { this.schedules.maybeTick(now); } catch (err) { this.log.error({ err }, 'schedule tick failed'); } }
    // A job still running here is never claimed again by this process, even after its lease expired
    // (an event-loop stall): the fenced old run ends on its next heartbeat and the job is claimed
    // afresh on a later pass. Another process may claim it meanwhile; its run has its own token and
    // spool file, so the two never touch the same bytes.
    for (const job of this.jobs.claim(now, this.options.concurrency - this.inFlight.size, this.options.leaseMs, this.runningIds())) {
      const token = /** @type {string} */ (job.owner_token);
      const controller = new AbortController();
      const done = this.#execute(job, controller).finally(() => this.inFlight.delete(token));
      this.inFlight.set(token, { id: job.id, controller, done });
    }
  }

  async #run() {
    while (this.running) {
      try { this.#pass(this.now()); } catch (err) { this.log.error({ err }, 'worker pass failed'); }
      try { await sleep(this.options.pollMs, undefined, { signal: this.abort.signal }); } catch { /* stopping */ }
    }
  }

  /**
   * Jobs an expired lease failed for good get their `export.failed` event too. Only the process whose
   * transaction made the transition sees `failed` here, so the event goes out once.
   * @param {{ id: string, outcome: string }[]} reclaimed
   */
  #announceFailed(reclaimed) {
    for (const r of reclaimed) {
      if (r.outcome !== 'failed') continue;
      const p = this.#announce(r.id).finally(() => this.announcing.delete(p));
      this.announcing.add(p);
    }
  }

  /**
   * Deliver the completion event of a finished job and record the outcome on it. Never throws.
   * @param {string} id
   */
  async #announce(id) {
    if (!this.events?.enabled) return;
    const job = this.jobs.get(id);
    if (!job) return;
    try {
      if (await this.events.publish(job, this.announceAbort.signal)) { this.jobs.setEvent(id, 'sent', this.now()); this.counters.event_sent++; }
    } catch (err) {
      this.counters.event_failed++;
      this.log.warn({ err: err instanceof Error ? err.message : String(err), job: id }, 'completion event not delivered');
      try { this.jobs.setEvent(id, 'failed', this.now()); } catch { /* database closed during shutdown */ }
    }
  }

  /** @param {number} attempts */
  static retryDelayMs(attempts) {
    return Math.min(600_000, 30_000 * 2 ** Math.max(0, attempts - 1));
  }

  /** Spool file name of one run: job id, owner token, format. @param {JobRow} job */
  static spoolName(job) {
    return `${job.id}.${job.owner_token}.${job.format}`;
  }

  /** Spool file of a run. @param {JobRow} job */
  spoolPath(job) {
    return join(this.options.spoolDir, Worker.spoolName(job));
  }

  /**
   * Take over the spool file of the checkpointed run: copy it under this run's name and cut it back
   * to the checkpoint. A copy, not a rename: the old run may still hold the file open (a lost lease
   * it has not noticed yet) and would keep appending to a renamed file. The old file is removed
   * afterwards (an open handle keeps its bytes until it closes). False when the old file is gone or
   * shorter than the checkpoint: the export then starts over.
   * @param {JobRow} job @param {string} path
   */
  async #adopt(job, path) {
    const previous = job.checkpoint_spool ? join(this.options.spoolDir, job.checkpoint_spool) : null;
    if (!previous || job.checkpoint_bytes === null) return false;
    try {
      if ((await stat(previous)).size < Number(job.checkpoint_bytes)) return false;
      if (previous !== path) await copyFile(previous, path);
    } catch {
      return false;
    }
    const ok = await Worker.#truncate(path, Number(job.checkpoint_bytes));
    if (ok && previous !== path) await rm(previous, { force: true }).catch(() => {});
    return ok;
  }

  /**
   * File extension and the content type sent to media for a format and compression.
   * @param {import('./types.js').Format} format @param {'gzip'} [compress]
   */
  static output(format, compress) {
    if (format === 'xlsx') return { extension: 'xlsx', contentType: XlsxPackage.CONTENT_TYPE };
    if (compress === 'gzip') return { extension: `${format}.gz`, contentType: 'application/gzip' };
    return { extension: format, contentType: format === 'csv' ? 'text/csv' : 'application/x-ndjson' };
  }

  /**
   * The upload body: the spool file as it is, gzipped, or wrapped into an XLSX package. Streamed
   * in {@link CHUNK_BYTES} chunks; nothing is held whole in memory.
   * @param {string} path @param {import('./types.js').Format} format @param {'gzip'|undefined} compress @param {Date} now
   * @returns {AsyncIterable<Uint8Array>}
   */
  static body(path, format, compress, now) {
    const spool = /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (createReadStream(path, { highWaterMark: Worker.CHUNK_BYTES })));
    if (format === 'xlsx') return XlsxPackage.stream(spool, now);
    if (compress === 'gzip') return ZlibStream.pipe(spool, createGzip());
    return spool;
  }

  /**
   * Pages the source into a local spool file, checkpointing after every page, then streams the file
   * to media. A rerun (transient failure, restart, lost lease) truncates the spool to the last
   * checkpoint and continues from the saved cursor instead of reading the source from the start.
   * @param {JobRow} job
   * @param {AbortController} controller
   */
  async #execute(job, controller) {
    const token = /** @type {string} */ (job.owner_token);
    const signal = controller.signal;
    const progress = { rows: 0, bytes: 0 };
    const path = this.spoolPath(job);
    const beat = () => {
      if (signal.aborted) return;
      const now = this.now();
      if (!this.jobs.heartbeat(job.id, token, now + this.options.leaseMs, progress.rows, progress.bytes, now)) controller.abort('lease');
      else if (this.jobs.cancelRequested(job.id)) controller.abort('cancel');
    };
    const timer = setInterval(beat, this.options.heartbeatMs);
    timer.unref();
    const cleanup = async () => { this.jobs.clearCheckpoint(job.id); await rm(path, { force: true }).catch(() => {}); };
    const spool = Worker.spoolName(job);
    try {
      const source = this.sources.get(job.source);
      const filters = /** @type {Record<string, string>} */ (JSON.parse(job.filters));
      const opts = /** @type {import('./types.js').JobOptions} */ (JSON.parse(job.options));
      const encoder = new Encoder(job.format, opts.columns ?? Encoder.allColumns(source.columns), opts.csv, { project: Boolean(opts.columns) });
      // One worksheet holds 1 048 576 rows, the header included.
      const maxRows = job.format === 'xlsx' ? Math.min(this.limits.maxRows, Encoder.XLSX_MAX_ROWS - 1) : this.limits.maxRows;
      /** @type {string|null} */ let cursor = null;
      let spooled = false;
      if (job.checkpoint_bytes !== null && await this.#adopt(job, path)) {
        progress.rows = Number(job.checkpoint_rows);
        progress.bytes = Number(job.checkpoint_bytes);
        cursor = job.checkpoint_cursor;
        spooled = cursor === null;
        this.counters.resumed++;
        this.log.info({ job: job.id, rows: progress.rows, bytes: progress.bytes }, 'export resumed from its checkpoint');
      } else {
        const header = Buffer.from(encoder.header(), 'utf8');
        await writeFile(path, header, { mode: 0o600 });
        progress.bytes = header.length;
      }
      const fh = await open(path, 'a');
      try {
        /** @param {Record<string, unknown>[]} rows */
        const append = async (rows) => {
          let text = '';
          for (const row of rows) {
            if (++progress.rows > maxRows) throw new ExportError('TOO_MANY_ROWS', maxRows < this.limits.maxRows ? `export exceeds the ${maxRows} data rows of one XLSX sheet; narrow the filters or use CSV` : `export exceeds EXPORT_MAX_ROWS (${this.limits.maxRows}); narrow the filters`);
            text += encoder.line(row);
          }
          const b = Buffer.from(text, 'utf8');
          if (progress.bytes + b.length > this.limits.maxBytes) throw new ExportError('TOO_LARGE', `export exceeds EXPORT_MAX_BYTES (${this.limits.maxBytes} bytes); narrow the filters`);
          await Worker.writeAll(fh, b);
          progress.bytes += b.length;
        };
        if (!spooled) {
          for await (const page of source.pages(filters, signal, cursor)) {
            await append(page.items);
            await fh.datasync();
            if (!this.jobs.checkpoint(job.id, token, { cursor: page.next, rows: progress.rows, bytes: progress.bytes, spool }, this.now())) controller.abort('lease');
            beat();
            signal.throwIfAborted();
          }
        }
      } finally {
        await fh.close();
      }
      signal.throwIfAborted();
      if (progress.rows === 0 && job.format === 'ndjson') {
        if (this.#finish(job, token, () => this.jobs.succeed(job.id, token, { rows: 0, bytes: 0, fileId: null, fileName: null }, this.now()), 'succeeded', progress)) { await cleanup(); await this.#announce(job.id); }
        return;
      }
      const out = Worker.output(job.format, opts.compress);
      const fileName = `${job.source.replace(/^atc-/, '')}-export-${new Date(job.created_at).toISOString().slice(0, 10)}-${job.id}.${out.extension}`;
      const file = await this.media.upload(Worker.body(path, job.format, opts.compress, new Date(this.now())), fileName, signal, this.options.uploadTimeoutMs, out.contentType);
      // `bytes` is the stored file: the compressed size for gzip and XLSX, the spool size otherwise.
      const result = { rows: progress.rows, bytes: Number.isSafeInteger(file.size) && file.size > 0 ? file.size : progress.bytes, fileId: file.id, fileName: file.name };
      if (!this.#finish(job, token, () => this.jobs.succeed(job.id, token, result, this.now()), 'succeeded', progress)) {
        // Lease lost after the upload: the new owner will produce its own file, this one is an orphan.
        this.jobs.oweFile(file.id, job.id, this.now());
        await this.#removeOwedFile(file.id);
        return;
      }
      await cleanup();
      if (job.notify_email && this.notifier.enabled) {
        try { await this.notifier.exportReady(job, result); this.jobs.setNotify(job.id, 'sent', this.now()); }
        catch (err) { this.jobs.setNotify(job.id, 'failed', this.now()); this.log.warn({ err, job: job.id }, 'export notification failed'); }
      }
      await this.#announce(job.id);
    } catch (err) {
      const reason = /** @type {StopReason|undefined} */ (signal.aborted ? signal.reason : undefined);
      const now = this.now();
      // Shutdown, a lost lease and a transient failure keep the spool and checkpoint: the next run resumes.
      if (reason === 'shutdown') { this.jobs.release(job.id, token, now); return; }
      if (reason === 'lease') {
        this.log.warn({ job: job.id }, 'lease lost; another worker owns this export now');
        // Keep this run's spool only while the job's checkpoint still points at it (the next run adopts it).
        if (this.jobs.get(job.id)?.checkpoint_spool !== spool) await rm(path, { force: true }).catch(() => {});
        return;
      }
      if (reason === 'cancel') { if (this.#finish(job, token, () => this.jobs.cancelled(job.id, token, progress, now), 'cancelled', progress)) await cleanup(); return; }
      // A programming error (TypeError, SyntaxError, …) will not heal by itself: retrying it would only
      // burn every attempt. Anything else unknown is treated as a transient upstream problem.
      const programming = err instanceof TypeError || err instanceof SyntaxError || err instanceof RangeError || err instanceof ReferenceError;
      const e = err instanceof ExportError ? err : new ExportError('UPSTREAM_ERROR', err instanceof Error ? err.message : String(err), { transient: !programming });
      if (e.transient && job.attempts < job.max_attempts) {
        this.jobs.requeue(job.id, token, now + Worker.retryDelayMs(job.attempts), { code: e.code, message: e.message }, now);
        this.counters.retried++;
        this.log.warn({ job: job.id, attempt: job.attempts, code: e.code, err: e.message }, 'export failed transiently; retrying later');
        return;
      }
      const failed = this.#finish(job, token, () => this.jobs.fail(job.id, token, { rows: progress.rows, bytes: progress.bytes, code: e.code, message: e.message }, now), 'failed', progress);
      this.log.warn({ job: job.id, code: e.code, err: e.message }, 'export failed');
      if (failed) { await cleanup(); await this.#announce(job.id); }
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * Write all of `data`: one `write` may store less than it was given, and the checkpoint counts on every byte.
   * @param {import('node:fs/promises').FileHandle} fh @param {Buffer} data
   */
  static async writeAll(fh, data) {
    for (let done = 0; done < data.length;) {
      const { bytesWritten } = await fh.write(data, done, data.length - done);
      if (bytesWritten === 0) throw new Error('the spool file takes no more data');
      done += bytesWritten;
    }
  }

  /**
   * Cut a spool file back to its checkpoint. False when the file is missing or shorter (another
   * disk, or wiped): the export then starts over.
   * @param {string} path @param {number} bytes
   */
  static async #truncate(path, bytes) {
    try {
      if ((await stat(path)).size < bytes) return false;
      await truncate(path, bytes);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {JobRow} job @param {string} _token @param {() => boolean} write
   * @param {'succeeded'|'failed'|'cancelled'} outcome @param {{ rows: number, bytes: number }} progress
   */
  #finish(job, _token, write, outcome, progress) {
    const ok = write();
    if (!ok) { this.log.warn({ job: job.id, outcome }, 'lease lost before the outcome was recorded'); return false; }
    this.counters[outcome] += 1;
    if (outcome === 'succeeded') { this.counters.rows += progress.rows; this.counters.bytes += progress.bytes; }
    return true;
  }

  /**
   * Retention: finished jobs older than the window, file first, then the row. A file that cannot be
   * deleted now keeps its row for the next run.
   * @param {number} [now]
   */
  async purge(now = this.now()) {
    let purged = 0;
    try {
      for (const job of this.jobs.purgeable(now - this.limits.retentionDays * 86_400_000, 500)) {
        try {
          if (job.file_id) await this.media.delete(job.file_id);
          if (this.jobs.delete(job.id)) purged++;
        } catch (err) {
          this.log.warn({ err, job: job.id }, 'retention: export file not deleted yet');
        }
      }
      if (purged) this.log.info({ purged }, 'retention removed export jobs');
      for (const f of this.jobs.owedFiles(500)) await this.#removeOwedFile(f.file_id);
      // Spool files of jobs that are no longer queued or running (deleted rows, crashes between steps).
      // Files of active jobs stay, whichever process runs them; a superseded run's file is removed by
      // the run that adopted it.
      const active = this.jobs.activeIds();
      for (const name of await readdir(this.options.spoolDir).catch(() => /** @type {string[]} */ ([]))) {
        if (!active.has(name.split('.')[0])) await rm(join(this.options.spoolDir, name), { force: true }).catch(() => {});
      }
      this.counters.purged += purged;
    } catch (err) {
      this.log.error({ err }, 'retention failed');
    }
    return purged;
  }

  /** Remove a file no job points at; when media cannot, it stays noted for the next maintenance. @param {string} fileId */
  async #removeOwedFile(fileId) {
    try {
      await this.media.delete(fileId);
      this.jobs.fileGone(fileId);
    } catch (err) {
      this.log.warn({ err, fileId }, 'file of a deleted export not removed from media yet');
    }
  }
}
