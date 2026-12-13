import { Cursor, CursorError, Page } from '@atc-web/atc-service-core/pagination';
import { ExportError } from '../domain/errors.js';

/**
 * Keyset paging of the lists: newest first by `(created_at, id)`, the cursor an opaque base64url
 * `{ at, id }` (core `Cursor`). A cursor that does not decode is `400 INVALID_CURSOR`.
 */
export class Paging {
  static LIMIT = /** @type {const} */ ({ fallback: 50, max: 100 });

  /**
   * @param {string|undefined} raw
   * @returns {{ at: number, id: string }|undefined}
   */
  static after(raw) {
    if (raw === undefined) return undefined;
    try {
      return Cursor.decode(raw, Paging.#isPosition);
    } catch (err) {
      if (err instanceof CursorError) throw new ExportError('INVALID_CURSOR', 'cursor is not valid; pass nextCursor from the previous page');
      throw err;
    }
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { at: number, id: string }}
   */
  static #isPosition(p) {
    return Number.isSafeInteger(p.at) && typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 64;
  }

  /** @param {string|undefined} raw */
  static limit(raw) {
    return Page.limit(raw, Paging.LIMIT);
  }

  /**
   * @template {{ id: string, created_at: number }} T
   * @param {T[]} rows Fetched with `LIMIT limit + 1`.
   * @param {number} limit
   */
  static of(rows, limit) {
    return Page.of(rows, limit, (last) => ({ at: Number(last.created_at), id: last.id }));
  }
}
