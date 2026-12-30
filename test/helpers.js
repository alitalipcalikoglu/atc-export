import { ActorToken } from '@atc-web/atc-service-core/actor';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { crc32, inflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/config.js';
import { Database } from '../src/db.js';
import { ExportService } from '../src/domain/export-service.js';
import { CompletionEvents } from '../src/net/completion-events.js';
import { MediaClient } from '../src/net/media-client.js';
import { Notifier } from '../src/net/notifier.js';
import { ServiceHttp } from '../src/net/service-http.js';
import { SourceRegistry } from '../src/sources/registry.js';
import { JobStore } from '../src/store/job-store.js';
import { ScheduleStore } from '../src/store/schedule-store.js';
import { ScheduleService } from '../src/domain/schedule-service.js';
import { ScheduleRunner } from '../src/schedule-runner.js';
import { Worker } from '../src/worker.js';

export const RW_KEY = 'k'.repeat(40);
export const READ_KEY = 'r'.repeat(40);
export const WRITE_KEY = 'w'.repeat(40);
export const UP_KEY = 'u'.repeat(40);
export const silent = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child() { return silent; }, level: 'silent' };

/**
 * One fake upstream playing every service the exporter talks to. `state` is inspectable and
 * tweakable per test: users/links/events data, failure injection, stored uploads, mails.
 */
export async function fakeUpstream() {
  const state = {
    /** @type {any[]} */ users: Array.from({ length: 7 }, (_, i) => ({ id: `u${i + 1}`, email: `user${i + 1}@example.com`, name: i === 0 ? '=HYPERLINK("x")' : `User, "${i + 1}"`, status: 'active', emailVerified: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' })),
    events: Array.from({ length: 3 }, (_, i) => ({ seq: i + 1, id: `e${i + 1}`, at: '2026-01-01T00:00:00.000Z', source: 'atc-auth', action: 'atc-auth.login', outcome: 'success', actor: { type: 'user', id: `u${i}` }, target: null, ip: '1.2.3.4', meta: { n: i } })),
    /** @type {any[]} */ keys: [{ key: 'nav.home', description: 'Home', placeholders: [], values: { en: 'Home', 'tr-CY': 'Ana sayfa' }, mismatched: [], updatedAt: '2026-01-01T00:00:00.000Z' }, { key: 'cart', description: '', placeholders: ['count'], values: { en: '{count} items' }, mismatched: [], updatedAt: '2026-01-01T00:00:00.000Z' }],
    /** @type {Map<string, { name: string, body: string, raw: Buffer, type: string|undefined }>} */ files: new Map(),
    /** @type {string[]} */ deleted: [],
    /** @type {any[]} */ mails: [],
    /** @type {{ method: string, url: string, auth: string|undefined }[]} */ seen: [],
    failUsers: 0,          // next N /v1/users calls answer 503
    failCursor: '',        // /v1/users pages at this cursor answer 503 while set
    usersStatus: 0,        // when set, every /v1/users call answers this status
    slowMs: 0,             // delay per /v1/users page
    uploadStatus: 0,       // when set, PUT /v1/files answers this status
    mailStatus: 0,
    /** @type {{ body: string, headers: import('node:http').IncomingHttpHeaders, url: string }[]} */ hooks: [],
    hookStatus: 0,         // when set, the completion webhook answers this status
    /** @type {{ type: string, data: any, idempotencyKey: string|undefined }[]} */ published: [],
    auditMaxRows: 100_000, // atc-audit's own EXPORT_MAX_ROWS
    breakAudit: 0,         // next N audit pages after the first break off in the middle
    dripMs: 0,             // delay between the lines of an audit page
    nextFile: 1,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    state.seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization });
    const json = (/** @type {number} */ s, /** @type {unknown} */ b) => res.writeHead(s, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    const p = url.pathname;
    if (p === '/v1/users') {
      if (state.usersStatus) return json(state.usersStatus, { error: { code: 'X', message: 'nope' } });
      if (state.failUsers > 0) { state.failUsers--; return json(503, { error: { code: 'DOWN', message: 'down' } }); }
      if (state.failCursor && url.searchParams.get('cursor') === state.failCursor) return json(503, { error: { code: 'DOWN', message: 'down' } });
      const limit = Number(url.searchParams.get('limit'));
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const items = state.users.slice(start, start + Math.min(limit, 3));
      const next = start + items.length < state.users.length ? String(start + items.length) : null;
      return setTimeout(() => json(200, { items, nextCursor: next }), state.slowMs);
    }
    if (p === '/v1/events/export') {
      // Like atc-audit: capped at its own EXPORT_MAX_ROWS, the next cursor as a plain header only when `limit` is sent.
      const after = Number(url.searchParams.get('cursor') ?? 0);
      const asked = url.searchParams.get('limit');
      const page = state.events.filter((e) => e.seq > after).slice(0, Math.min(Number(asked ?? Infinity), state.auditMaxRows));
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-export-max-rows': String(state.auditMaxRows), ...(asked ? { 'x-next-cursor': String(page.at(-1)?.seq ?? (after || '')) } : {}) });
      const lines = page.map((e) => `${JSON.stringify(e)}\n`).join('');
      if (state.breakAudit > 0 && after > 0) { state.breakAudit--; res.write(lines.slice(0, 40)); return setTimeout(() => res.destroy(), 5); }
      if (state.dripMs) {
        const parts = lines.match(/.+\n/g) ?? [];
        const drip = () => { const part = parts.shift(); if (part) { res.write(part); setTimeout(drip, state.dripMs); } else res.end(); };
        return drip();
      }
      // Split mid-line to prove the line reassembly.
      res.write(lines.slice(0, 17));
      return setTimeout(() => res.end(lines.slice(17)), 5);
    }
    if (p === '/v1/payments') {
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const all = [1, 2, 3].map((n) => ({ id: `pay_${n}`, status: url.searchParams.get('status') ?? 'succeeded', amount: n * 100, currency: 'eur', amountRefunded: 0, description: 'd', customerEmail: `c${n}@example.com`, metadata: { order: String(n) }, provider: { name: 'stripe', id: `pi_${n}`, status: 'succeeded' }, createdBy: 'shop', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }));
      const items = all.slice(start, start + 2);
      return json(200, { items, nextCursor: start + 2 < all.length ? String(start + 2) : null });
    }
    if (p === '/v1/runs') {
      const before = Number(url.searchParams.get('cursor') ?? 99);
      const items = [5, 4, 3, 2, 1].filter((id) => id < before).slice(0, 2).map((id) => ({ id, job: url.searchParams.get('job') ?? 'nightly', trigger: 'schedule', status: 'failed', scheduledFor: '2026-01-01T00:00:00.000Z', attempt: 1, maxAttempts: 2, startedAt: null, finishedAt: null, durationMs: 5, httpStatus: 500, error: 'boom', attempts: [{ n: 1 }], createdAt: '2026-01-01T00:00:00.000Z' }));
      return json(200, { items, nextCursor: items.length === 2 && items[1].id > 1 ? String(items[1].id) : null });
    }
    if (p === '/v1/queues/jobs/messages') return json(200, { items: [{ id: 'msg_1', queue: 'jobs', state: url.searchParams.get('state'), body: { to: 'a' }, priority: 0, attempts: 3, lastError: 'bad', enqueuedAt: '2026-01-01T00:00:00.000Z', deadAt: '2026-01-02T00:00:00.000Z' }], nextCursor: null });
    if (p === '/v1/namespaces/web/keys') return json(200, { items: url.searchParams.get('missing') ? state.keys.filter((k) => !k.values['tr-CY']) : state.keys, nextCursor: null });
    if (p === '/v1/files' && req.method === 'PUT') {
      const chunks = /** @type {Buffer[]} */ ([]);
      req.on('data', (c) => chunks.push(c));
      req.on('error', () => {});
      req.on('end', () => {
        if (state.uploadStatus) return json(state.uploadStatus, { error: { code: 'UNSUPPORTED_TYPE', message: 'no' } });
        const id = `f${state.nextFile++}`;
        const raw = Buffer.concat(chunks);
        state.files.set(id, { name: String(url.searchParams.get('name')), body: raw.toString(), raw, type: req.headers['content-type'] });
        json(201, { file: { id, name: url.searchParams.get('name'), size: raw.length } });
      });
      return;
    }
    const urls = /^\/v1\/files\/([^/]+)\/urls$/.exec(p);
    if (urls) return state.files.has(urls[1]) ? json(200, { urls: { original: { url: `http://media.test/files/${urls[1]}/original?sig=x`, expiresAt: '2030-01-01T00:00:00.000Z' } } }) : json(404, { error: { code: 'NOT_FOUND', message: 'no file' } });
    const del = /^\/v1\/files\/([^/]+)$/.exec(p);
    if (del && req.method === 'DELETE') { state.deleted.push(del[1]); if (!state.files.delete(del[1])) return json(404, { error: { code: 'NOT_FOUND', message: 'gone' } }); return res.writeHead(204).end(); }
    if (p === '/hook' && req.method === 'POST') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { state.hooks.push({ body: b, headers: req.headers, url: req.url ?? '' }); if (state.hookStatus) return json(state.hookStatus, {}); json(200, { ok: true }); });
      return;
    }
    if (p === '/v1/events' && req.method === 'POST') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { state.published.push({ ...JSON.parse(b), idempotencyKey: req.headers['idempotency-key'] }); json(202, { event: { id: 'evt_1' }, deliveries: 1, duplicate: false }); });
      return;
    }
    if (p === '/v1/messages') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { if (state.mailStatus) return json(state.mailStatus, {}); state.mails.push({ ...JSON.parse(b), idempotencyKey: req.headers['idempotency-key'] }); json(202, { id: 'm1' }); });
      return;
    }
    json(404, { error: { code: 'NOT_FOUND', message: p } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return { state, url, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r(undefined)); }) };
}

/** @param {string} url @param {Record<string, string>} [overrides] */
export function testEnv(url, overrides = {}) {
  return {
    PORT: '0', ALLOW_EPHEMERAL_PORT: 'true', ALLOW_INSECURE_URLS: 'true', LOG_LEVEL: 'silent', DB_PATH: ':memory:',
    EXPORT_API_KEYS: `console:${RW_KEY},dashboard:${READ_KEY}:read,ops:${WRITE_KEY}:write`,
    MEDIA_URL: url, MEDIA_API_KEY: UP_KEY, NOTIFY_URL: url, NOTIFY_API_KEY: UP_KEY,
    SOURCE_AUTH_URL: url, SOURCE_AUTH_API_KEY: UP_KEY, SOURCE_AUDIT_URL: url, SOURCE_AUDIT_API_KEY: UP_KEY,
    SOURCE_CONTENT_URL: url, SOURCE_CONTENT_API_KEY: UP_KEY,
    HEARTBEAT_MS: '1000', LEASE_MS: '5000', POLL_MS: '50', REQUEST_RETRIES: '2',
    SPOOL_DIR: mkdtempSync(join(tmpdir(), 'export-spool-')),
    ...overrides,
  };
}

/** Wired domain over an in-memory database. @param {string} url @param {Record<string, string>} [overrides] @param {{ now?: () => number }} [o] */
export function testSystem(url, overrides, { now = Date.now } = {}) {
  const config = Config.fromEnv(testEnv(url, overrides));
  const db = new Database(':memory:');
  const jobs = new JobStore(db);
  const nosleep = async () => {};
  const http = (/** @type {string} */ id, /** @type {import('../src/types.js').Upstream} */ upstream) => new ServiceHttp({ id, upstream, timeoutMs: config.worker.upstreamTimeoutMs, retries: config.worker.requestRetries, sleep: nosleep });
  const sources = SourceRegistry.fromConfig(config.sources, { timeoutMs: config.worker.upstreamTimeoutMs, retries: config.worker.requestRetries, sleep: nosleep });
  const media = new MediaClient(http('atc-media', config.media));
  const notifier = new Notifier(config.notify ? http('atc-notify', config.notify) : null, config.appName);
  const events = new CompletionEvents({ webhook: config.completionWebhook, webhookOut: config.webhookOut ? http('atc-webhook-out', config.webhookOut) : null, timeoutMs: config.worker.upstreamTimeoutMs, retries: config.worker.requestRetries, sleep: nosleep });
  const service = new ExportService({ jobs, sources, media, notifier, options: config.worker, limits: config.limits, now });
  const scheduleStore = new ScheduleStore(db);
  const schedules = new ScheduleService({ schedules: scheduleStore, exports: service, max: config.schedules.max, now });
  const runner = new ScheduleRunner({ schedules: scheduleStore, exports: service, log: silent, enabled: config.schedules.enabled, leaseMs: config.worker.leaseMs, now });
  const worker = new Worker({ jobs, sources, media, notifier, events, schedules: runner, log: silent, options: config.worker, limits: config.limits, now });
  return { config, db, jobs, sources, media, notifier, events, service, scheduleStore, schedules, runner, worker };
}

/** Fully wired Fastify app over the fake upstream. @param {string} url @param {Record<string, string>} [overrides] @param {object} [deps] */
export async function buildApp(url, overrides, deps = {}) {
  const { readServiceVersion } = await import('@atc-web/atc-service-core/fastify');
  const { ExportApi } = await import('../src/http/export-api.js');
  const t = testSystem(url, overrides);
  const app = await new ExportApi({ ...t, version: readServiceVersion(import.meta.url), ...deps }).build();
  await app.ready();
  return { app, ...t };
}

/** @param {string} key */
export function bearer(key) {
  return { authorization: `Bearer ${key}` };
}

/** Reads a ZIP archive through its central directory and checks every entry's CRC (tests only). */
export class ZipReader {
  /** @param {Buffer} buf @returns {Map<string, Buffer>} */
  static entries(buf) {
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) throw new Error('no end of central directory');
    const count = buf.readUInt16LE(end + 10);
    let p = buf.readUInt32LE(end + 16);
    /** @type {Map<string, Buffer>} */
    const out = new Map();
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
      const method = buf.readUInt16LE(p + 10);
      const crc = buf.readUInt32LE(p + 16);
      const csize = buf.readUInt32LE(p + 20);
      const usize = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extra = buf.readUInt16LE(p + 30);
      const comment = buf.readUInt16LE(p + 32);
      const local = buf.readUInt32LE(p + 42);
      const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
      const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = method === 8 ? inflateRawSync(buf.subarray(dataAt, dataAt + csize)) : buf.subarray(dataAt, dataAt + csize);
      if (data.length !== usize || crc32(data) >>> 0 !== crc) throw new Error(`size or CRC mismatch in ${name}`);
      out.set(name, data);
      p += 46 + nameLen + extra + comment;
    }
    return out;
  }
}

/** The secret X-Actor is signed with in tests; set next to ACTOR_KEYS. */
export const ACTOR_SIGNING_KEY = 's'.repeat(64);
/** Environment under which the `console` key acts for people. */
export const ACTORS = { ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY };

/**
 * The headers the console names and proves a person with.
 * @param {string} person @param {{ keyId?: string, audience?: string, at?: number, role?: string }} [claims]
 */
export function as(person, claims = {}) {
  return ActorToken.headers(ACTOR_SIGNING_KEY, { actor: person, keyId: 'console', audience: 'atc-export', ...claims });
}
