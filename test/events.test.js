import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { NetGuard, Signer } from '@atc-web/atc-service-core/http';
import { CompletionEvents } from '../src/net/completion-events.js';
import { Config, ConfigError } from '../src/config.js';
import { UP_KEY, fakeUpstream, testEnv, testSystem } from './helpers.js';

const SECRET = 's'.repeat(40);
/** @type {Awaited<ReturnType<typeof fakeUpstream>>} */ let up;
before(async () => { up = await fakeUpstream(); });
after(() => up.close());

const hookEnv = () => ({ COMPLETION_WEBHOOK_URL: `${up.url}/hook?tenant=a`, COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOW_PRIVATE: 'true' });

test('Config: completion webhook and webhook-out settings are validated', () => {
  const url = 'http://127.0.0.1:9';
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(url, o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ COMPLETION_WEBHOOK_URL: 'https://hooks.example.com/x' }, /must be set together/);
  bad({ COMPLETION_WEBHOOK_URL: 'https://hooks.example.com/x', COMPLETION_WEBHOOK_SECRET: 'short' }, /at least 32/);
  bad({ COMPLETION_WEBHOOK_URL: 'https://u:p@hooks.example.com/x', COMPLETION_WEBHOOK_SECRET: SECRET }, /credentials/);
  bad({ COMPLETION_WEBHOOK_URL: 'https://hooks.example.com/x', COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOWED_HOSTS: 'other.example.com' }, /not in COMPLETION_WEBHOOK_ALLOWED_HOSTS/);
  bad({ COMPLETION_WEBHOOK_URL: 'http://hooks.example.com/x', COMPLETION_WEBHOOK_SECRET: SECRET, ALLOW_INSECURE_URLS: '' }, /ALLOW_INSECURE_URLS/);
  bad({ COMPLETION_WEBHOOK_ALLOWED_HOSTS: 'example.com' }, /need COMPLETION_WEBHOOK_URL/);
  bad({ WEBHOOK_OUT_URL: url }, /WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY must be set together/);
  const c = Config.fromEnv(testEnv(url, { COMPLETION_WEBHOOK_URL: 'https://Hooks.Example.com/x', COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOWED_HOSTS: 'example.com' }));
  assert.deepEqual(c.completionWebhook, { url: 'https://hooks.example.com/x', secret: SECRET, allowedHosts: ['example.com'], allowPrivate: false, allowHttp: false });
  const d = Config.fromEnv(testEnv(url));
  assert.deepEqual([d.completionWebhook, d.webhookOut], [null, null], 'both off by default');
  assert.deepEqual(Config.fromEnv(testEnv(url, { COMPLETION_WEBHOOK_URL: 'https://h.example.com/', COMPLETION_WEBHOOK_SECRET: SECRET })).completionWebhook?.allowedHosts, ['h.example.com'], 'the URL host is the default allowlist');
});

test('events: a succeeded export posts a v2-signed export.completed to the webhook and publishes through webhook-out', async () => {
  const { service, worker, jobs } = testSystem(up.url, { ...hookEnv(), WEBHOOK_OUT_URL: up.url, WEBHOOK_OUT_API_KEY: UP_KEY });
  up.state.hooks = []; up.state.published = [];
  const j = service.create({ source: 'atc-auth', format: 'csv' }, 'console');
  await worker.tick();
  const done = /** @type {any} */ (jobs.get(j.id));
  assert.deepEqual([done.status, done.event_status], ['succeeded', 'sent']);
  assert.equal(up.state.hooks.length, 1);
  const hook = up.state.hooks[0];
  const sig = String(hook.headers['x-export-signature']);
  assert.match(sig, /^t=\d+,v2=[0-9a-f]{64}$/);
  assert.equal(Signer.verify([SECRET], hook.body, sig, { scope: { method: 'POST', path: '/hook?tenant=a' } }), true, 'v2 over POST, path with query and body');
  assert.equal(Signer.verify([SECRET], hook.body, sig, { scope: { method: 'POST', path: '/other' } }), false);
  const body = JSON.parse(hook.body);
  assert.equal(body.type, 'export.completed');
  assert.equal(body.id, `atc-export:${j.id}:succeeded:${done.finished_at}`);
  assert.deepEqual([body.data.id, body.data.status, body.data.rows, body.data.bytes, body.data.error], [j.id, 'succeeded', 7, done.bytes, null]);
  assert.equal(hook.headers['x-export-event'], 'export.completed');
  assert.equal(JSON.stringify(body).includes('@example.com'), false, 'no exported data in the event');
  assert.deepEqual(up.state.published.map((p) => [p.type, p.data.id, p.idempotencyKey]), [['export.completed', j.id, `atc-export:${j.id}:succeeded:${done.finished_at}`]]);
  assert.equal(worker.counters.event_sent, 1);
});

test('events: a failed export sends export.failed; a failing receiver never changes the job', async () => {
  const { service, worker, jobs } = testSystem(up.url, hookEnv());
  up.state.hooks = [];
  up.state.usersStatus = 403;
  const f = service.create({ source: 'atc-auth', format: 'csv' }, 'console');
  await worker.tick();
  up.state.usersStatus = 0;
  const failed = /** @type {any} */ (jobs.get(f.id));
  assert.deepEqual([failed.status, failed.event_status], ['failed', 'sent']);
  const body = JSON.parse(up.state.hooks[0].body);
  assert.deepEqual([body.type, body.data.status, body.data.error], ['export.failed', 'failed', { code: 'UPSTREAM_ERROR' }]);

  up.state.hooks = [];
  up.state.hookStatus = 503;
  const k = service.create({ source: 'atc-auth', format: 'csv' }, 'console');
  await worker.tick();
  up.state.hookStatus = 0;
  const r = /** @type {any} */ (jobs.get(k.id));
  assert.deepEqual([r.status, r.event_status], ['succeeded', 'failed']);
  assert.equal(up.state.hooks.length, 3, 'REQUEST_RETRIES=2: three attempts on a 503');
});

test('regression: an export that fails again after a retry is announced again, under its own event id', async () => {
  const { service, worker, jobs } = testSystem(up.url, { ...hookEnv(), WEBHOOK_OUT_URL: up.url, WEBHOOK_OUT_API_KEY: UP_KEY });
  let t = 1_800_000_000_000;
  worker.now = () => t;
  up.state.hooks = []; up.state.published = [];
  up.state.usersStatus = 403;
  try {
    const j = service.create({ source: 'atc-auth', format: 'csv' }, 'console');
    await worker.tick();
    t += 5_000;
    service.retry(j.id);
    await worker.tick();
    assert.equal(jobs.get(j.id)?.status, 'failed');
    const ids = up.state.hooks.map((h) => JSON.parse(h.body).id);
    assert.equal(new Set(ids).size, 2, 'webhook-out and the receiver would drop a repeated id as a duplicate');
    assert.deepEqual(up.state.published.map((p) => p.idempotencyKey), ids);
  } finally {
    up.state.usersStatus = 0;
  }
});

test('events: private receivers need COMPLETION_WEBHOOK_ALLOW_PRIVATE; a job failed by an expired lease is announced once', async () => {
  const blocked = testSystem(up.url, { ...hookEnv(), COMPLETION_WEBHOOK_ALLOW_PRIVATE: '' });
  up.state.hooks = [];
  const j = blocked.service.create({ source: 'atc-auth', format: 'csv' }, 'console');
  await blocked.worker.tick();
  const r = /** @type {any} */ (blocked.jobs.get(j.id));
  assert.deepEqual([r.status, r.event_status, up.state.hooks.length], ['succeeded', 'failed', 0], 'the loopback address is refused before any connection');

  const sys = testSystem(up.url, { ...hookEnv(), MAX_ATTEMPTS: '1' });
  const k = sys.service.create({ source: 'atc-auth', format: 'csv' }, 'console');
  const now = Date.now();
  sys.jobs.claim(now, 1, 1_000);
  up.state.hooks = [];
  await sys.worker.tick(now + 5_000);
  const lost = /** @type {any} */ (sys.jobs.get(k.id));
  assert.deepEqual([lost.status, lost.error_code, lost.event_status], ['failed', 'INTERRUPTED', 'sent']);
  assert.deepEqual(up.state.hooks.map((h) => JSON.parse(h.body).type), ['export.failed']);
});

test('events: a DNS lookup that outlives the per-attempt timeout fails with TIMEOUT at the deadline and sends nothing', async () => {
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.writeHead(200).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  try {
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), 600)));
    const guard = new NetGuard({ allowHttp: true, allowPrivate: true, allowedHosts: ['hooks.example'], lookup });
    const events = new CompletionEvents({ webhook: { url: `http://hooks.example:${port}/hook`, secret: SECRET, allowedHosts: ['hooks.example'], allowPrivate: true, allowHttp: true }, webhookOut: null, timeoutMs: 150, retries: 0, guard });
    const job = /** @type {any} */ ({ id: 'exp_1', status: 'succeeded', attempts: 1, source: 'atc-auth', format: 'csv', rows: 1, bytes: 10, file_name: 'x.csv', error_code: null, finished_at: Date.now() });
    const started = performance.now();
    await assert.rejects(events.publish(job, new AbortController().signal), /^Error: completion webhook timed out after 150ms resolving the address$/);
    const took = performance.now() - started;
    assert.ok(took >= 140 && took < 500, `ended at the 150 ms budget, took ${Math.round(took)} ms`);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(hits, 0, 'nothing sent after the lookup finally answered');
  } finally {
    server.close();
  }
});
