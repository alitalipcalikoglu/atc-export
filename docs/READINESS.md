# `atc-export` readiness contract

## Purpose
`atc-export` turns platform data into files in the background. A job names a source service, a
format (CSV/NDJSON/XLSX, CSV and NDJSON optionally gzip), filters and an optional column selection; an in-process worker pages through the source's own list API,
encodes rows (CSV formula-injection guarded) and streams them into a private atc-media file. The
file is downloaded through a short-lived signed URL; jobs and files are deleted after
`EXPORT_RETENTION_DAYS`.

## Dependencies
- **atc-media** (`MEDIA_URL` + `MEDIA_API_KEY`, required): destination. Must allow `text/csv` and
  `application/x-ndjson` (`ALLOWED_TYPES`), `application/gzip` for gzip exports, and recognise XLSX (ZIP) files for
  XLSX exports (atc-media 1.39 does not: those exports fail with `MEDIA_ERROR`) and `MAX_UPLOAD_BYTES >= EXPORT_MAX_BYTES`. When it is
  down, runs fail transiently and are retried; download and delete answer `502 MEDIA_ERROR`.
- **Sources** (`SOURCE_<NAME>_URL` + `SOURCE_<NAME>_API_KEY`, each optional): atc-audit, atc-auth,
  atc-shortlink, atc-flags, atc-media, atc-content, atc-payments, atc-status, atc-queue,
  atc-scheduler, atc-webhook-out and atc-notify. Read keys, except notify, which needs an admin-role
  key (every sender's messages and the suppression list). Called only by the worker, never in the
  request path; only configured sources are offered.
- **atc-notify** (`NOTIFY_URL` + `NOTIFY_API_KEY`, optional): completion e-mails (`generic`
  template); a failed mail never fails the job.
- **Completion receiver** (`COMPLETION_WEBHOOK_URL` + `COMPLETION_WEBHOOK_SECRET`, optional): signed
  `export.completed` / `export.failed` POST; https, host allowlist (`COMPLETION_WEBHOOK_ALLOWED_HOSTS`, default
  the URL's host), public addresses unless `COMPLETION_WEBHOOK_ALLOW_PRIVATE=true`, address pinned (core
  `NetGuard` + `HttpCaller`). A failure is recorded on the job (`completionEvent: failed`), never fails it.
- **atc-webhook-out** (`WEBHOOK_OUT_URL` + `WEBHOOK_OUT_API_KEY`, optional): the same events published with
  an `Idempotency-Key`; same failure handling.
- **atc-audit** (`AUDIT_URL` + `AUDIT_API_KEY`, optional): forwarding of write/download events,
  buffered and off the request path.

## Persistence
SQLite (`node:sqlite`, WAL, `busy_timeout = 5000`) at `DB_PATH` (`./data/export.db`; Docker
`/data/export.db`). One table `jobs` (id, source, format, filters JSON, notify_email, status,
attempts, max_attempts, next_run_at, owner_token, lease_until, cancel_requested, rows, bytes,
file_id, file_name, error_code, error, notify_status, event_status, schedule_id, created_by and
timestamps, resume checkpoint, options JSON); indexes `(status, next_run_at)`, `finished_at`,
`(created_at, id)` and `(schedule_id, created_at)`. Table `schedules` (cron, export spec, enabled,
next/last run, last job, last error, runs) with indexes on due time and `(created_at, id)`; table
`leases` (named lease of the schedule tick between processes). Migrations: 4 so far (v1 the table, v2 the resume checkpoint
columns, v3 the `options` column, v4 the `(created_at, id)` list index, v5 the table rebuilt so `format` may be `xlsx`, v6 `checkpoint_spool`, v7 `event_status`, v8 `schedules`, `leases` and `jobs.schedule_id`); ordered blocks tracked by `user_version`,
snapshot with `VACUUM INTO` before upgrading an existing file, no down migrations. Export bytes are
never stored here, only in media.

## Health endpoint
`GET /health` returns `{ status: 'ok' }` without I/O.

## Readiness endpoint
`GET /ready`: `db.ping()` cached 10 s; adds `worker: running|stopped`. A failure answers `503 { status: 'unavailable',
error: 'a dependency is not ready' }` and logs the cause (never returned: the route needs no credentials). Upstream services are not
probed (a source being down must not take this service out of rotation).

## Graceful shutdown
`SIGTERM`/`SIGINT` (core order): HTTP drains (in-flight requests, bounded by 5 s) → the worker stops
claiming and running the schedule tick, hands the schedule lease back, and aborts running exports,
handing them back to the queue without counting the attempt; completion events still in delivery are
awaited in the same window (bounded by `DRAIN_MS`, default 10 s, max 25 s) →
`audit.drain({ timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the buffered audit events with backoff until the buffer is empty or the budget is spent) → `audit.close()` (one last request per pending batch, no backoff; what still fails is lost and logged once) → database closes. The force-exit budget is derived, not fixed: `Config.forceExitMs` = `DRAIN_MS` (10 000) +
5 000 (request drain) + `AUDIT_DRAIN_MS` (5 000) + 5 000 margin = 25 000 ms by default; PM2 `kill_timeout`
is 30 s and must stay above it (`test/shutdown.test.js` checks the default). An unhandled rejection runs
the same steps and exits 1. An aborted upload is discarded by media.

## Resource limits
`EXPORT_MAX_ROWS` (1 000 000), `EXPORT_MAX_BYTES` (256 MiB) per export; `WORKER_CONCURRENCY` (2)
parallel exports; XLSX at most 1 048 575 data rows (one sheet), text cells cut at 32 767 characters, files
under 4 GiB (no ZIP64); output is streamed in 64 KiB chunks (gzip and the XLSX ZIP are produced while uploading) (memory per export: one source page plus one
chunk); `BODY_LIMIT` 64 KiB; `RATE_LIMIT_MAX` 600 requests per key per minute; PM2
`max_memory_restart` 300 MB.

## Timeouts
Source request `UPSTREAM_TIMEOUT_MS` (15 s) per attempt (completion events too); for the streamed pages of
atc-audit it is an idle timeout (the wait for the headers and for each next piece of the body); whole upload `UPLOAD_TIMEOUT_MS` (10 min);
media sign/delete and notify use the upstream timeout. Lease `LEASE_MS` (15 s), heartbeat
`HEARTBEAT_MS` (5 s, at most half the lease): a crashed worker's jobs are taken over within 15 s.

## Retry policy
Per request: `REQUEST_RETRIES` (3) on network errors, timeouts, 408, 429, 5xx, backoff 250 ms
doubling to 10 s. Per run: transient failures requeue the job with `next_run_at` (30 s doubling,
max 10 min) until `MAX_ATTEMPTS` (3); permanent errors (4xx, caps) fail at once. Uploads are not
retried within a run (the stream cannot be replayed); the whole run is. Audit forwarding retries on
its own timer.

## Scheduled exports
`SCHEDULES_ENABLED` (true) runs the tick inside the worker loop every 5 s: the process holding the
`schedules` lease (renewed every tick, `LEASE_MS` long, at least 15 s; handed back at shutdown) turns due
schedules into ordinary jobs, creating the job and moving the schedule to its next run in one
transaction fenced on the run time it read (no lost or doubled firing, also across processes). Runs
missed while no process held the lease follow the schedule's `catchUp` (`none` skipped, `one` run
once, `all` queued each, at most 100), decided when a process takes the lease; a run less than 10 s
late counts as on time. A firing whose previous job is still queued or running is skipped; a firing
that cannot create its job records `lastError`. Cron is 5 fields in the schedule's IANA `timezone`. `SCHEDULES_MAX` (100) caps the
schedules kept (`429 QUOTA_EXCEEDED`).

## Idempotency
`POST /v1/exports`, `POST /v1/schedules`, cancel and retry honour `Idempotency-Key` (core `Idempotency`, 24 h, per API key
and caller): a repeat replays the first 2xx answer instead of queueing a second job. Without the
header each create queues a job, and cancel, retry and delete are guarded state transitions (`409
INVALID_STATE` when repeated). Completion e-mails send the `Idempotency-Key`
`atc-export:<id>:<attempt>` header to atc-notify. Reruns always produce a new file; a file uploaded by a
worker that lost its lease is deleted.

## Backup
The SQLite file (job metadata). Export files live in media and expire with their jobs; restoring an
old job database can reference files media already deleted (download then fails with
`MEDIA_ERROR`, delete treats a missing file as deleted).

## Restore
Stop, replace `DB_PATH` (remove stale sidecars), start. Running jobs in the restored file are
recovered as interrupted.

## Metrics
`export_jobs{status}`, `export_jobs_finished_24h{outcome}`, `export_bytes_24h`,
`export_stored_bytes`, `export_jobs_by_source{source}`, `export_schedules` (database);
`export_schedule_runs_total{result="fired|skipped|failed|missed"}` (`missed`: schedules whose missed runs `catchUp: none` skipped), `export_worker_events_total{event}`,
`export_worker_in_flight`, `export_process_uptime_seconds` (process-local).

## Logging

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify request logs with request id and trace context, `authorization` redacted; worker logs under
`component: worker` with job id, attempt and error code. Exported data is never logged.

## Tracing
`X-Request-Id` accepted or generated; `traceparent` continued from one of the `TRUSTED_PROXIES`. Worker calls
to sources and media start their own requests (no inbound trace to continue).

## Security model
Bearer keys with `read`/`write`/`readwrite`, constant-time comparison. A `read` key can obtain
download URLs, so it reaches every exported row. Files are private in media and only reachable
through signed URLs valid `DOWNLOAD_TTL_SEC`. CSV cells are injection-guarded (control characters
removed, then `=`, `+`, `-`, `@`, `|` after optional whitespace, or a leading tab/CR, get a `'` prefix).
Filters are validated per source and passed as query parameters only (no path injection; content's
namespace is pattern-checked and encoded). The service's source keys should be read-only there.
Actor identity: a key in `ACTOR_KEYS` (the console) must prove the person behind every write with a signature
under `ACTOR_SIGNING_KEY` over service id, person, key id, time and role (service-core `Actor`, checked before
validation and idempotent replay); a leaked console key alone cannot write, nor name anyone.

## Scaling model
**B — single-node stateful.** One process per SQLite file is what PM2 ships (`instances: 1`); the
worker is in the same process. Two or more processes on one host may share the file (same `DB_PATH`,
same `SPOOL_DIR`, own `PORT`; tested with two workers on one database): claims are `BEGIN IMMEDIATE`
transactions and fenced on the owner token; `inFlight` is keyed by that token and the token is part
of the spool file name (`<id>.<token>.<format>`), so a stale run and its successor never share a file
(the successor copies the checkpointed file, the stale run removes its own unless a checkpoint still
points at it); a process never claims a job it is still running; start-up recovery takes only jobs
whose lease expired. Different hosts (network filesystems) are not supported.

## Known failure modes
- **Media down**: runs fail transiently and retry; after `MAX_ATTEMPTS` the job fails with
  `MEDIA_ERROR`; retention keeps jobs whose file could not be deleted.
- **Source down or slow**: same retry path; a slow source holds a worker slot up to the timeouts.
- **Media rejects the type** (ALLOWED_TYPES not extended): permanent `MEDIA_ERROR` on every export.
- **Killed without shutdown**: running jobs are reclaimed once their lease expires (`LEASE_MS`, at start or by
  the next pass of any worker; counted as an attempt).
- **Source answer cut off** (connection broken or silent mid-body): transient; the run resumes at the last
  checkpointed page.
- **Audit's own row cap**: exports page past it. An answer without `X-Export-Max-Rows`, or a full page without
  `X-Next-Cursor` (a proxy that strips headers), fails the export with `UPSTREAM_ERROR` instead of cutting it.
