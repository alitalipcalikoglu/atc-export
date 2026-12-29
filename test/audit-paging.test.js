import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { ServiceHttp } from '../src/net/service-http.js';
import { AuditEventsSource } from '../src/sources/adapters.js';
import { bearer, buildApp, fakeUpstream, READ_KEY, testSystem } from './helpers.js';

/** @type {Awaited<ReturnType<typeof fakeUpstream>>} */ let up;
before(async () => { up = await fakeUpstream(); });
after(() => up.close());

/** @param {number} n */
const events = (n) => Array.from({ length: n }, (_, i) => ({ seq: i + 1, id: `e${i + 1}`, at: '2026-01-01T00:00:00.000Z', source: 'atc-auth', action: 'atc-auth.login', outcome: 'success', actor: { type: 'user', id: 'u' }, target: null, ip: '1.2.3.4', meta: { n: i } }));
const auditCalls = () => up.state.seen.filter((s) => s.url.startsWith('/v1/events/export')).map((s) => new URL(s.url, 'http://x').searchParams.get('cursor'));
/** @param {string} body */
const seqs = (body) => body.trim().split('\n').map((l) => JSON.parse(l).seq);

test('audit export: goes past the row cap of atc-audit instead of ending there as if it were complete', async () => {
  up.state.events = events(23);
  up.state.auditMaxRows = 5;
  const { service, worker, jobs } = testSystem(up.url);
  try {
    const j = service.create({ source: 'atc-audit', format: 'ndjson' }, 'x');
    await worker.tick();
    const r = /** @type {any} */ (jobs.get(j.id));
    assert.deepEqual([r.status, r.rows], ['succeeded', 23]);
    assert.deepEqual(seqs(String(up.state.files.get(r.file_id)?.body)), events(23).map((e) => e.seq));
    up.state.events = events(10); // a multiple of the page: the last page is empty
    const k = service.create({ source: 'atc-audit', format: 'csv' }, 'x');
    await worker.tick();
    assert.equal(/** @type {any} */ (jobs.get(k.id)).rows, 10);
  } finally { up.state.auditMaxRows = 100_000; }
});

test('audit export: a page that breaks off is retried from the last checkpoint, not from the start', async () => {
  up.state.events = events(12);
  up.state.auditMaxRows = 5;
  let now = 1_800_000_000_000;
  const { service, worker, jobs } = testSystem(up.url, {}, { now: () => now });
  try {
    const j = service.create({ source: 'atc-audit', format: 'ndjson' }, 'x');
    up.state.breakAudit = 1;
    up.state.seen.length = 0;
    await worker.tick();
    let r = /** @type {any} */ (jobs.get(j.id));
    assert.deepEqual([r.status, r.error_code, r.checkpoint_rows, r.checkpoint_cursor], ['queued', 'UPSTREAM_ERROR', 5, '5']);
    now += 60_000;
    await worker.tick();
    r = /** @type {any} */ (jobs.get(j.id));
    assert.deepEqual([r.status, r.rows, auditCalls()], ['succeeded', 12, [null, '5', '5', '10']]);
    assert.deepEqual(seqs(String(up.state.files.get(r.file_id)?.body)), events(12).map((e) => e.seq));
  } finally { up.state.auditMaxRows = 100_000; up.state.breakAudit = 0; }
});

test('audit export: an answer without the cap or the next cursor is refused, never taken as complete', async () => {
  for (const headers of /** @type {Record<string, string>[]} */ ([{}, { 'x-export-max-rows': '1' }, { 'x-export-max-rows': '1', 'x-next-cursor': 'same' }])) {
    const http = new ServiceHttp({ id: 'atc-audit', upstream: { url: 'http://audit.test', apiKey: 'k' }, timeoutMs: 1000, retries: 0, fetch: /** @type {any} */ (async () => new Response('{"seq":1}\n', { headers })) });
    await assert.rejects(new AuditEventsSource(http).pages({}, new AbortController().signal, 'same').next(), (/** @type {any} */ e) => e.code === 'UPSTREAM_ERROR' && e.transient === false, JSON.stringify(headers));
  }
});

test('streamed answers: the timeout bounds the silence, not the transfer; a stall or a broken connection is transient', async () => {
  up.state.events = events(8);
  up.state.dripMs = 120;
  const { sources } = testSystem(up.url, { UPSTREAM_TIMEOUT_MS: '500', REQUEST_RETRIES: '0' });
  const read = async () => (await sources.get('atc-audit').pages({}, new AbortController().signal).next()).value?.items.length;
  const transient = (/** @type {RegExp} */ m) => (/** @type {any} */ e) => e.code === 'UPSTREAM_ERROR' && e.transient === true && m.test(e.message);
  try {
    assert.equal(await read(), 8, 'takes twice the timeout, but keeps coming');
    up.state.dripMs = 900;
    await assert.rejects(read(), transient(/nothing received for 500 ms/));
  } finally { up.state.dripMs = 0; }
  // A slow reader is not a silent upstream.
  const http = new ServiceHttp({ id: 'atc-audit', upstream: { url: up.url, apiKey: 'k' }, timeoutMs: 100, retries: 0 });
  const { body } = await http.stream('/v1/events/export', new AbortController().signal);
  let bytes = 0;
  for await (const chunk of body) { bytes += chunk.length; await new Promise((r) => setTimeout(r, 150)); }
  assert.ok(bytes > 500);
  // The headers are waited for no longer than before, and a caller's abort stays an abort.
  const silent = createServer(() => {});
  await new Promise((r) => silent.listen(0, '127.0.0.1', () => r(undefined)));
  const mute = new ServiceHttp({ id: 'x', upstream: { url: `http://127.0.0.1:${/** @type {any} */ (silent.address()).port}`, apiKey: 'k' }, timeoutMs: 100, retries: 1, sleep: async () => {} });
  try {
    await assert.rejects(mute.stream('/', new AbortController().signal), transient(/unreachable: nothing received/));
    await assert.rejects(mute.stream('/', AbortSignal.abort('cancel')), (e) => e === 'cancel');
  } finally { silent.closeAllConnections(); silent.close(); }
});

test('list pages: a connection that breaks inside the JSON body is a transient error, not a bug that is never retried', async () => {
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' }); res.write('{"items":['); setTimeout(() => res.destroy(), 5); });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const http = new ServiceHttp({ id: 'atc-auth', upstream: { url: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, apiKey: 'k' }, timeoutMs: 1000, retries: 0 });
  try {
    await assert.rejects(http.json('/v1/users', new AbortController().signal), (/** @type {any} */ e) => e.code === 'UPSTREAM_ERROR' && e.transient === true);
  } finally { server.close(); }
});

test('spool: a write that stores only part of its data is continued, so no row is cut', async () => {
  up.state.events = events(9);
  const probe = await open(join(mkdtempSync(join(tmpdir(), 'export-fh-')), 'x'), 'a');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const write = proto.write;
  // As on a nearly full or network disk: at most 100 bytes per call.
  const short = mock.method(proto, 'write', /** @this {any} */ function (/** @type {Buffer} */ b, /** @type {number} */ offset = 0, /** @type {number} */ length = b.length - offset) { return write.call(this, b, offset, Math.min(length, 100)); });
  const { service, worker, jobs } = testSystem(up.url);
  try {
    const j = service.create({ source: 'atc-audit', format: 'ndjson' }, 'x');
    await worker.tick();
    const r = /** @type {any} */ (jobs.get(j.id));
    assert.equal(r.status, 'succeeded');
    assert.deepEqual(seqs(String(up.state.files.get(r.file_id)?.body)), events(9).map((e) => e.seq));
    assert.ok(short.mock.callCount() > 1);
  } finally { short.mock.restore(); }
});

test('metrics: audit forwarding is reported, the refused status included', async () => {
  const { app } = await buildApp(up.url);
  try {
    const body = (await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body;
    assert.match(body, /audit_forward_enabled 0/);
    assert.match(body, /audit_forward_refused_status 0/);
  } finally { await app.close(); }
});
