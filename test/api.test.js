import { AuditClient } from '@atc-web/atc-service-core/audit';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { MediaFilesSource } from '../src/sources/adapters.js';
import { ACTORS, READ_KEY, RW_KEY, UP_KEY, WRITE_KEY, as, bearer, buildApp, fakeUpstream } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
/** @type {Awaited<ReturnType<typeof fakeUpstream>>} */ let up;
before(async () => { up = await fakeUpstream(); });
after(() => up.close());

test('API: probes, info, openapi, auth and roles', async (t) => {
  const { app } = await buildApp(up.url);
  t.after(() => app.close());
  assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
  assert.deepEqual(json(await app.inject({ url: '/ready' })), { status: 'ok', worker: 'stopped' });
  assert.equal((await app.inject({ url: '/openapi.yaml' })).body, readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8'));
  const info = json(await app.inject({ url: '/v1/info' }));
  assert.deepEqual([info.service, info.version, info.apiVersion], ['atc-export', PACKAGE_VERSION, 'v1']);
  assert.deepEqual(info.capabilities, ['csv', 'ndjson', 'xlsx', 'gzip', 'columns', 'schedules', 'leased-worker', 'media-storage', 'email-notification', 'source:atc-audit', 'source:atc-auth', 'source:atc-content']);
  assert.equal((await app.inject({ url: '/v1/exports' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/v1/exports', headers: bearer(WRITE_KEY) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/exports', headers: bearer(READ_KEY), payload: { source: 'atc-auth', format: 'csv' } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/metrics', headers: bearer(WRITE_KEY) })).statusCode, 403);
  const sources = json(await app.inject({ url: '/v1/sources', headers: bearer(READ_KEY) }));
  assert.deepEqual(sources.items.map((/** @type {any} */ s) => s.id), ['atc-audit', 'atc-auth', 'atc-content']);
  assert.equal(sources.items.find((/** @type {any} */ s) => s.id === 'atc-content').filters.namespace.required, true);
});

test('API: create, list, get, download, cancel, retry, delete, stats, metrics', async (t) => {
  const { app, worker } = await buildApp(up.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  let res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv', notifyEmail: 'ops@example.com' } });
  assert.equal(res.statusCode, 202, res.body);
  const e = json(res).export;
  assert.equal(res.headers.location, `/v1/exports/${e.id}`);
  assert.deepEqual([e.status, e.source, e.format, e.filters, e.notifyEmail, e.progress, e.file, e.createdBy], ['queued', 'atc-auth', 'csv', {}, 'ops@example.com', { rows: 0, bytes: 0 }, null, 'console']);
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-flags', format: 'csv' } })).error.code, 'UNKNOWN_SOURCE');
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-content', format: 'csv', filters: { locale: 'en' } } })).error.code, 'INVALID_FILTER');
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'pdf' } })).error.code, 'VALIDATION_FAILED');
  assert.equal(json(await app.inject({ url: `/v1/exports/${e.id}/download`, headers: h })).error.code, 'NO_FILE');
  await worker.tick();
  res = await app.inject({ url: `/v1/exports/${e.id}`, headers: bearer(READ_KEY) });
  const done = json(res).export;
  assert.deepEqual([done.status, done.progress.rows, done.notification, done.attempts], ['succeeded', 7, 'sent', 1]);
  assert.match(done.file.name, /\.csv$/);
  assert.ok(Date.parse(done.expiresAt) - Date.parse(done.finishedAt) === 7 * 86_400_000);
  res = await app.inject({ url: `/v1/exports/${e.id}/download`, headers: bearer(READ_KEY) });
  assert.match(json(res).url, /^http:\/\/media\.test\/files\/f\d+\/original\?sig=x$/);
  assert.equal(json(await app.inject({ method: 'POST', url: `/v1/exports/${e.id}/cancel`, headers: h })).error.code, 'INVALID_STATE');
  assert.equal(json(await app.inject({ method: 'POST', url: `/v1/exports/${e.id}/retry`, headers: h })).error.code, 'INVALID_STATE');

  res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-audit', format: 'ndjson', filters: { outcome: 'success' } } });
  const q = json(res).export;
  assert.equal(json(await app.inject({ method: 'POST', url: `/v1/exports/${q.id}/cancel`, headers: h })).export.status, 'cancelled');
  assert.equal(json(await app.inject({ method: 'POST', url: `/v1/exports/${q.id}/retry`, headers: h })).export.status, 'queued');
  let list = json(await app.inject({ url: '/v1/exports?limit=1', headers: h }));
  assert.deepEqual(list.items.map((/** @type {any} */ x) => x.id), [q.id]);
  assert.match(list.nextCursor, /^[A-Za-z0-9_-]+$/, 'an opaque cursor');
  list = json(await app.inject({ url: `/v1/exports?limit=1&cursor=${list.nextCursor}`, headers: h }));
  assert.deepEqual([list.items.map((/** @type {any} */ x) => x.id), list.nextCursor], [[e.id], null]);
  assert.deepEqual(json(await app.inject({ url: '/v1/exports?status=succeeded', headers: h })).items.map((/** @type {any} */ x) => x.id), [e.id]);
  assert.equal((await app.inject({ url: '/v1/exports?status=done', headers: h })).statusCode, 400);
  for (const bad of ['nope', q.id, Buffer.from('{"at":"x","id":"a"}').toString('base64url')]) {
    const r = await app.inject({ url: `/v1/exports?cursor=${bad}`, headers: h });
    assert.deepEqual([r.statusCode, json(r).error.code], [400, 'INVALID_CURSOR'], bad);
  }
  assert.equal((await app.inject({ url: '/v1/exports/nope', headers: h })).statusCode, 400);
  assert.equal((await app.inject({ url: `/v1/exports/exp_${'0'.repeat(8)}${'a'.repeat(16)}`, headers: h })).statusCode, 404);

  const st = json(await app.inject({ url: '/v1/stats', headers: h }));
  assert.deepEqual([st.queued, st.running, st.total, st.last24h.succeeded, st.last24h.rows, st.retentionDays], [1, 0, 2, 1, 7, 7]);
  assert.ok(st.last24h.bytes > 0 && st.storedBytes === st.last24h.bytes);
  const m = (await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body;
  assert.match(m, /^export_jobs\{status="queued"\} 1$/m);
  assert.match(m, /^export_jobs_finished_24h\{outcome="succeeded"\} 1$/m);
  assert.match(m, /^export_worker_events_total\{event="succeeded"\} 1$/m);

  const fileCount = up.state.files.size;
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/exports/${e.id}`, headers: h })).statusCode, 204);
  assert.equal(up.state.files.size, fileCount - 1, 'file removed from media');
  assert.equal((await app.inject({ url: `/v1/exports/${e.id}`, headers: h })).statusCode, 404);
});

test('API: rate limit per key', async (t) => {
  const { app } = await buildApp(up.url, { RATE_LIMIT_MAX: '2' });
  t.after(() => app.close());
  await app.inject({ url: '/v1/sources', headers: bearer(READ_KEY) });
  await app.inject({ url: '/v1/sources', headers: bearer(READ_KEY) });
  const r = await app.inject({ url: '/v1/sources', headers: bearer(READ_KEY) });
  assert.deepEqual([r.statusCode, json(r).error.code], [429, 'RATE_LIMITED']);
});

test('API: X-Actor names the creator only for ACTOR_KEYS keys', async (t) => {
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const { app } = await buildApp(up.url, { ...ACTORS }, { audit });
  t.after(() => app.close());
  let res = await app.inject({ method: 'POST', url: '/v1/exports', headers: { ...bearer(RW_KEY), ...as('ayse.k') }, payload: { source: 'atc-auth', format: 'csv' } });
  assert.equal(json(res).export.createdBy, 'ayse.k');
  res = await app.inject({ method: 'POST', url: '/v1/exports', headers: { ...bearer(WRITE_KEY), ...as('ayse.k') }, payload: { source: 'atc-auth', format: 'csv' } });
  assert.equal(json(res).export.createdBy, 'ops');
  const [named, plain] = audit.buffer;
  assert.deepEqual([named.actor, /** @type {any} */ (named.meta)?.via], [{ type: 'admin', id: 'ayse.k' }, 'console'], 'audit names the admin, the key stays in meta.via');
  assert.deepEqual([plain.actor?.type, /** @type {any} */ (plain.meta)?.via], ['apikey', undefined]);
  // Nothing is written, and nothing answered from a stored Idempotency-Key, without proof of who is asking.
  const write = (/** @type {Record<string, string>} */ headers) => app.inject({ method: 'POST', url: '/v1/exports', headers: { ...bearer(RW_KEY), 'idempotency-key': 'actor-test-1', ...headers }, payload: { source: 'atc-auth', format: 'csv' } });
  assert.equal((await write(as('ayse.k'))).statusCode, 202);
  /** @type {[Record<string, string>, number, string][]} */
  const refused = [
    [{}, 400, 'ACTOR_REQUIRED'],
    [{ 'x-actor': 'ayse.k' }, 400, 'ACTOR_REQUIRED'],
    [{ ...as('ayse.k'), 'x-actor': 'mehmet' }, 403, 'ACTOR_SIGNATURE_INVALID'],
    [as('ayse.k', { keyId: 'other' }), 403, 'ACTOR_SIGNATURE_INVALID'],
    [as('ayse.k', { audience: 'atc-other' }), 403, 'ACTOR_SIGNATURE_INVALID'],
    [as('ayse.k', { at: Date.now() - 301_000 }), 403, 'ACTOR_SIGNATURE_INVALID'],
  ];
  for (const [headers, status, code] of refused) {
    const r = await write(headers);
    assert.deepEqual([r.statusCode, r.json().error.code], [status, code], JSON.stringify(headers));
  }
  await assert.rejects(buildApp(up.url, { ACTOR_KEYS: 'console' }), /ACTOR_KEYS and ACTOR_SIGNING_KEY must be set together/);
});

test('API: personal-data sources (notify recipients, suppressions) need an admin export key', async (t) => {
  const ADMIN_KEY = 'z'.repeat(40);
  const { app } = await buildApp(up.url, { EXPORT_API_KEYS: `console:${RW_KEY},ops:${WRITE_KEY}:write,root:${ADMIN_KEY}:admin`, SOURCE_NOTIFY_URL: up.url, SOURCE_NOTIFY_API_KEY: UP_KEY });
  t.after(() => app.close());
  const sources = json(await app.inject({ url: '/v1/sources', headers: bearer(RW_KEY) })).items;
  assert.deepEqual(sources.filter((/** @type {any} */ s) => s.personal).map((/** @type {any} */ s) => s.id), ['atc-notify', 'atc-notify-suppressions']);
  for (const key of [RW_KEY, WRITE_KEY]) {
    const res = await app.inject({ method: 'POST', url: '/v1/exports', headers: bearer(key), payload: { source: 'atc-notify-suppressions', format: 'csv' } });
    assert.deepEqual([res.statusCode, json(res).error.code], [403, 'FORBIDDEN'], 'readwrite and write keys cannot export personal data');
  }
  assert.equal((await app.inject({ method: 'POST', url: '/v1/exports', headers: bearer(ADMIN_KEY), payload: { source: 'atc-notify-suppressions', format: 'csv' } })).statusCode, 202);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/exports', headers: bearer(WRITE_KEY), payload: { source: 'atc-auth', format: 'csv' } })).statusCode, 202, 'other sources are unchanged');

  const id = json(await app.inject({ method: 'POST', url: '/v1/exports', headers: bearer(ADMIN_KEY), payload: { source: 'atc-notify', format: 'csv' } })).export.id;
  const call = async (/** @type {'GET'|'POST'} */ method, /** @type {string} */ what, /** @type {string} */ key) => { const r = await app.inject({ method, url: `/v1/exports/${id}/${what}`, headers: bearer(key) }); return json(r).error?.code ?? r.statusCode; };
  assert.deepEqual([await call('GET', 'download', RW_KEY), await call('GET', 'download', ADMIN_KEY)], ['FORBIDDEN', 'NO_FILE'], 'what may not be exported may not be downloaded');
  assert.equal(await call('POST', 'cancel', WRITE_KEY), 200);
  assert.deepEqual([await call('POST', 'retry', WRITE_KEY), await call('POST', 'retry', ADMIN_KEY)], ['FORBIDDEN', 200]);
});

test('contract: csv options are stored and echoed; they need format csv; the role check runs before body validation', async (t) => {
  const { app } = await buildApp(up.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  const res = await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv', csv: { delimiter: ';', bom: true } } });
  assert.equal(res.statusCode, 202, res.body);
  assert.deepEqual(json(res).export.csv, { delimiter: ';', bom: true });
  const plain = json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv' } })).export;
  assert.deepEqual(plain.csv, { delimiter: ',', bom: false }, 'defaults are filled in');
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'ndjson' } })).export.csv, null);
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'ndjson', csv: { bom: true } } })).error.code, 'INVALID_OPTIONS');
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv', csv: { delimiter: '|' } } })).error.code, 'VALIDATION_FAILED');
  const denied = await app.inject({ method: 'POST', url: '/v1/exports', headers: bearer(READ_KEY), payload: { source: 'not valid', format: 'xls' } });
  assert.equal(denied.statusCode, 403, 'a read key is refused before its invalid body is looked at');
});

test('regression: delete removes the job row first; a media failure afterwards leaves no dangling job', async (t) => {
  const { app, worker, media } = await buildApp(up.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  const id = json(await app.inject({ method: 'POST', url: '/v1/exports', headers: h, payload: { source: 'atc-auth', format: 'csv' } })).export.id;
  await worker.tick();
  const del = media.delete.bind(media);
  media.delete = async () => { throw new Error('media down'); };
  const res = await app.inject({ method: 'DELETE', url: `/v1/exports/${id}`, headers: h });
  media.delete = del;
  assert.equal(res.statusCode, 204);
  assert.equal((await app.inject({ url: `/v1/exports/${id}`, headers: h })).statusCode, 404, 'the row is gone even though the file could not be removed');
});

test('contract: the list pages by (createdAt, id), so ids whose time part is wider (after 2059) still page in creation order', async (t) => {
  const { app, jobs } = await buildApp(up.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  const early = jobs.insert({ source: 'atc-auth', format: 'csv', filters: {}, notifyEmail: null, maxAttempts: 1, createdBy: 'x' }, 36 ** 8 - 5);
  const late = jobs.insert({ source: 'atc-auth', format: 'csv', filters: {}, notifyEmail: null, maxAttempts: 1, createdBy: 'x' }, 36 ** 8 + 5);
  assert.ok(late.id.length > early.id.length && late.id < early.id, 'as strings the later id sorts before the earlier one');
  const p1 = json(await app.inject({ url: '/v1/exports?limit=1', headers: h }));
  const p2 = json(await app.inject({ url: `/v1/exports?limit=1&cursor=${p1.nextCursor}`, headers: h }));
  assert.deepEqual([p1.items[0].id, p2.items[0].id, p2.nextCursor], [late.id, early.id, null]);
});

test('media file names count as personal data', () => {
  assert.equal(MediaFilesSource.prototype.personal, true);
});
