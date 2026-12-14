import { Ids } from '@atc-web/atc-service-core/ids';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').ScheduleRow} ScheduleRow */

/** Persistence of export schedules and the named leases processes take turns with. */
export class ScheduleStore {
  static COLUMNS = 'id, name, cron, timezone, catch_up, source, format, filters, options, notify_email, enabled, next_run_at, last_run_at, last_job_id, last_error, runs, created_by, created_at, updated_at';
  /** Fields {@link update} may change. */
  static MUTABLE = /** @type {const} */ (['name', 'cron', 'timezone', 'catch_up', 'source', 'format', 'filters', 'options', 'notify_email', 'enabled', 'next_run_at']);

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const C = ScheduleStore.COLUMNS;
    this.stmt = {
      insert: db.prepare('INSERT INTO schedules (id, name, cron, timezone, catch_up, source, format, filters, options, notify_email, enabled, next_run_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      get: db.prepare(`SELECT ${C} FROM schedules WHERE id = ?`),
      count: db.prepare('SELECT COUNT(*) AS n FROM schedules'),
      due: db.prepare(`SELECT ${C} FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?`),
      // Fenced on the run time read by the tick: a schedule another process already advanced is not run twice.
      advance: db.prepare('UPDATE schedules SET next_run_at = ?, last_run_at = ?, last_job_id = COALESCE(?, last_job_id), last_error = ?, runs = runs + ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?'),
      // Same fence; moves the schedule on without a run (missed runs skipped by catchUp 'none').
      reschedule: db.prepare('UPDATE schedules SET next_run_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?'),
      delete: db.prepare('DELETE FROM schedules WHERE id = ?'),
      acquire: db.prepare('INSERT INTO leases (name, owner, until) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET owner = excluded.owner, until = excluded.until WHERE leases.owner = excluded.owner OR leases.until < ?'),
      release: db.prepare('DELETE FROM leases WHERE name = ? AND owner = ?'),
      jobStatus: db.prepare('SELECT status FROM jobs WHERE id = ?'),
    };
  }

  static #lastIdMs = 0;

  /** Time-ordered id, strictly increasing within this process (the list's tie-breaker within one millisecond). @param {number} now */
  static newId(now) {
    const ms = Math.max(now, ScheduleStore.#lastIdMs + 1);
    ScheduleStore.#lastIdMs = ms;
    return Ids.create('sch', ms);
  }

  /**
   * @param {{ name: string|null, cron: string, timezone: string, catchUp: 'none'|'one'|'all', source: string, format: string, filters: Record<string, string>, options: import('../types.js').JobOptions, notifyEmail: string|null, enabled: boolean, nextRunAt: number|null, createdBy: string }} s
   * @param {number} now
   * @returns {ScheduleRow}
   */
  insert(s, now) {
    const id = ScheduleStore.newId(now);
    this.stmt.insert.run(id, s.name, s.cron, s.timezone, s.catchUp, s.source, s.format, JSON.stringify(s.filters), JSON.stringify(s.options), s.notifyEmail, s.enabled ? 1 : 0, s.nextRunAt, s.createdBy, now, now);
    return /** @type {ScheduleRow} */ (this.get(id));
  }

  /** @param {string} id @returns {ScheduleRow|undefined} */
  get(id) {
    return /** @type {ScheduleRow|undefined} */ (this.stmt.get.get(id));
  }

  count() {
    return Number(/** @type {{ n: number }} */ (this.stmt.count.get()).n);
  }

  /**
   * Newest first, keyset over `(created_at, id)`.
   * @param {{ enabled?: boolean, source?: string, after?: { at: number, id: string }, limit: number }} q
   * @returns {ScheduleRow[]}
   */
  list({ enabled, source, after, limit }) {
    const where = [];
    /** @type {(string|number)[]} */
    const args = [];
    if (enabled !== undefined) { where.push('enabled = ?'); args.push(enabled ? 1 : 0); }
    if (source) { where.push('source = ?'); args.push(source); }
    if (after) { where.push('(created_at < ? OR (created_at = ? AND id < ?))'); args.push(after.at, after.at, after.id); }
    args.push(limit);
    return /** @type {ScheduleRow[]} */ (this.db.prepare(`SELECT ${ScheduleStore.COLUMNS} FROM schedules ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args));
  }

  /**
   * @param {string} id
   * @param {Partial<Record<typeof ScheduleStore.MUTABLE[number], string|number|null>>} fields
   * @param {number} now
   */
  update(id, fields, now) {
    const keys = Object.keys(fields).filter((k) => /** @type {readonly string[]} */ (ScheduleStore.MUTABLE).includes(k));
    if (keys.length === 0) return this.get(id);
    const values = keys.map((k) => /** @type {string|number|null} */ (/** @type {Record<string, unknown>} */ (fields)[k]));
    this.db.prepare(`UPDATE schedules SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now, id);
    return this.get(id);
  }

  /** @param {string} id */
  delete(id) {
    return Number(this.stmt.delete.run(id).changes) === 1;
  }

  /** @param {number} now @param {number} limit @returns {ScheduleRow[]} */
  due(now, limit) {
    return /** @type {ScheduleRow[]} */ (this.stmt.due.all(now, limit));
  }

  /**
   * Record one firing and move the schedule to its next run. False when the schedule changed or
   * another process advanced it since it was read.
   * @param {ScheduleRow} s
   * @param {{ nextRunAt: number|null, jobId: string|null, error: string|null, runs?: number }} r  `runs`: jobs created (default 1 with a job, 0 without).
   * @param {number} now
   */
  advance(s, r, now) {
    return Number(this.stmt.advance.run(r.nextRunAt, now, r.jobId, r.error, r.runs ?? (r.jobId ? 1 : 0), now, s.id, s.next_run_at).changes) === 1;
  }

  /**
   * Move the schedule to `nextRunAt` without recording a run. False when it changed since it was read.
   * @param {ScheduleRow} s @param {number|null} nextRunAt @param {string|null} error @param {number} now
   */
  reschedule(s, nextRunAt, error, now) {
    return Number(this.stmt.reschedule.run(nextRunAt, error, now, s.id, s.next_run_at).changes) === 1;
  }

  /** Status of a job, or undefined once it is gone. @param {string} id @returns {string|undefined} */
  jobStatus(id) {
    return /** @type {{ status: string }|undefined} */ (this.stmt.jobStatus.get(id))?.status;
  }

  /**
   * Take or renew a named lease. True when `owner` holds it until `until`.
   * @param {string} name @param {string} owner @param {number} now @param {number} until
   */
  acquire(name, owner, now, until) {
    return Number(this.stmt.acquire.run(name, owner, until, now).changes) === 1;
  }

  /** @param {string} name @param {string} owner */
  release(name, owner) {
    this.stmt.release.run(name, owner);
  }

  /** @param {(() => T)} fn @template T */
  transaction(fn) {
    return this.db.transaction(fn);
  }
}
