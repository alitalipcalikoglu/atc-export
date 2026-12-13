import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Config } from '../src/config.js';
import { testEnv } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight operation and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = Config.fromEnv(testEnv('http://127.0.0.1:9'));
  assert.equal(c.forceExitMs, 25_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(c.forceExitMs, c.worker.drainMs + Config.REQUEST_DRAIN_MS + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(Config.fromEnv(testEnv('http://127.0.0.1:9', { DRAIN_MS: '25000', AUDIT_DRAIN_MS: '30s' })).forceExitMs, 65_000);
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});

test('shutdown: steps run in the core order app.close → worker.stop → audit.drain → audit.close → db.close', async () => {
  const { Application } = await import('../src/application.js');
  const app = new Application(Config.fromEnv(testEnv('http://127.0.0.1:9', { AUDIT_DRAIN_MS: '1234' })));
  /** @type {string[]} */
  const calls = [];
  const spy = (/** @type {string} */ name, /** @type {unknown} */ result = undefined) => async (/** @type {unknown[]} */ ...args) => { calls.push(args.length ? `${name}(${JSON.stringify(args[0])})` : name); return result; };
  app.db.close();
  app.app = /** @type {any} */ ({ close: spy('app.close') });
  app.worker = /** @type {any} */ ({ stop: spy('worker.stop') });
  app.audit = /** @type {any} */ ({ drain: spy('audit.drain', { pending: 0 }), close: spy('audit.close') });
  app.db = /** @type {any} */ ({ close: spy('db.close') });
  /** @type {object[]} */
  const warned = [];
  for (const step of app.shutdownSteps({ warn: (o) => warned.push(o) })) await step();
  assert.deepEqual(calls, ['app.close', 'worker.stop', 'audit.drain({"timeoutMs":1234})', 'audit.close', 'db.close']);
  assert.equal(warned.length, 0);
});
