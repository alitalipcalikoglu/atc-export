import { ExportError } from './errors.js';
import { TimeZone } from './time-zone.js';

/**
 * Five-field cron expressions evaluated in a time zone (IANA, see {@link TimeZone}):
 * `minute hour day-of-month month day-of-week`.
 * Each field takes `*`, numbers, ranges `a-b`, steps `*\/n`, `a-b/n`, `a/n` and comma lists; months
 * and weekdays also take English abbreviations (`jan`, `mon`); weekday `7` is Sunday like `0`.
 * Macros: `@hourly`, `@daily` (`@midnight`), `@weekly`, `@monthly`, `@yearly` (`@annually`). When both
 * day fields are restricted a day matches either one (the classic Vixie cron rule). Seconds,
 * `L`, `W`, `#` and `?` are not supported.
 *
 * Daylight saving time: a wall time that does not exist (clocks set forward) fires at the same
 * distance after the jump (02:30 in a 02:00 → 03:00 gap fires at 03:30); a wall time that occurs
 * twice (clocks set back) fires once, at its first occurrence.
 */
export class Cron {
  static MACROS = Object.freeze({ '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' });
  static MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  static DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  /** How far ahead {@link next} looks before it decides the expression never fires (Feb 30). */
  static HORIZON_MS = 30 * 366 * 86_400_000;
  static MAX_LENGTH = 100;

  /**
   * @param {string} expression
   * @param {{ minutes: Set<number>, hours: Set<number>, days: Set<number>, months: Set<number>, weekdays: Set<number>, anyDay: boolean, anyWeekday: boolean }} f
   */
  constructor(expression, f) {
    this.expression = expression;
    this.f = f;
  }

  /**
   * @param {string} expression
   * @returns {Cron}
   */
  static parse(expression) {
    if (typeof expression !== 'string' || expression.length === 0 || expression.length > Cron.MAX_LENGTH) throw Cron.#invalid('cron must be a 5-field expression');
    const text = expression.trim().toLowerCase();
    const expanded = /** @type {Record<string, string>} */ (Cron.MACROS)[text] ?? text;
    const parts = expanded.split(/\s+/);
    if (parts.length !== 5) throw Cron.#invalid(`cron "${expression}" must have 5 fields (minute hour day month weekday)`);
    const [mi, h, dom, mon, dow] = parts;
    const weekdays = Cron.#field(dow, 0, 7, Cron.DAYS, 'weekday');
    if (weekdays.has(7)) { weekdays.delete(7); weekdays.add(0); }
    const cron = new Cron(expression.trim(), {
      minutes: Cron.#field(mi, 0, 59, null, 'minute'),
      hours: Cron.#field(h, 0, 23, null, 'hour'),
      days: Cron.#field(dom, 1, 31, null, 'day of month'),
      months: Cron.#field(mon, 1, 12, Cron.MONTHS, 'month', 1),
      weekdays,
      anyDay: dom.startsWith('*'),
      anyWeekday: dow.startsWith('*'),
    });
    if (cron.next(Date.UTC(2000, 0, 1)) === null) throw Cron.#invalid(`cron "${expression}" never fires`);
    return cron;
  }

  /**
   * The first minute strictly after `after` (epoch ms) the expression fires at in `zone`; null if
   * none within {@link HORIZON_MS}.
   * @param {number} after
   * @param {string} [zone] Canonical IANA name ({@link TimeZone.canonical}), default UTC.
   * @returns {number|null}
   */
  next(after, zone = 'UTC') {
    if (zone === 'UTC') return this.#nextWall(after);
    let from = TimeZone.wall(after, zone);
    // A wall time in a repeated hour maps to its first occurrence, which can lie at or before
    // `after`: look further. Bounded by the minutes of one repeated hour plus slack.
    for (let i = 0; i < 1_000; i++) {
      const wall = this.#nextWall(from);
      if (wall === null) return null;
      const t = TimeZone.instant(wall, zone);
      if (t > after) return t;
      from = wall;
    }
    return null;
  }

  /**
   * The first wall-clock minute strictly after wall time `after` that matches.
   * @param {number} after
   * @returns {number|null}
   */
  #nextWall(after) {
    const f = this.f;
    let t = Math.floor(after / 60_000) * 60_000 + 60_000;
    const limit = t + Cron.HORIZON_MS;
    while (t <= limit) {
      const d = new Date(t);
      const y = d.getUTCFullYear(); const mo = d.getUTCMonth(); const day = d.getUTCDate(); const h = d.getUTCHours(); const mi = d.getUTCMinutes();
      if (!f.months.has(mo + 1)) { t = Date.UTC(y, mo + 1, 1); continue; }
      if (!this.#dayMatches(day, d.getUTCDay())) { t = Date.UTC(y, mo, day + 1); continue; }
      if (!f.hours.has(h)) { t = Date.UTC(y, mo, day, h + 1); continue; }
      if (!f.minutes.has(mi)) { t += 60_000; continue; }
      return t;
    }
    return null;
  }

  /** @param {number} day @param {number} weekday */
  #dayMatches(day, weekday) {
    const f = this.f;
    if (f.anyDay && f.anyWeekday) return true;
    if (f.anyDay) return f.weekdays.has(weekday);
    if (f.anyWeekday) return f.days.has(day);
    return f.days.has(day) || f.weekdays.has(weekday);
  }

  /**
   * @param {string} raw @param {number} min @param {number} max @param {string[]|null} names
   * @param {string} label @param {number} [nameBase] Value of the first name.
   */
  static #field(raw, min, max, names, label, nameBase = 0) {
    /** @type {Set<number>} */
    const out = new Set();
    const value = (/** @type {string} */ s) => {
      const i = names ? names.indexOf(s) : -1;
      const n = i >= 0 ? i + nameBase : /^\d{1,2}$/.test(s) ? Number(s) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) throw Cron.#invalid(`cron ${label} "${s}" is out of range ${min}-${max}`);
      return n;
    };
    for (const item of raw.split(',')) {
      const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d{1,2}))?$/.exec(item);
      if (!m) throw Cron.#invalid(`cron ${label} "${item}" is not valid`);
      const step = m[2] === undefined ? 1 : Number(m[2]);
      if (step < 1) throw Cron.#invalid(`cron ${label} step must be at least 1`);
      let lo = min; let hi = max;
      if (m[1] !== '*') {
        const [a, b] = m[1].split('-');
        lo = value(a);
        hi = b === undefined ? (m[2] === undefined ? lo : max) : value(b);
        if (hi < lo) throw Cron.#invalid(`cron ${label} range "${m[1]}" is reversed`);
      }
      for (let n = lo; n <= hi; n += step) out.add(n);
    }
    return out;
  }

  /** @param {string} message */
  static #invalid(message) {
    return new ExportError('INVALID_CRON', message);
  }
}
