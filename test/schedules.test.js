import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Cron } from '../src/domain/cron.js';
import { ExportError } from '../src/domain/errors.js';
import { ScheduleRunner } from '../src/schedule-runner.js';
import { READ_KEY, RW_KEY, UP_KEY, WRITE_KEY, bearer, buildApp, fakeUpstream, silent, testSystem } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ExportError && e.code === code;
const at = (/** @type {string} */ iso) => Date.parse(iso);
/** @type {Awaited<ReturnType<typeof fakeUpstream>>} */ let up;
before(async () => { up = await fakeUpstream(); });
after(() => up.close());

test('Cron: fields, ranges, steps, names, macros and the day-of-month / weekday rule (UTC)', () => {
  const next = (/** @type {string} */ e, /** @type {string} */ from) => new Date(/** @type {number} */ (Cron.parse(e).next(at(from)))).toISOString();
  const sunday = '2026-12-13T10:07:30.000Z';
  assert.equal(next('*/15 * * * *', sunday), '2026-12-13T10:15:00.000Z');
  assert.equal(next('0 2 * * *', sunday), '2026-12-14T02:00:00.000Z');
  assert.equal(next('0 6 * * mon', sunday), '2026-12-14T06:00:00.000Z');
  assert.equal(next('0 0 * * 7', sunday), '2026-12-20T00:00:00.000Z', '7 is Sunday');
  assert.equal(next('0 0 29 2 *', sunday), '2028-02-29T00:00:00.000Z');
  assert.equal(next('30 9 1,15 * fri', sunday), '2026-12-15T09:30:00.000Z', 'day 15 or a Friday, whichever comes first');
  assert.equal(next('0 8-18/5 * * *', sunday), '2026-12-13T13:00:00.000Z');
  assert.equal(next('0 0 1 jan-mar/2 *', sunday), '2027-01-01T00:00:00.000Z');
  assert.equal(next('@monthly', sunday), '2027-01-01T00:00:00.000Z');
  assert.equal(next('10 10 * * *', '2026-12-13T10:10:00.000Z'), '2026-12-14T10:10:00.000Z', 'strictly after');
  for (const bad of ['0 0 30 2 *', '60 * * * *', '* * *', '5-1 * * * *', '*/0 * * * *', '0 0 * * funday', '@reboot', '', 'x'.repeat(101)]) assert.throws(() => Cron.parse(bad), fails('INVALID_CRON'), bad);
});

test('ScheduleService: checked like an export, quota, patch semantics, delete', () => {
  let now = at('2026-12-13T10:00:00.000Z');
  const { schedules } = testSystem(up.url, { SCHEDULES_MAX: '2' }, { now: () => now });
  const s = schedules.create({ cron: '0 2 * * *', source: 'atc-auth', format: 'csv', csv: { delimiter: ';' }, filters: { email: 'a@b.co' } }, 'console', 'readwrite');
  assert.deepEqual([s.id.startsWith('sch_'), s.enabled, s.next_run_at, s.created_by, JSON.parse(s.options)], [true, 1, at('2026-12-14T02:00:00.000Z'), 'console', { csv: { delimiter: ';', bom: false } }]);
  assert.throws(() => schedules.create({ cron: 'nope', source: 'atc-auth', format: 'csv' }, 'x', 'readwrite'), fails('INVALID_CRON'));
  assert.throws(() => schedules.create({ cron: '@daily', source: 'atc-flags', format: 'csv' }, 'x', 'readwrite'), fails('UNKNOWN_SOURCE'));
  assert.throws(() => schedules.create({ cron: '@daily', source: 'atc-auth', format: 'csv', columns: [{ key: 'nope' }] }, 'x', 'readwrite'), fails('INVALID_COLUMNS'));
  const off = schedules.create({ cron: '@daily', source: 'atc-auth', format: 'ndjson', enabled: false }, 'x', 'readwrite');
  assert.equal(off.next_run_at, null);
  assert.throws(() => schedules.create({ cron: '@daily', source: 'atc-auth', format: 'csv' }, 'x', 'readwrite'), fails('QUOTA_EXCEEDED'));

  now = at('2026-12-13T12:00:00.000Z');
  let u = schedules.update(s.id, { format: 'xlsx' }, 'readwrite');
  assert.deepEqual([u.format, JSON.parse(u.options), u.next_run_at], ['xlsx', {}, at('2026-12-14T02:00:00.000Z')], 'csv options dropped with the format; next run kept');
  u = schedules.update(s.id, { cron: '0 * * * *', columns: [{ key: 'id' }], name: 'hourly ids' }, 'readwrite');
  assert.deepEqual([u.cron, u.name, u.next_run_at, JSON.parse(u.options).columns], ['0 * * * *', 'hourly ids', at('2026-12-13T13:00:00.000Z'), [{ key: 'id', header: 'id' }]]);
  u = schedules.update(s.id, { columns: null, enabled: false }, 'readwrite');
  assert.deepEqual([u.enabled, u.next_run_at, JSON.parse(u.options)], [0, null, {}]);
  u = schedules.update(s.id, { enabled: true }, 'readwrite');
  assert.equal(u.next_run_at, at('2026-12-13T13:00:00.000Z'), 'enabling counts from now');
  assert.throws(() => schedules.update(s.id, { compress: 'gzip' }, 'readwrite'), fails('INVALID_OPTIONS'), 'the merged export is checked again');
  assert.throws(() => schedules.update('sch_nope', { enabled: true }, 'readwrite'), fails('SCHEDULE_NOT_FOUND'));
  schedules.delete(off.id);
  assert.throws(() => schedules.delete(off.id), fails('SCHEDULE_NOT_FOUND'));
});

test('ScheduleRunner: a due schedule becomes an ordinary job, moves to its next run, skips while the last job is active', async () => {
  let now = at('2026-12-13T01:59:00.000Z');
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const sys = testSystem(up.url, {}, { now: () => now });
  const runner = new ScheduleRunner({ schedules: sys.scheduleStore, exports: sys.service, audit, log: silent, enabled: true, leaseMs: 60_000, now: () => now });
  const s = sys.schedules.create({ cron: '0 2 * * *', source: 'atc-auth', format: 'csv', columns: [{ key: 'id' }] }, 'console', 'readwrite');
  assert.equal(runner.tick(now), 0, 'not due yet');
  now = at('2026-12-13T02:00:10.000Z');
  assert.equal(runner.tick(now), 1);
  let row = /** @type {any} */ (sys.scheduleStore.get(s.id));
  const job = /** @type {any} */ (sys.jobs.get(row.last_job_id));
  assert.deepEqual([job.status, job.schedule_id, job.created_by, JSON.parse(job.options).columns], ['queued', s.id, 'console', [{ key: 'id', header: 'id' }]]);
  assert.deepEqual([row.runs, row.last_run_at, row.next_run_at, row.last_error], [1, now, at('2026-12-14T02:00:00.000Z'), null]);
  assert.equal(runner.tick(now), 0, 'fired once per due time');

  now = at('2026-12-14T02:00:05.000Z');
  assert.equal(runner.tick(now), 0, 'the previous job is still queued: skipped');
  row = /** @type {any} */ (sys.scheduleStore.get(s.id));
  assert.match(row.last_error, /still queued/);
  assert.deepEqual([row.runs, row.next_run_at], [1, at('2026-12-15T02:00:00.000Z')]);

  await sys.worker.tick(now);
  assert.equal(sys.jobs.get(job.id)?.status, 'succeeded');
  now = at('2026-12-20T09:00:00.000Z');
  assert.equal(runner.tick(now), 1, 'missed runs while down fire once');
  row = /** @type {any} */ (sys.scheduleStore.get(s.id));
  assert.deepEqual([row.runs, row.next_run_at, row.last_error], [2, at('2026-12-21T02:00:00.000Z'), null]);

  sys.scheduleStore.update(s.id, { source: 'atc-flags', next_run_at: now }, now);
  sys.jobs.delete(row.last_job_id);
  assert.equal(runner.tick(now + 1), 0);
  row = /** @type {any} */ (sys.scheduleStore.get(s.id));
  assert.match(row.last_error, /not configured/);
  assert.equal(row.enabled, 1, 'the schedule is kept');
  assert.deepEqual(audit.buffer.map((e) => [e.action, e.outcome, e.target?.id]), [
    ['atc-export.schedule.run', 'success', s.id], ['atc-export.schedule.run', 'failure', s.id], ['atc-export.schedule.run', 'success', s.id], ['atc-export.schedule.run', 'failure', s.id],
  ]);
  assert.deepEqual([audit.buffer[0].actor, audit.buffer[1].meta], [{ type: 'service', id: 'atc-export' }, { skipped: true, previous: job.id }]);
  assert.deepEqual(runner.counters, { fired: 2, skipped: 1, failed: 1 });
});

test('ScheduleRunner: one process holds the lease; another takes over once it lapses or is handed back; SCHEDULES_ENABLED=false never ticks', () => {
  let now = at('2026-12-13T02:00:30.000Z');
  const sys = testSystem(up.url, {}, { now: () => now });
  const a = new ScheduleRunner({ schedules: sys.scheduleStore, exports: sys.service, log: silent, enabled: true, leaseMs: 60_000, owner: 'a', now: () => now });
  const b = new ScheduleRunner({ schedules: sys.scheduleStore, exports: sys.service, log: silent, enabled: true, leaseMs: 60_000, owner: 'b', now: () => now });
  const s = sys.schedules.create({ cron: '* * * * *', source: 'atc-auth', format: 'ndjson' }, 'x', 'readwrite');
  sys.scheduleStore.update(s.id, { next_run_at: now }, now);
  assert.equal(b.tick(now) + a.tick(now), 1, 'the first to tick holds the lease, the other does nothing');
  sys.jobs.cancelQueued(String(sys.scheduleStore.get(s.id)?.last_job_id), now);
  now += 60_000;
  assert.equal(a.tick(now), 0, 'a does not hold the lease');
  now += 61_000;
  assert.equal(a.tick(now), 1, 'b stopped renewing: a takes over');
  a.stop();
  sys.jobs.cancelQueued(String(sys.scheduleStore.get(s.id)?.last_job_id), now);
  now += 60_000;
  assert.equal(b.tick(now), 1, 'handed back at shutdown: b does not wait for the lease to lapse');
  const off = new ScheduleRunner({ schedules: sys.scheduleStore, exports: sys.service, log: silent, enabled: false, leaseMs: 60_000, now: () => now });
  assert.equal(off.maybeTick(now + 600_000), 0);
});

test('API: schedules CRUD with roles, errors, paging, audit, and the jobs they create', async (t) => {
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const ADMIN_KEY = 'z'.repeat(40);
  const { app, runner, worker } = await buildApp(up.url, { SCHEDULES_MAX: '3', EXPORT_API_KEYS: `console:${RW_KEY},dashboard:${READ_KEY}:read,ops:${WRITE_KEY}:write,root:${ADMIN_KEY}:admin`, SOURCE_NOTIFY_URL: up.url, SOURCE_NOTIFY_API_KEY: UP_KEY }, { audit });
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  let res = await app.inject({ method: 'POST', url: '/v1/schedules', headers: h, payload: { name: 'nightly users', cron: '0 2 * * *', source: 'atc-auth', format: 'xlsx', columns: [{ key: 'id', header: 'User' }] } });
  assert.equal(res.statusCode, 201, res.body);
  const s = json(res).schedule;
  assert.equal(res.headers.location, `/v1/schedules/${s.id}`);
  assert.deepEqual([s.name, s.cron, s.timezone, s.enabled, s.format, s.columns, s.compress, s.runs, s.lastJobId], ['nightly users', '0 2 * * *', 'UTC', true, 'xlsx', [{ key: 'id', header: 'User' }], null, 0, null]);
  assert.match(s.nextRunAt, /T02:00:00\.000Z$/);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/schedules', headers: bearer(READ_KEY), payload: { cron: 'bad', source: 'x', format: 'x' } })).statusCode, 403, 'role before body');
  for (const [payload, code] of /** @type {[any, string][]} */ ([
    [{ cron: '61 * * * *', source: 'atc-auth', format: 'csv' }, 'INVALID_CRON'],
    [{ cron: '@daily', source: 'atc-auth', format: 'csv', columns: [{ key: 'x' }] }, 'INVALID_COLUMNS'],
    [{ cron: '@daily', source: 'atc-auth', format: 'csv', extra: 1 }, 'VALIDATION_FAILED'],
  ])) {
    res = await app.inject({ method: 'POST', url: '/v1/schedules', headers: h, payload });
    assert.deepEqual([res.statusCode, json(res).error.code], [400, code], code);
  }
  res = await app.inject({ method: 'POST', url: '/v1/schedules', headers: bearer(WRITE_KEY), payload: { cron: '@daily', source: 'atc-notify-suppressions', format: 'csv' } });
  assert.deepEqual([res.statusCode, json(res).error.code], [403, 'FORBIDDEN'], 'personal-data sources need admin here too');
  const s2 = json(await app.inject({ method: 'POST', url: '/v1/schedules', headers: bearer(ADMIN_KEY), payload: { cron: '@daily', source: 'atc-notify-suppressions', format: 'csv', enabled: false } })).schedule;
  const s3 = json(await app.inject({ method: 'POST', url: '/v1/schedules', headers: h, payload: { cron: '0 0 1 1 *', source: 'atc-auth', format: 'csv' } })).schedule;
  res = await app.inject({ method: 'POST', url: '/v1/schedules', headers: h, payload: { cron: '@hourly', source: 'atc-auth', format: 'csv' } });
  assert.deepEqual([res.statusCode, json(res).error.code], [429, 'QUOTA_EXCEEDED']);

  let page = json(await app.inject({ url: '/v1/schedules?limit=2', headers: bearer(READ_KEY) }));
  assert.deepEqual(page.items.map((/** @type {any} */ x) => x.id), [s3.id, s2.id]);
  page = json(await app.inject({ url: `/v1/schedules?limit=2&cursor=${page.nextCursor}`, headers: bearer(READ_KEY) }));
  assert.deepEqual([page.items.map((/** @type {any} */ x) => x.id), page.nextCursor], [[s.id], null]);
  assert.deepEqual(json(await app.inject({ url: '/v1/schedules?enabled=false', headers: h })).items.map((/** @type {any} */ x) => x.id), [s2.id]);
  assert.equal(json(await app.inject({ url: '/v1/schedules?cursor=zz', headers: h })).error.code, 'INVALID_CURSOR');
  assert.equal(json(await app.inject({ url: `/v1/schedules/sch_${'0'.repeat(8)}${'a'.repeat(16)}`, headers: h })).error.code, 'SCHEDULE_NOT_FOUND');

  res = await app.inject({ method: 'PATCH', url: `/v1/schedules/${s2.id}`, headers: h, payload: { enabled: true } });
  assert.deepEqual([res.statusCode, json(res).error.code], [403, 'FORBIDDEN'], 'editing re-checks the role');
  res = await app.inject({ method: 'PATCH', url: `/v1/schedules/${s.id}`, headers: h, payload: { cron: '*/5 * * * *', name: null } });
  assert.deepEqual([res.statusCode, json(res).schedule.cron, json(res).schedule.name], [200, '*/5 * * * *', null]);
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/schedules/${s.id}`, headers: h, payload: {} })).statusCode, 400);

  runner.tick(Date.parse(json(res).schedule.nextRunAt));
  const fired = json(await app.inject({ url: `/v1/schedules/${s.id}`, headers: h })).schedule;
  assert.equal(fired.runs, 1);
  const jobs = json(await app.inject({ url: `/v1/exports?scheduleId=${s.id}`, headers: h })).items;
  assert.deepEqual(jobs.map((/** @type {any} */ j) => [j.id, j.scheduleId, j.format]), [[fired.lastJobId, s.id, 'xlsx']]);
  await worker.tick();

  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/schedules/${s.id}`, headers: h })).statusCode, 204);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/schedules/${s.id}`, headers: h })).statusCode, 404);
  assert.equal(json(await app.inject({ url: `/v1/exports/${fired.lastJobId}`, headers: h })).export.scheduleId, s.id, 'jobs outlive their schedule');
  const st = json(await app.inject({ url: '/v1/stats', headers: h }));
  assert.deepEqual(st.schedules, { total: 2, tick: 'enabled' });
  const m = (await app.inject({ url: '/metrics', headers: h })).body;
  assert.match(m, /^export_schedules 2$/m);
  assert.match(m, /^export_schedule_runs_total\{result="fired"\} 1$/m);
  const actions = audit.buffer.filter((e) => e.action.startsWith('atc-export.schedule.')).map((e) => [e.action, e.outcome]);
  assert.deepEqual(actions, [
    ['atc-export.schedule.create', 'success'], ['atc-export.schedule.create', 'denied'], ['atc-export.schedule.create', 'denied'], ['atc-export.schedule.create', 'success'], ['atc-export.schedule.create', 'success'],
    ['atc-export.schedule.update', 'denied'], ['atc-export.schedule.update', 'success'], ['atc-export.schedule.delete', 'success'],
  ]);
  const created = audit.buffer.find((e) => e.action === 'atc-export.schedule.create');
  assert.deepEqual(created?.meta, { source: 'atc-auth', format: 'xlsx', cron: '0 2 * * *', enabled: true, filters: {}, notify: false });
});
