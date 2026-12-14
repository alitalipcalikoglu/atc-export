import { ExportError } from './errors.js';

/**
 * IANA time zones through `Intl.DateTimeFormat` (no tz database of our own). Wall-clock times are
 * kept as "wall milliseconds": the local date and time read as if it were UTC, so plain `Date.UTC`
 * arithmetic walks local calendars. Converting back picks, like Temporal's `compatible`
 * disambiguation, the earlier instant for a wall time that occurs twice (clocks set back) and moves a
 * wall time that does not exist (clocks set forward) later by the size of the gap.
 */
export class TimeZone {
  static DAY_MS = 86_400_000;
  static MAX_LENGTH = 64;
  /** @type {Map<string, Intl.DateTimeFormat>} */
  static #formats = new Map();

  /**
   * The zone's canonical name as `Intl` resolves it (`utc` → `UTC`).
   * @param {unknown} name
   * @returns {string}
   * @throws {ExportError} INVALID_TIMEZONE
   */
  static canonical(name) {
    if (typeof name !== 'string' || name.length === 0 || name.length > TimeZone.MAX_LENGTH) throw TimeZone.#invalid(String(name).slice(0, TimeZone.MAX_LENGTH));
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
    } catch {
      throw TimeZone.#invalid(name);
    }
  }

  /**
   * Offset of `zone` at instant `t`: wall − instant, in ms.
   * @param {number} t @param {string} zone
   */
  static offset(t, zone) {
    if (zone === 'UTC') return 0;
    let f = TimeZone.#formats.get(zone);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
      TimeZone.#formats.set(zone, f);
    }
    /** @type {Record<string, number>} */
    const p = {};
    for (const part of f.formatToParts(t)) if (part.type !== 'literal') p[part.type] = Number(part.value);
    const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return wall - Math.floor(t / 1000) * 1000;
  }

  /** Wall-clock milliseconds of instant `t` in `zone`. @param {number} t @param {string} zone */
  static wall(t, zone) {
    return t + TimeZone.offset(t, zone);
  }

  /**
   * The instant a wall-clock time stands for in `zone` (see the class note for repeated and skipped times).
   * @param {number} wall @param {string} zone
   */
  static instant(wall, zone) {
    if (zone === 'UTC') return wall;
    const before = TimeZone.offset(wall - TimeZone.DAY_MS, zone);
    const after = TimeZone.offset(wall + TimeZone.DAY_MS, zone);
    const valid = [...new Set([before, after])].filter((o) => TimeZone.offset(wall - o, zone) === o).map((o) => wall - o);
    return valid.length ? Math.min(...valid) : wall - before;
  }

  /** @param {string} name */
  static #invalid(name) {
    return new ExportError('INVALID_TIMEZONE', `timezone "${name}" is not an IANA time zone (for example "Europe/Istanbul" or "UTC")`);
  }
}
