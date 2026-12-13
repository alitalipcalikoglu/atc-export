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
 * - Missed runs (the service was down) fire once, then the schedule continues from now.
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
    this.counters = { fired: 0, skipped: 0, failed: 0 };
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
    if (!this.schedules.acquire(ScheduleRunner.LEASE, this.owner, now, now + this.leaseMs)) return 0;
    let created = 0;
    for (const s of this.schedules.due(now, ScheduleRunner.BATCH)) if (this.#fire(s, now)) created++;
    return created;
  }

  /** Hand the lease back (shutdown), so another process does not wait for it to lapse. */
  stop() {
    try { this.schedules.release(ScheduleRunner.LEASE, this.owner); } catch { /* database already closed */ }
  }

  /** @param {ScheduleRow} s @param {number} now @returns {boolean} whether a job was created */
  #fire(s, now) {
    /** @type {number|null} */
    let next = null;
    try { next = Cron.parse(s.cron).next(now); } catch { /* stored before a parser change: stop firing it */ }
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
