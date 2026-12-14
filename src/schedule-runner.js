import { randomUUID } from 'node:crypto';
import { Cron } from './domain/cron.js';
import { ExportError } from './domain/errors.js';

/** @typedef {import('./types.js').ScheduleRow} ScheduleRow */
/** @typedef {import('./types.js').MinimalLogger} MinimalLogger */

/**
 * The schedule tick, run from the worker's loop. One process at a time holds the `schedules` lease
 * (renewed every tick, taken over by another process sharing the database when it lapses); the
 * holder turns every due schedule into an ordinary export job and moves it to its next run in the
 * same transaction, fenced on the run time it read, so a firing is never lost or doubled.
 *
 * - Runs missed while no process held the lease (the service was down, or a crashed holder's lease
 *   had not lapsed yet) follow the schedule's `catchUp`, decided once when this process takes the
 *   lease (start-up or takeover): `none` skips them (recorded in `lastError`), `one` runs once,
 *   `all` queues one job per missed run (the newest {@link CATCH_UP_MAX}). A run due less than
 *   {@link GRACE_MS} ago is not missed: it fires normally. Each continues from now in its time zone.
 * - A firing while the schedule's previous job is still queued or running is skipped (recorded in
 *   `lastError`), so a slow export does not pile up behind itself.
 * - A firing that cannot create its job (the source is no longer configured, a filter no longer
 *   valid) records the reason in `lastError` and keeps the schedule.
 * Each firing is an audit event `atc-export.schedule.run`.
 */
export class ScheduleRunner {
  static LEASE = 'schedules';
  /** How often the tick runs; schedules have minute resolution. */
  static TICK_MS = 5_000;
  static BATCH = 50;
  /** A run this late at takeover still counts as on time (two ticks). */
  static GRACE_MS = 2 * ScheduleRunner.TICK_MS;
  /** Most jobs one `catchUp: 'all'` schedule queues at takeover; older missed runs are dropped. */
  static CATCH_UP_MAX = 100;

  /**
   * @param {object} deps
   * @param {import('./store/schedule-store.js').ScheduleStore} deps.schedules
   * @param {import('./domain/export-service.js').ExportService} deps.exports
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {MinimalLogger} deps.log
   * @param {boolean} deps.enabled   `SCHEDULES_ENABLED`.
   * @param {number} deps.leaseMs    Lease lifetime; another process takes over this long after the holder stops.
   * @param {string} [deps.owner]
   * @param {() => number} [deps.now]
   */
  constructor({ schedules, exports, audit, log, enabled, leaseMs, owner = randomUUID(), now = Date.now }) {
    this.schedules = schedules;
    this.exports = exports;
    this.audit = audit;
    this.log = log;
    this.enabled = enabled;
    this.leaseMs = Math.max(leaseMs, ScheduleRunner.TICK_MS * 3);
    this.owner = owner;
    this.now = now;
    this.lastTick = 0;
    this.counters = { fired: 0, skipped: 0, failed: 0, missed: 0 };
    /** Whether the last tick held the lease; a tick that takes it fresh runs the catch-up pass first. */
    this.holding = false;
  }

  /** Tick when {@link TICK_MS} has passed since the last one. @param {number} now */
  maybeTick(now) {
    if (!this.enabled || now - this.lastTick < ScheduleRunner.TICK_MS) return 0;
    this.lastTick = now;
    return this.tick(now);
  }

  /**
   * Fire every due schedule, when this process holds the lease. Returns the jobs created.
   * @param {number} [now]
   */
  tick(now = this.now()) {
    if (!this.schedules.acquire(ScheduleRunner.LEASE, this.owner, now, now + this.leaseMs)) { this.holding = false; return 0; }
    let created = 0;
    if (!this.holding) { this.holding = true; created += this.#catchUp(now); }
    for (const s of this.schedules.due(now, ScheduleRunner.BATCH)) if (this.#fire(s, now)) created++;
    return created;
  }

  /** Hand the lease back (shutdown), so another process does not wait for it to lapse. */
  stop() {
    this.holding = false;
    try { this.schedules.release(ScheduleRunner.LEASE, this.owner); } catch { /* database already closed */ }
  }

  /**
   * Apply each missed schedule's `catchUp` (see the class note). `one` is left to the normal tick,
   * which fires a due schedule once. Returns the jobs created.
   * @param {number} now
   */
  #catchUp(now) {
    let created = 0;
    /** @type {Set<string>} */
    const seen = new Set();
    for (;;) {
      const batch = this.schedules.due(now - ScheduleRunner.GRACE_MS, ScheduleRunner.BATCH + seen.size).filter((s) => !seen.has(s.id));
      if (batch.length === 0) return created;
      for (const s of batch) {
        seen.add(s.id);
        if (s.catch_up === 'none') this.#skipMissed(s, now);
        else if (s.catch_up === 'all') created += this.#queueMissed(s, now);
      }
    }
  }

  /** @param {ScheduleRow} s @param {number} now */
  #skipMissed(s, now) {
    const next = ScheduleRunner.#next(s, now);
    const since = new Date(/** @type {number} */ (s.next_run_at)).toISOString();
    if (this.schedules.reschedule(s, next, `missed runs since ${since} skipped (catchUp none)`, now)) {
      this.counters.missed++;
      this.log.info({ schedule: s.id, since }, 'missed scheduled runs skipped');
      this.#record(s, 'failure', { skipped: true, reason: 'MISSED', catchUp: 'none', since });
    }
  }

  /**
   * One job per missed run, the newest {@link CATCH_UP_MAX}, in one transaction with the advance.
   * @param {ScheduleRow} s @param {number} now @returns {number}
   */
  #queueMissed(s, now) {
    /** @type {number[]} */
    const due = [];
    let total = 0;
    try {
      const cron = Cron.parse(s.cron);
      for (let t = /** @type {number|null} */ (s.next_run_at); t !== null && t <= now; t = cron.next(t, s.timezone)) {
        total++;
        due.push(t);
        if (due.length > ScheduleRunner.CATCH_UP_MAX) due.shift();
      }
    } catch { /* unparsable cron: the normal tick records it */ }
    if (due.length === 0) return 0;
    const next = ScheduleRunner.#next(s, now);
    const dropped = total - due.length;
    const opts = /** @type {import('./types.js').JobOptions} */ (JSON.parse(s.options));
    /** @type {string[]} */
    const ids = [];
    let superseded = false;
    try {
      this.schedules.transaction(() => {
        for (let i = 0; i < due.length; i++) ids.push(this.exports.create({ source: s.source, format: s.format, filters: JSON.parse(s.filters), csv: opts.csv, columns: opts.columns, compress: opts.compress, notifyEmail: s.notify_email ?? undefined }, s.created_by, 'admin', { scheduleId: s.id }).id);
        const note = dropped ? `${dropped} older missed runs dropped (catchUp all keeps ${ScheduleRunner.CATCH_UP_MAX})` : null;
        if (!this.schedules.advance(s, { nextRunAt: next, jobId: /** @type {string} */ (ids.at(-1)), error: note, runs: ids.length }, now)) { superseded = true; throw new Error('superseded'); }
      });
    } catch (err) {
      if (superseded) return 0;
      const message = err instanceof Error ? err.message : String(err);
      if (this.schedules.advance(s, { nextRunAt: next, jobId: null, error: `missed runs not queued: ${message}`.slice(0, 500) }, now)) {
        this.counters.failed++;
        this.log.warn({ schedule: s.id, err: message }, 'missed scheduled exports not created');
        this.#record(s, 'failure', { reason: err instanceof ExportError ? err.code : 'ERROR', catchUp: 'all' });
      }
      return 0;
    }
    this.counters.fired += ids.length;
    this.log.info({ schedule: s.id, jobs: ids.length, dropped }, 'missed scheduled exports queued');
    for (let i = 0; i < ids.length; i++) this.#record(s, 'success', { job: ids[i], source: s.source, format: s.format, catchUp: 'all', dueAt: new Date(due[i]).toISOString() });
    return ids.length;
  }

  /** Next run after `now` in the schedule's zone; null for a cron the parser no longer takes. @param {ScheduleRow} s @param {number} now */
  static #next(s, now) {
    try { return Cron.parse(s.cron).next(now, s.timezone); } catch { return null; }
  }

  /** @param {ScheduleRow} s @param {number} now @returns {boolean} whether a job was created */
  #fire(s, now) {
    const next = ScheduleRunner.#next(s, now);
    const previous = s.last_job_id ? this.schedules.jobStatus(s.last_job_id) : undefined;
    if (previous === 'queued' || previous === 'running') {
      if (this.schedules.advance(s, { nextRunAt: next, jobId: null, error: `skipped at ${new Date(now).toISOString()}: the previous export ${s.last_job_id} is still ${previous}` }, now)) {
        this.counters.skipped++;
        this.#record(s, 'failure', { skipped: true, previous: s.last_job_id });
      }
      return false;
    }
    const opts = /** @type {import('./types.js').JobOptions} */ (JSON.parse(s.options));
    /** @type {import('./types.js').JobRow|null} */
    let job = null;
    let superseded = false;
    try {
      this.schedules.transaction(() => {
        job = this.exports.create({ source: s.source, format: s.format, filters: JSON.parse(s.filters), csv: opts.csv, columns: opts.columns, compress: opts.compress, notifyEmail: s.notify_email ?? undefined }, s.created_by, 'admin', { scheduleId: s.id });
        if (!this.schedules.advance(s, { nextRunAt: next, jobId: job.id, error: null }, now)) { superseded = true; throw new Error('superseded'); }
      });
    } catch (err) {
      if (superseded) return false; // changed or fired by another process since it was read: nothing was written
      const message = err instanceof Error ? err.message : String(err);
      if (this.schedules.advance(s, { nextRunAt: next, jobId: null, error: message.slice(0, 500) }, now)) {
        this.counters.failed++;
        this.log.warn({ schedule: s.id, err: message }, 'scheduled export not created');
        this.#record(s, 'failure', { reason: err instanceof ExportError ? err.code : 'ERROR' });
      }
      return false;
    }
    const created = /** @type {import('./types.js').JobRow} */ (/** @type {unknown} */ (job));
    this.counters.fired++;
    this.log.info({ schedule: s.id, job: created.id, next: next === null ? null : new Date(next).toISOString() }, 'scheduled export queued');
    this.#record(s, 'success', { job: created.id, source: s.source, format: s.format });
    return true;
  }

  /** @param {ScheduleRow} s @param {'success'|'failure'} outcome @param {Record<string, unknown>} meta */
  #record(s, outcome, meta) {
    this.audit?.record({ action: 'atc-export.schedule.run', outcome, actor: { type: 'service', id: 'atc-export' }, target: { type: 'schedule', id: s.id }, meta });
  }
}
