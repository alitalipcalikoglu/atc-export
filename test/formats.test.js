import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { Encoder } from '../src/domain/encoder.js';
import { ExportError } from '../src/domain/errors.js';
import { XlsxPackage } from '../src/output/xlsx-package.js';
import { ZipWriter } from '../src/output/zip-writer.js';
import { RW_KEY, ZipReader, bearer, buildApp, fakeUpstream, testSystem } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ExportError && e.code === code;
/** @type {Awaited<ReturnType<typeof fakeUpstream>>} */ let up;
before(async () => { up = await fakeUpstream(); });
after(() => up.close());

/** @param {AsyncIterable<Uint8Array>} it */
async function collect(it) {
  const parts = [];
  for await (const c of it) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

test('ZipWriter: deflated entries with data descriptors, a central directory and correct CRCs', async () => {
  const zip = new ZipWriter(new Date(Date.UTC(2026, 11, 13, 10, 20, 30)));
  const big = Buffer.alloc(300_000, 'abcdefgh');
  const bytes = await collect((async function* () {
    yield* zip.entry('a.txt', [Buffer.from('hello')]);
    yield* zip.entry('dir/ü.bin', (async function* () { yield big.subarray(0, 100_000); yield big.subarray(100_000); })());
    yield* zip.finish();
  })());
  const entries = ZipReader.entries(bytes);
  assert.deepEqual([...entries.keys()], ['a.txt', 'dir/ü.bin']);
  assert.equal(entries.get('a.txt')?.toString(), 'hello');
  assert.ok(entries.get('dir/ü.bin')?.equals(big));
  assert.equal(bytes.readUInt16LE(6), 0x0808, 'data descriptor and UTF-8 name flags');
  assert.ok(bytes.length < 10_000, 'the repetitive entry is deflated');
});

test('Encoder: XLSX cells are typed (numbers, booleans, ISO dates) and text is escaped inline', () => {
  const enc = new Encoder('xlsx', [{ key: 'n', header: 'Number' }, { key: 'b', header: 'B' }, { key: 'd', header: 'When' }, { key: 's', header: '<Name & co>' }]);
  assert.equal(enc.header(), '<row><c t="inlineStr" s="2"><is><t xml:space="preserve">Number</t></is></c><c t="inlineStr" s="2"><is><t xml:space="preserve">B</t></is></c><c t="inlineStr" s="2"><is><t xml:space="preserve">When</t></is></c><c t="inlineStr" s="2"><is><t xml:space="preserve">&lt;Name &amp; co&gt;</t></is></c></row>');
  assert.equal(Encoder.xlsxCell(-5.25), '<c><v>-5.25</v></c>');
  assert.equal(Encoder.xlsxCell(Number.NaN), '<c t="inlineStr"><is><t xml:space="preserve">NaN</t></is></c>');
  assert.equal(Encoder.xlsxCell(true), '<c t="b"><v>1</v></c>');
  assert.equal(Encoder.xlsxCell(null), '<c/>', 'an empty cell keeps the column position');
  assert.equal(Encoder.xlsxCell('2026-01-01T12:00:00.000Z'), '<c s="1"><v>46023.5</v></c>', 'date-time serial with the date-time style');
  assert.equal(Encoder.xlsxCell('2026-01-01'), '<c s="3"><v>46023</v></c>');
  assert.match(Encoder.xlsxCell('2026-02-31'), /inlineStr/, 'an impossible date stays text');
  assert.match(Encoder.xlsxCell('1800-01-01T00:00:00Z'), /inlineStr/, 'before the 1900 date system: text');
  assert.equal(Encoder.xlsxCell('=HYPERLINK("x")'), '<c t="inlineStr"><is><t xml:space="preserve">=HYPERLINK("x")</t></is></c>', 'inline strings are never formulas');
  assert.equal(Encoder.xlsxCell('a\u0001b￿c\ud800'), '<c t="inlineStr"><is><t xml:space="preserve">abc</t></is></c>', 'characters XML cannot carry are dropped');
  assert.equal(Encoder.xlsxCell({ a: [1] }), '<c t="inlineStr"><is><t xml:space="preserve">{"a":[1]}</t></is></c>');
  assert.equal(/<t xml:space="preserve">(.*)<\/t>/.exec(Encoder.xlsxCell('x'.repeat(40_000)))?.[1].length, Encoder.XLSX_MAX_CELL_CHARS);
});

test('Encoder: a carriage return in XLSX text survives XML line-end normalisation as &#13;', () => {
  const cell = Encoder.xlsxText('a\r\nb\rc\td');
  assert.equal(cell, '<c t="inlineStr"><is><t xml:space="preserve">a&#13;\nb&#13;c\td</t></is></c>');
  assert.ok(!Buffer.from(cell, 'utf8').includes(0x0d), 'no raw CR byte reaches the sheet');
  assert.ok(new Encoder('xlsx', [{ key: 'h', header: 'x\ry' }]).header().includes('x&#13;y'), 'headers are escaped the same way');
});

test('XlsxPackage: a workbook with one sheet, styles and the spooled rows', async () => {
  const enc = new Encoder('xlsx', Encoder.allColumns(['id', 'at']));
  const rows = Buffer.from(enc.header() + enc.line({ id: 'u1', at: '2026-01-01T00:00:00.000Z' }));
  const entries = ZipReader.entries(await collect(XlsxPackage.stream((async function* () { yield rows; })())));
  assert.deepEqual([...entries.keys()], ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']);
  const sheet = entries.get('xl/worksheets/sheet1.xml')?.toString() ?? '';
  assert.ok(sheet.startsWith('<?xml') && sheet.endsWith('</sheetData></worksheet>'));
  assert.ok(sheet.includes('<row><c t="inlineStr"><is><t xml:space="preserve">u1</t></is></c><c s="1"><v>46023</v></c></row>'));
  assert.match(entries.get('xl/styles.xml')?.toString() ?? '', /numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/);
  assert.match(entries.get('[Content_Types].xml')?.toString() ?? '', /spreadsheetml\.worksheet\+xml/);
});

test('worker: an XLSX export is stored as a workbook; the sheet row cap applies', async () => {
  const { service, worker, jobs } = testSystem(up.url);
  const j = service.create({ source: 'atc-auth', format: 'xlsx', columns: [{ key: 'id', header: 'User' }, { key: 'emailVerified' }, { key: 'createdAt', header: 'Created' }] }, 'console');
  await worker.tick();
  const done = /** @type {any} */ (jobs.get(j.id));
  assert.equal(done.status, 'succeeded', done.error);
  const file = /** @type {any} */ (up.state.files.get(done.file_id));
  assert.match(file.name, /^auth-export-\d{4}-\d{2}-\d{2}-exp_[0-9a-z]+\.xlsx$/);
  assert.equal(file.type, XlsxPackage.CONTENT_TYPE);
  assert.equal(done.bytes, file.raw.length, 'bytes is the stored file size');
  const sheet = ZipReader.entries(file.raw).get('xl/worksheets/sheet1.xml')?.toString() ?? '';
  const rows = sheet.match(/<row>.*?<\/row>/g) ?? [];
  assert.equal(rows.length, 8, 'header + 7 rows');
  assert.ok(rows[0].includes('>User<') && rows[0].includes('>emailVerified<') && rows[0].includes('>Created<'));
  assert.equal(rows[1], '<row><c t="inlineStr"><is><t xml:space="preserve">u1</t></is></c><c t="b"><v>1</v></c><c s="1"><v>46023</v></c></row>');

  const capped = testSystem(up.url);
  const saved = Encoder.XLSX_MAX_ROWS;
  Encoder.XLSX_MAX_ROWS = 5;
  try {
    const k = capped.service.create({ source: 'atc-auth', format: 'xlsx' }, 'console');
    await capped.worker.tick();
    const r = /** @type {any} */ (capped.jobs.get(k.id));
    assert.deepEqual([r.status, r.error_code], ['failed', 'TOO_MANY_ROWS']);
    assert.match(r.error, /XLSX sheet/);
  } finally {
    Encoder.XLSX_MAX_ROWS = saved;
  }
});

test('worker: compress gzip stores .csv.gz / .ndjson.gz with the gzip content type', async () => {
  const { service, worker, jobs } = testSystem(up.url);
  const c = service.create({ source: 'atc-auth', format: 'csv', compress: 'gzip', columns: [{ key: 'email' }, { key: 'id', header: 'ID' }] }, 'console');
  const n = service.create({ source: 'atc-auth', format: 'ndjson', compress: 'gzip', columns: [{ key: 'id' }, { key: 'status' }] }, 'console');
  await worker.tick();
  const cf = /** @type {any} */ (up.state.files.get(/** @type {any} */ (jobs.get(c.id)).file_id));
  assert.match(cf.name, /\.csv\.gz$/);
  assert.equal(cf.type, 'application/gzip');
  assert.deepEqual([cf.raw[0], cf.raw[1]], [0x1f, 0x8b], 'the file itself is gzip');
  const csv = gunzipSync(cf.raw).toString().split('\r\n');
  assert.deepEqual(csv.slice(0, 2), ['email,ID', 'user1@example.com,u1'], 'selected columns in the given order, header renamed');
  assert.equal(/** @type {any} */ (jobs.get(c.id)).bytes, cf.raw.length);
  const nf = /** @type {any} */ (up.state.files.get(/** @type {any} */ (jobs.get(n.id)).file_id));
  assert.match(nf.name, /\.ndjson\.gz$/);
  assert.deepEqual(JSON.parse(gunzipSync(nf.raw).toString().split('\n')[0]), { id: 'u1', status: 'active' }, 'NDJSON keeps only the selected keys');
});

test('ExportService: columns, compress and format rules', () => {
  const { service } = testSystem(up.url);
  assert.throws(() => service.create({ source: 'atc-auth', format: 'csv', columns: [{ key: 'password' }] }, 'x'), fails('INVALID_COLUMNS'));
  assert.throws(() => service.create({ source: 'atc-auth', format: 'csv', columns: [{ key: 'id' }, { key: 'id' }] }, 'x'), fails('INVALID_COLUMNS'));
  assert.throws(() => service.create({ source: 'atc-auth', format: 'csv', columns: [] }, 'x'), fails('INVALID_COLUMNS'));
  assert.throws(() => service.create({ source: 'atc-auth', format: 'xlsx', compress: 'gzip' }, 'x'), fails('INVALID_OPTIONS'));
  assert.throws(() => service.create({ source: 'atc-auth', format: 'xlsx', csv: { bom: true } }, 'x'), fails('INVALID_OPTIONS'));
  const j = service.create({ source: 'atc-auth', format: 'ndjson', compress: 'gzip', columns: [{ key: 'id', header: 'User id' }] }, 'x');
  assert.deepEqual(JSON.parse(j.options), { columns: [{ key: 'id', header: 'User id' }], compress: 'gzip' });
});

test('API: columns and compress are echoed; unknown column is 400 INVALID_COLUMNS', async (t) => {
  const { app } = await buildApp(up.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  let res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'xlsx', columns: [{ key: 'id' }] } });
  assert.equal(res.statusCode, 202, res.body);
  assert.deepEqual([json(res).export.format, json(res).export.columns, json(res).export.compress, json(res).export.csv], ['xlsx', [{ key: 'id', header: 'id' }], null, null]);
  res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv', compress: 'gzip' } });
  assert.deepEqual([json(res).export.compress, json(res).export.columns], ['gzip', null]);
  res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv', columns: [{ key: 'nope' }] } });
  assert.deepEqual([res.statusCode, json(res).error.code, json(res).error.details.allowed.includes('email')], [400, 'INVALID_COLUMNS', true]);
  res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv', compress: 'zip' } });
  assert.equal(json(res).error.code, 'VALIDATION_FAILED');
  const src = json(await app.inject({ url: '/v1/sources', headers: h })).items[0];
  assert.deepEqual(src.formats, ['csv', 'ndjson', 'xlsx']);
});
