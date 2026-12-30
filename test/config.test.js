import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

const URL_ = 'http://127.0.0.1:9';

test('Config: defaults, roles, configured sources only', () => {
  const c = Config.fromEnv(testEnv(URL_, { PORT: '' }));
  assert.equal(c.port, 3014);
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['console', 'readwrite'], ['dashboard', 'read'], ['ops', 'write']]);
  assert.deepEqual(Object.keys(c.sources), ['atc-audit', 'atc-auth', 'atc-content']);
  assert.deepEqual(c.limits, { maxRows: 1000000, maxBytes: 268435456, retentionDays: 7, downloadTtlSec: 300 });
  assert.equal(c.worker.concurrency, 2);
  const d = Config.fromEnv(testEnv(URL_, { PORT: '', LEASE_MS: '', HEARTBEAT_MS: '' }));
  assert.deepEqual([d.worker.leaseMs, d.worker.heartbeatMs], [15_000, 5_000], 'a crashed worker\'s jobs are taken over within 15 s');
  assert.equal(c.appName, 'atc-web');
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.worker) && Object.isFrozen(c.sources));
  assert.equal(Config.fromEnv(testEnv(URL_, { NOTIFY_URL: '', NOTIFY_API_KEY: '' })).notify, null);
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(URL_, o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ EXPORT_API_KEYS: '' }, /EXPORT_API_KEYS is required/);
  bad({ EXPORT_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  bad({ ALLOW_INSECURE_URLS: '' }, /ALLOW_INSECURE_URLS/);
  bad({ MEDIA_URL: '', MEDIA_API_KEY: '' }, /MEDIA_URL and MEDIA_API_KEY are required/);
  bad({ SOURCE_FLAGS_URL: URL_ }, /SOURCE_FLAGS_URL and SOURCE_FLAGS_API_KEY must be set together/);
  bad({ SOURCE_FLAGS_URL: 'ftp://x', SOURCE_FLAGS_API_KEY: 'k'.repeat(40) }, /must use https/);
  bad({ NOTIFY_API_KEY: 'short' }, /at least 32/);
  bad({ HEARTBEAT_MS: '4000', LEASE_MS: '6000' }, /at most half/);
  bad({ TLS_KEY_PATH: '/k.pem' }, /must be set together/);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(URL_, o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
