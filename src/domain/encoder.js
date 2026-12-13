/** Turns rows into CSV (RFC 4180, formula-injection guarded) or NDJSON lines. */
export class Encoder {
  /**
   * String cells matching this are prefixed with `'` so spreadsheets never evaluate them: a
   * formula sign (`=`, `+`, `-`, `@`, or the DDE pipe `|`) after optional leading whitespace, or a leading tab/CR. Tested on the cleaned
   * string, so a control character cannot hide the sign.
   */
  static FORMULA = /^(\s*[=+\-@|]|[\t\r])/;
  // eslint-disable-next-line no-control-regex
  static CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

  /** Delimiters a CSV export may use; `;` and tab are what spreadsheets in `,`-decimal locales expect. */
  static DELIMITERS = Object.freeze([',', ';', '\t']);
  /** UTF-8 byte order mark: the only way Excel opens a CSV as UTF-8 without an import wizard. */
  static BOM = '\uFEFF';

  /**
   * @param {import('../types.js').Format} format @param {string[]} columns
   * @param {import('../types.js').CsvOptions} [csv] Ignored for NDJSON.
   */
  constructor(format, columns, csv = {}) {
    this.format = format;
    this.columns = columns;
    this.delimiter = csv.delimiter ?? ',';
    this.bom = csv.bom === true;
    if (!Encoder.DELIMITERS.includes(this.delimiter)) throw new RangeError(`unsupported CSV delimiter ${JSON.stringify(this.delimiter)}`);
  }

  /** First chunk of the file (the BOM when asked for, then the CSV header line; nothing for NDJSON). */
  header() {
    if (this.format !== 'csv') return '';
    return `${this.bom ? Encoder.BOM : ''}${this.columns.map((c) => Encoder.cell(c, this.delimiter)).join(this.delimiter)}\r\n`;
  }

  /** @param {Record<string, unknown>} row */
  line(row) {
    if (this.format === 'ndjson') return `${JSON.stringify(row)}\n`;
    return `${this.columns.map((c) => Encoder.cell(row[c], this.delimiter)).join(this.delimiter)}\r\n`;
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
}
