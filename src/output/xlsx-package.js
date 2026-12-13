import { ZipWriter } from './zip-writer.js';

/**
 * The OOXML package around one worksheet: content types, relationships, a workbook with one sheet,
 * a stylesheet (date formats, bold header) and the sheet itself, whose `<row>` elements come from
 * the spool file the {@link import('../domain/encoder.js').Encoder} wrote. Shared strings are not
 * used: every text cell is an inline string, so rows can be written one page at a time.
 */
export class XlsxPackage {
  static CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  static MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  static REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  static PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  static XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  /** Style indexes in `cellXfs`. */
  static STYLE = /** @type {const} */ ({ dateTime: 1, header: 2, date: 3 });

  static PARTS = Object.freeze({
    '[Content_Types].xml': `${XlsxPackage.XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels': `${XlsxPackage.XML}<Relationships xmlns="${XlsxPackage.PKG_REL}"><Relationship Id="rId1" Type="${XlsxPackage.REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${XlsxPackage.XML}<workbook xmlns="${XlsxPackage.MAIN}" xmlns:r="${XlsxPackage.REL}"><sheets><sheet name="Export" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XlsxPackage.XML}<Relationships xmlns="${XlsxPackage.PKG_REL}"><Relationship Id="rId1" Type="${XlsxPackage.REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${XlsxPackage.REL}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${XlsxPackage.XML}<styleSheet xmlns="${XlsxPackage.MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  });

  static SHEET_HEAD = `${XlsxPackage.XML}<worksheet xmlns="${XlsxPackage.MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>`;
  static SHEET_TAIL = '</sheetData></worksheet>';

  /**
   * The whole `.xlsx` file as a byte stream.
   * @param {AsyncIterable<Uint8Array>} rows The `<row>` elements (the spool file).
   * @param {Date} [now] Entry timestamps.
   * @returns {AsyncGenerator<Buffer>}
   */
  static async *stream(rows, now = new Date()) {
    const zip = new ZipWriter(now);
    for (const [name, xml] of Object.entries(XlsxPackage.PARTS)) yield* zip.entry(name, [Buffer.from(xml, 'utf8')]);
    yield* zip.entry('xl/worksheets/sheet1.xml', XlsxPackage.#sheet(rows));
    yield* zip.finish();
  }

  /** @param {AsyncIterable<Uint8Array>} rows @returns {AsyncGenerator<Uint8Array>} */
  static async *#sheet(rows) {
    yield Buffer.from(XlsxPackage.SHEET_HEAD, 'utf8');
    yield* rows;
    yield Buffer.from(XlsxPackage.SHEET_TAIL, 'utf8');
  }
}
