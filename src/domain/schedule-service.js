import { Cron } from './cron.js';
import { ExportError } from './errors.js';
import { TimeZone } from './time-zone.js';

/** @typedef {import('../types.js').ScheduleRow} ScheduleRow */
/** @typedef {import('./export-service.js').ExportInput} ExportInput */
/**
 * @typedef {'none'|'one'|'all'} CatchUp
 * @typedef {ExportInput & { name?: string, cron: string, timezone: string, catchUp: CatchUp, enabled?: boolean }} ScheduleInput
 * @typedef {{ name?: string|null, cron?: string, timezone?: string, catchUp?: CatchUp, enabled?: boolean, source?: string, format?: import('../types.js').Format, filters?: Record<string, string>, csv?: import('../types.js').CsvOptions, columns?: { key: string, header?: string }[]|null, compress?: 'gzip'|null, notifyEmail?: string|null }} SchedulePatch
 */

/**
 * API-side operations on export schedules. A schedule is checked exactly like `POST /v1/exports`
 * (source, role, filters, output options) when it is saved; the {@link import('../schedule-runner.js').ScheduleRunner}
 * turns each firing into an ordinary job.
 */
export class ScheduleService {
  /**
   * @param {object} deps
   * @param {import('../store/schedule-store.js').ScheduleStore} deps.schedules
   * @param {import('./export-service.js').ExportService} deps.exports
   * @param {number} deps.max   `SCHEDULES_MAX`.
   * @param {() => number} [deps.now]
   */
  constructor({ schedules, exports, max, now = Date.now }) {
    this.schedules = schedules;
    this.exports = exports;
    this.max = max;
    this.now = now;
  }

  /** @param {string} id @returns {ScheduleRow} */
  get(id) {
    const s = this.schedules.get(id);
    if (!s) throw new ExportError('SCHEDULE_NOT_FOUND', `schedule "${id}" does not exist`);
    return s;
  }

  /**
   * @param {ScheduleInput} input @param {string} actor @param {import('../types.js').KeyRole} role
   */
  create(input, actor, role) {
    const cron = Cron.parse(input.cron);
    const timezone = TimeZone.canonical(input.timezone);
    const v = this.exports.validate(input, role);
    if (this.schedules.count() >= this.max) throw new ExportError('QUOTA_EXCEEDED', `at most ${this.max} schedules are kept (SCHEDULES_MAX); delete one first`);
    const now = this.now();
    const enabled = input.enabled ?? true;
    return this.schedules.insert({ name: input.name ?? null, cron: cron.expression, timezone, catchUp: input.catchUp, source: v.source.id, format: input.format, filters: v.filters, options: v.options, notifyEmail: v.notifyEmail, enabled, nextRunAt: enabled ? cron.next(now, timezone) : null, createdBy: actor }, now);
  }

  /**
   * Change some fields. The resulting export is checked again as a whole with the caller's role;
   * a new cron or time zone, or enabling a disabled schedule, starts counting from now. When the format changes,
   * the stored CSV options are dropped unless the patch sends new ones.
   * @param {string} id @param {SchedulePatch} patch @param {import('../types.js').KeyRole} role
   */
  update(id, patch, role) {
    const s = this.get(id);
    const opts = /** @type {import('../types.js').JobOptions} */ (JSON.parse(s.options));
    const format = patch.format ?? s.format;
    /** @type {ExportInput} */
    const merged = {
      source: patch.source ?? s.source,
      format,
      filters: patch.filters ?? JSON.parse(s.filters),
      csv: patch.csv ?? (format === s.format ? opts.csv : undefined),
      columns: patch.columns === null ? undefined : patch.columns ?? opts.columns,
      compress: patch.compress === null ? undefined : patch.compress ?? opts.compress,
      notifyEmail: patch.notifyEmail === null ? undefined : patch.notifyEmail ?? s.notify_email ?? undefined,
    };
    const v = this.exports.validate(merged, role);
    const cron = Cron.parse(patch.cron ?? s.cron);
    const timezone = patch.timezone === undefined ? s.timezone : TimeZone.canonical(patch.timezone);
    const enabled = patch.enabled ?? s.enabled === 1;
    const now = this.now();
    const restart = patch.cron !== undefined || timezone !== s.timezone || (enabled && s.enabled !== 1);
    const nextRunAt = !enabled ? null : restart || s.next_run_at === null ? cron.next(now, timezone) : s.next_run_at;
    return /** @type {ScheduleRow} */ (this.schedules.update(id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      cron: cron.expression, timezone, catch_up: patch.catchUp ?? s.catch_up, source: v.source.id, format, filters: JSON.stringify(v.filters), options: JSON.stringify(v.options),
      notify_email: v.notifyEmail, enabled: enabled ? 1 : 0, next_run_at: nextRunAt,
    }, now));
  }

  /** Jobs it already created stay (with their `scheduleId`). @param {string} id */
  delete(id) {
    if (!this.schedules.delete(id)) throw new ExportError('SCHEDULE_NOT_FOUND', `schedule "${id}" does not exist`);
  }
}
