import { XlsxPackage } from '../output/xlsx-package.js';

/** @typedef {import('../types.js').Column} Column */

/**
 * Turns rows into CSV (RFC 4180, formula-injection guarded), NDJSON lines or XLSX `<row>` elements
 * (the sheet body {@link XlsxPackage} wraps into a workbook). Every line is independent of the ones
 * before it, so an export can be written page by page and resumed at any page boundary.
 */
export class Encoder {
  /**
   * String cells matching this are prefixed with `'` so spreadsheets never evaluate them: a
   * formula sign (`=`, `+`, `-`, `@`, or the DDE pipe `|`) after optional leading whitespace, or a leading tab/CR. Tested on the cleaned
   * string, so a control character cannot hide the sign.
   */
  static FORMULA = /^(\s*[=+\-@|]|[\t\r])/;
  // eslint-disable-next-line no-control-regex
  static CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
  /** Characters XML 1.0 cannot carry at all (control characters, lone surrogates, U+FFFE/U+FFFF). */
  // eslint-disable-next-line no-control-regex
  static XML_INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
  /** ISO 8601 UTC date-times as the platform writes them (`toISOString()`), and plain dates. */
  static ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
  static ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
  /** Longest text a spreadsheet cell holds; longer values are cut so the file opens without repair. */
  static XLSX_MAX_CELL_CHARS = 32_767;
  /** Rows of one worksheet (header included): Excel's hard limit. */
  static XLSX_MAX_ROWS = 1_048_576;

  /** Delimiters a CSV export may use; `;` and tab are what spreadsheets in `,`-decimal locales expect. */
  static DELIMITERS = Object.freeze([',', ';', '\t']);
  /** UTF-8 byte order mark: the only way Excel opens a CSV as UTF-8 without an import wizard. */
  static BOM = '﻿';

  /**
   * @param {import('../types.js').Format} format
   * @param {Column[]} columns Keys in output order with their header text.
   * @param {import('../types.js').CsvOptions} [csv] Ignored unless the format is CSV.
   * @param {{ project?: boolean }} [o] NDJSON: write only the listed keys (a column selection) instead of the whole row.
   */
  constructor(format, columns, csv = {}, { project = false } = {}) {
    this.format = format;
    this.columns = columns;
    this.delimiter = csv.delimiter ?? ',';
    this.bom = csv.bom === true;
    this.project = project;
    if (!Encoder.DELIMITERS.includes(this.delimiter)) throw new RangeError(`unsupported CSV delimiter ${JSON.stringify(this.delimiter)}`);
  }

  /** Every column of a source under its own name. @param {string[]} keys @returns {Column[]} */
  static allColumns(keys) {
    return keys.map((key) => ({ key, header: key }));
  }

  /** First chunk of the spool file: the BOM when asked for and the CSV header line, the XLSX header row, nothing for NDJSON. */
  header() {
    if (this.format === 'csv') return `${this.bom ? Encoder.BOM : ''}${this.columns.map((c) => Encoder.cell(c.header, this.delimiter)).join(this.delimiter)}\r\n`;
    if (this.format === 'xlsx') return `<row>${this.columns.map((c) => Encoder.xlsxText(c.header, XlsxPackage.STYLE.header)).join('')}</row>`;
    return '';
  }

  /** @param {Record<string, unknown>} row */
  line(row) {
    if (this.format === 'ndjson') return `${JSON.stringify(this.project ? Object.fromEntries(this.columns.map((c) => [c.key, row[c.key] ?? null])) : row)}\n`;
    if (this.format === 'xlsx') return `<row>${this.columns.map((c) => Encoder.xlsxCell(row[c.key])).join('')}</row>`;
    return `${this.columns.map((c) => Encoder.cell(row[c.key], this.delimiter)).join(this.delimiter)}\r\n`;
  }

  /**
   * One CSV cell. Control characters other than tab, CR and LF are dropped first, then strings
   * are injection-guarded. Policy: numbers and booleans stay as they are (a negative number such as
   * -5 is data, not a formula; it never came from a string), so only string values are guarded.
   * Arrays and objects become JSON, cleaned and guarded like strings.
   * @param {unknown} value
   * @param {string} [delimiter] The field separator a cell containing it must be quoted for.
   */
  static cell(value, delimiter = ',') {
    if (value === null || value === undefined) return '';
    /** @type {string} */
    let s;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') s = String(value);
    else {
      s = (typeof value === 'string' ? value : JSON.stringify(value)).replace(Encoder.CONTROL, '');
      if (Encoder.FORMULA.test(s)) s = `'${s}`;
    }
    return /["\r\n]/.test(s) || s.includes(delimiter) || s !== s.trim() ? `"${s.replaceAll('"', '""')}"` : s;
  }

  /**
   * One XLSX cell: finite numbers as numbers, booleans as booleans, ISO dates as date cells (Excel
   * serial days with a date format), everything else as an inline string. Inline strings are never
   * evaluated as formulas, so no guard prefix is needed; arrays and objects become JSON text.
   * @param {unknown} value
   */
  static xlsxCell(value) {
    if (value === null || value === undefined) return '<c/>';
    if (typeof value === 'number') return Number.isFinite(value) ? `<c><v>${value}</v></c>` : Encoder.xlsxText(String(value));
    if (typeof value === 'bigint') return Encoder.xlsxText(String(value));
    if (typeof value === 'boolean') return `<c t="b"><v>${value ? 1 : 0}</v></c>`;
    if (typeof value === 'string') {
      const serial = Encoder.serial(value);
      if (serial !== null) return `<c s="${Encoder.ISO_DATE.test(value) ? XlsxPackage.STYLE.date : XlsxPackage.STYLE.dateTime}"><v>${serial}</v></c>`;
      return Encoder.xlsxText(value);
    }
    return Encoder.xlsxText(JSON.stringify(value));
  }

  /** @param {string} text @param {number} [style] */
  static xlsxText(text, style) {
    let s = text.replace(Encoder.XML_INVALID, '');
    if (s.length > Encoder.XLSX_MAX_CELL_CHARS) s = s.slice(0, Encoder.XLSX_MAX_CELL_CHARS).replace(/[\ud800-\udbff]$/, '');
    // A raw CR would be normalised to LF by every XML reader, so it is written as a character reference.
    const escaped = s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
    return `<c t="inlineStr"${style === undefined ? '' : ` s="${style}"`}><is><t xml:space="preserve">${escaped}</t></is></c>`;
  }

  /**
   * Excel serial day number (1900 date system, days since 1899-12-30) of an ISO date or UTC
   * date-time between 1900-03-01 and 9999-12-31; null for anything else (kept as text).
   * @param {string} value
   * @returns {number|null}
   */
  static serial(value) {
    if (!Encoder.ISO_DATE_TIME.test(value) && !Encoder.ISO_DATE.test(value)) return null;
    const ms = Date.parse(Encoder.ISO_DATE.test(value) ? `${value}T00:00:00Z` : value);
    if (!Number.isFinite(ms) || ms < Date.UTC(1900, 2, 1) || ms > Date.UTC(9999, 11, 31, 23, 59, 59, 999)) return null;
    // A date the calendar does not have (2026-02-31) rolls over in Date.parse: keep it as text.
    if (new Date(ms).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
    return Math.round((ms / 86_400_000 + 25_569) * 1e10) / 1e10;
  }
}
