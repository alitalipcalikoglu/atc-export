# atc-export

Background data exports to files. A job names a source service (audit events, users, short links, feature flags, media files, translation keys), a format (CSV, NDJSON or XLSX), filters and optionally a column selection and gzip compression; a durable worker pages through that service's own list API, encodes the rows (CSV formula-injection guarded) and streams them into a private atc-media file. The file is fetched through a short-lived signed URL, an optional e-mail goes out through atc-notify, finished jobs can be announced to a signed webhook or through atc-webhook-out, exports can recur on a cron schedule, and jobs and files are deleted after a retention window. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `@atc-web/atc-service-core`. Storage is SQLite via `node:sqlite` (Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # EXPORT_API_KEYS, MEDIA_URL/MEDIA_API_KEY and the sources you want
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-export .
docker run -p 3014:3014 -v atc-export-data:/data --env-file .env atc-export
```

atc-media must accept the files: add `text/csv,application/x-ndjson` to its `ALLOWED_TYPES` (opt-in there; `application/gzip` too for `compress: "gzip"`). XLSX exports need `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` in that list as well (atc-media 1.40 and later recognise the package; an older atc-media refuses it and the job fails with a permanent `MEDIA_ERROR`). Accept uploads of `EXPORT_MAX_BYTES` from this service's key (`KEY_MAX_UPLOAD_BYTES=atc-export:<bytes>`, or a `MAX_UPLOAD_BYTES` at least that large).

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **Job**: `queued → running → succeeded | failed | cancelled`. Transient failures (network, timeout, 408/429/5xx) send it back to `queued` with a backoff until `MAX_ATTEMPTS`; permanent ones (4xx, caps) fail at once. `retry` queues a failed or cancelled job again from scratch (a failed or cancelled job keeps no checkpoint); `cancel` stops a queued job at once and a running one at its next heartbeat.
- **Worker**: in-process, `WORKER_CONCURRENCY` jobs at a time. Each claim carries an owner token and a lease that a heartbeat renews; every finishing write is fenced on the token, and the run's spool file is named after it. Expired leases (crash, hang) are reclaimed, at start too (a job whose lease is still live is left to the process renewing it); on shutdown running jobs go back to the queue.
- **Output**: written page by page to a local spool file (`SPOOL_DIR`), with a checkpoint (next cursor, rows, bytes) after every page; then streamed in 64 KiB chunks into `PUT /v1/files` of atc-media as a private file. A rerun after a transient failure, a restart or a lost lease truncates the spool to the last checkpoint and continues from the saved cursor, so a large export does not read its source again. `atc-audit` is read in pages of 2 000 events through its streaming export, past that service's own row cap: an export is complete or it fails. The spool file is removed when the job finishes.
- **Formats**: CSV (RFC 4180, formula-injection guarded, optional `;`/tab delimiter and BOM), NDJSON, and XLSX (a minimal OOXML workbook written in this repo: one sheet, inline strings, numbers as numbers, ISO dates as date cells, bold frozen header row; at most 1 048 575 data rows). `columns: [{ key, header? }]` picks and orders the source's columns and renames their headers (NDJSON keeps only the picked keys). `compress: "gzip"` stores a CSV or NDJSON export as `.csv.gz` / `.ndjson.gz` (the file itself is gzip, no `Content-Encoding`). `EXPORT_MAX_ROWS` and `EXPORT_MAX_BYTES` count the rows and the uncompressed bytes.
- **Schedules**: a cron (5 fields) evaluated in an IANA `timezone`, a `catchUp` policy for runs missed while the service was down (`none` skip, `one` run once, `all` queue each), plus the same export spec as `POST /v1/exports`, checked the same way when saved. The worker's loop fires due schedules (one process at a time holds a lease) and each firing creates an ordinary job carrying `scheduleId`. Missed runs fire once; a firing while the previous job is still queued or running is skipped; a firing that cannot create its job records `lastError` and the schedule stays.
- **Sources**: only those with `SOURCE_<NAME>_URL` and `SOURCE_<NAME>_API_KEY` are offered (`GET /v1/sources` lists them with their filters and CSV columns).

| Source | Reads | Filters |
|---|---|---|
| `atc-audit` | `GET /v1/events/export` (streamed NDJSON) | `source`, `actionPrefix`, `outcome`, `actorId`, `targetType`, `targetId`, `from`, `to` |
| `atc-auth` | `GET /v1/users` | `email` |
| `atc-shortlink` | `GET /v1/links` | `q`, `tag`, `status`, `createdBy` |
| `atc-flags` | `GET /v1/flags` | `q`, `tag`, `kind`, `archived` |
| `atc-media` | `GET /v1/files` (metadata) | – (**personal data**: file names), `admin` export keys only. `SOURCE_MEDIA_API_KEY` lists its own files only, unless it is an `admin` key there or a `read` key in media's `READ_ALL_KEYS` |
| `atc-content` | `GET /v1/namespaces/:ns/keys` | `namespace`*, `locale`*, `missing`, `q` |
| `atc-payments` | `GET /v1/payments` | `status` |
| `atc-payments-ledger` | `GET /v1/ledger` | – |
| `atc-status` | `GET /v1/incidents` | `monitor`, `state` |
| `atc-status-alerts` | `GET /v1/alerts` | `state` |
| `atc-queue` | `GET /v1/queues/:q/messages` | `queue`*, `state` (dead letters by default) |
| `atc-scheduler` | `GET /v1/runs` | `job`, `status` |
| `atc-webhook-out` | `GET /v1/deliveries` | `status`, `subscription` |
| `atc-notify` | `GET /v1/messages` | `status` — **personal data** (every sender's recipients), `admin` export keys only |
| `atc-notify-suppressions` | `GET /v1/suppressions` | – (**personal data**: the suppression list), `admin` export keys only |

## API

All `/v1/*` routes and `/metrics` need `Authorization: Bearer <secret>`. Full contract: [openapi.yaml](openapi.yaml), also at `GET /openapi.yaml`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness, readiness (DB ping, worker state), identity and capabilities |
| GET | `/metrics` | read | Prometheus text |
| GET | `/v1/sources` | read | Configured sources, filters, columns |
| POST | `/v1/exports` | write | `{ source, format: csv\|ndjson\|xlsx, filters?, columns?: [{ key, header? }], compress?: "gzip", csv?: { delimiter: ","\|";"\|"\t", bom }, notifyEmail? }` → `202` job |
| GET | `/v1/exports` | read | Newest first; `status`, `source`, `scheduleId`, `limit`, `cursor` |
| GET | `/v1/exports/:id` | read | Job with progress (`rows`, `bytes`), timestamps, error, notification state, `expiresAt` |
| POST | `/v1/exports/:id/cancel` | write | Queued: cancelled at once; running: stops at the next heartbeat |
| POST | `/v1/exports/:id/retry` | write | Failed or cancelled only; starts over |
| GET | `/v1/exports/:id/download` | read (personal data: admin) | `{ url, expiresAt }` signed media URL, `DOWNLOAD_TTL_SEC` |
| DELETE | `/v1/exports/:id` | write | Deletes the job, then its media file (a file that cannot be removed then is logged, never a dangling job); not while running |
| GET | `/v1/stats` | read | Queued, running, last 24 h (succeeded, failed, cancelled, rows, bytes), stored bytes, per source, schedules |
| POST | `/v1/schedules` | write | `{ name?, cron, timezone, catchUp, enabled?, source, format, filters?, columns?, compress?, csv?, notifyEmail? }` → `201` schedule (personal-data sources need `admin`) |
| GET | `/v1/schedules` | read | Newest first; `enabled`, `source`, `limit`, `cursor` |
| GET | `/v1/schedules/:id` | read | Schedule with `nextRunAt`, `lastRunAt`, `lastJobId`, `lastError`, `runs` |
| PATCH | `/v1/schedules/:id` | write | Any subset of the create fields (`null` clears `name`, `columns`, `compress`, `notifyEmail`); the export is checked again with the caller's role |
| DELETE | `/v1/schedules/:id` | write | Deletes the schedule; jobs it created stay |

Errors are `{ "error": { "code", "message", "details"? } }`: `VALIDATION_FAILED`, `UNKNOWN_SOURCE`, `INVALID_FILTER`, `INVALID_OPTIONS`, `INVALID_COLUMNS`, `INVALID_CRON`, `INVALID_TIMEZONE`, `NOTIFY_DISABLED`, `INVALID_CURSOR` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `EXPORT_NOT_FOUND`, `SCHEDULE_NOT_FOUND`, `NOT_FOUND` (404); `INVALID_STATE`, `NO_FILE`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `RATE_LIMITED`, `QUOTA_EXCEEDED` (429); `MEDIA_ERROR` (502). A job's own `error.code` is one of `UPSTREAM_ERROR`, `MEDIA_ERROR`, `TOO_MANY_ROWS`, `TOO_LARGE`, `INTERRUPTED`. Full contract: [openapi.yaml](openapi.yaml).

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Sources are a complete list (`nextCursor: null`). Exports have `exp_<time><random>` ids (the platform's one id format). Lists page by `(createdAt, id)` with an opaque cursor, so the order does not depend on the width of the id's base-36 time part (it grows a character in 2059, `Ids.TIME36_EIGHT_CHARS_UNTIL`; guarded by a test); a cursor that does not decode is `400 INVALID_CURSOR`. Every source reads its upstream list with `cursor`/`nextCursor`.
- Export and schedule creation, cancel and retry honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`.

## Examples

Scenario walkthroughs for every feature (requests, responses, pitfalls): [examples/README.md](examples/README.md).

## Configuration

All configuration is environment variables; [.env.example](.env.example) documents each.

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `3014`, `0.0.0.0` | Listen address |
| `EXPORT_API_KEYS` | required | `id:secret[:role]`; the platform roles `read`, `write`, `readwrite` (default), `admin` (does everything `readwrite` does and may export personal-data sources). A key without the role gets `403 FORBIDDEN` before the body is validated |
| `ACTOR_KEYS` | empty | Key ids (the console) that act for people: every write must name the person in `X-Actor` and prove it in `X-Actor-Signature`, else `400 ACTOR_REQUIRED` or `403 ACTOR_SIGNATURE_INVALID`; records show that person instead of the key id. Both headers are ignored for every other key |
| `ACTOR_SIGNING_KEY` | empty | Secret (≥ 32 characters) shared with the console, which signs `X-Actor` with it. Set together with `ACTOR_KEYS`, both or neither; not an API key, and a different one per service |
| `MEDIA_URL`, `MEDIA_API_KEY` | required | Destination media service and its key |
| `SOURCE_<AUDIT\|AUTH\|SHORTLINK\|FLAGS\|MEDIA\|CONTENT\|PAYMENTS\|STATUS\|QUEUE\|SCHEDULER\|WEBHOOK_OUT>_URL` / `_API_KEY` | empty | Source services (both or neither each), read keys |
| `NOTIFY_URL`, `NOTIFY_API_KEY` | empty | Completion e-mails (both or neither) |
| `EXPORT_APP_NAME` | `atc-web` | Sender application in e-mails |
| `COMPLETION_WEBHOOK_URL`, `COMPLETION_WEBHOOK_SECRET` | empty | Signed `export.completed` / `export.failed` POST to one receiver (both or neither; https, secret ≥ 32 characters) |
| `COMPLETION_WEBHOOK_ALLOWED_HOSTS` | the URL's host | Hosts the receiver may be on (exact or parent domain) |
| `COMPLETION_WEBHOOK_ALLOW_PRIVATE` | `false` | Allow a receiver on a private or loopback address; link-local and cloud metadata addresses are refused in every case |
| `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY` | empty | Publish the same events through atc-webhook-out (both or neither; a `publish`-role key there) |
| `WORKER_CONCURRENCY`, `POLL_MS` | `2`, `1000` | Parallel exports, queue polling |
| `LEASE_MS`, `HEARTBEAT_MS`, `DRAIN_MS` | `15000`, `5000`, `10000` | Lease, heartbeat (≤ half the lease), shutdown hand-back window (≤ 25 s). After a crash, another process takes over running jobs and the schedule tick within `LEASE_MS` |
| `MAX_ATTEMPTS`, `REQUEST_RETRIES` | `3`, `3` | Runs per job; retries per source request |
| `UPSTREAM_TIMEOUT_MS`, `UPLOAD_TIMEOUT_MS` | `15000`, `600000` | Per source request; per upload. For the streamed `atc-audit` pages the first one bounds the silence (no bytes for that long), not the whole transfer |
| `EXPORT_MAX_ROWS`, `EXPORT_MAX_BYTES` | `1000000`, `268435456` | Caps per export (256 MiB); atc-media must accept uploads that large from this key (`KEY_MAX_UPLOAD_BYTES` there) |
| `SPOOL_DIR` | `./data/spool` | Local spool files and resume checkpoints; needs free space for the largest export in flight (times `WORKER_CONCURRENCY`) |
| `EXPORT_RETENTION_DAYS` | `7` | Finished jobs and files are deleted after this |
| `DOWNLOAD_TTL_SEC` | `300` | Signed URL lifetime |
| `SCHEDULES_ENABLED` | `true` | Fire schedules from this process's worker loop (`false` keeps the schedules and their API, fires nothing) |
| `SCHEDULES_MAX` | `100` | Most schedules kept (`429 QUOTA_EXCEEDED` beyond) |
| `DB_PATH`, `DB_BACKUP_DIR` | `./data/export.db` | SQLite file; pre-migration snapshot directory |
| `BODY_LIMIT`, `RATE_LIMIT_MAX` | `65536`, `600` | Request body, requests per key per minute |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, comma separated, no host names. The client is the first unlisted address in `X-Forwarded-For`, from the right; any other peer's forwarding headers are ignored. Behind atc-gateway the address it connects from (`127.0.0.1,::1` on one host), never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start |
| `TLS_CERT_PATH`, `TLS_KEY_PATH`, `LOG_LEVEL` | | As in every service |
| `AUDIT_URL`, `AUDIT_API_KEY` | empty | Forward audit events (both or neither) |
| `AUDIT_DRAIN_MS` | `5000` | Shutdown budget for delivering the audit backlog (`30s` and the other duration forms are accepted). The force-exit budget is `DRAIN_MS` + 5 000 + `AUDIT_DRAIN_MS` + 5 000 (25 000 ms by default); PM2 `kill_timeout` (30 000) must exceed it, see [docs/READINESS.md](docs/READINESS.md) |

Invalid configuration stops the process at start with a readable message.

## Security notes

- Export files are private media files; the only way in is a signed URL valid `DOWNLOAD_TTL_SEC`. Every URL request is an audit event.
- A `read` key can fetch download URLs and therefore read every exported row, except those of personal-data sources (`admin` only). Give it only to callers allowed to see the source data.
- CSV cells: control characters (except tab, CR, LF) are removed, then string cells starting with `=`, `+`, `-`, `@`, `|` (also after leading whitespace) or a tab/CR get a `'` prefix so spreadsheets do not evaluate them. Numbers and booleans are written unchanged.
- Filters are validated per source and sent as query parameters; content's namespace is pattern-checked and URL-encoded.
- The service's source keys should be read-only keys on those services. Completion e-mails never contain the download URL.

## Code layout

```
src/
  index.js, application.js   entry point, composition root and lifecycle
  config.js, db.js, types.js  configuration, schema, typedefs
  worker.js                  claim, lease + heartbeat, encode, stream upload, retries, recovery, retention
  schedule-runner.js         schedule tick: lease, due schedules to jobs, skip/miss rules
  domain/
    export-service.js        create, cancel, retry, delete, download, stats
    schedule-service.js      schedule create, update, delete
    cron.js                  5-field cron parser, next run in a time zone
    time-zone.js             IANA zones through Intl: offsets, wall time to instant (DST gaps and repeats)
    encoder.js               CSV (RFC 4180, injection guard), NDJSON and XLSX rows
    errors.js                ExportError codes, statuses, transient flag
  output/                    ZipWriter (streamed deflate ZIP), XlsxPackage (OOXML parts), ZlibStream (gzip/deflate over a stream)
  sources/                   Source base (filters, cursor paging), one adapter per service, registry
  net/                       ServiceHttp (retries, streamed answers with an idle timeout), MediaClient (streamed upload, URLs, delete), Notifier, CompletionEvents (signed webhook, webhook-out publish)
  store/                     JobStore (jobs, fenced state transitions), ScheduleStore (schedules, named leases)
  http/                      ExportApi routes, ApiKeyAuth, Schemas, Views
test/                        node:test suites with a fake upstream for every service
examples/, docs/READINESS.md
```

## Out of scope by design

- XLSX beyond one plain sheet (formulas, several sheets, shared strings, column widths, ZIP64 files over 4 GiB), compression other than gzip, encryption at rest beyond what media provides.
- Relative filter windows ("yesterday") and seconds in cron expressions.
- Exporting a service that has no paged list API, or file contents from media.
- Resuming an upload mid-file (the spool is uploaded again whole).
- An API/worker process split; the worker always runs in the service process.

## Completion events

When a job finishes as `succeeded` or `failed` (also a job failed by an expired lease), the service announces it as `export.completed` or `export.failed` with `{ id, status, source, format, rows, bytes, file, error: { code } | null, finishedAt }`; no exported data, filters or e-mail addresses. Cancelled jobs are not announced. Targets, each optional and independent:

- `COMPLETION_WEBHOOK_URL`: `POST` of `{ id, type, createdAt, data }` with `X-Export-Event`, `X-Export-Delivery` (the event id `atc-export:<job>:<status>:<finished at, ms>`) and `X-Export-Signature: t=<unix>,v2=<hex>`, the platform's v2 HMAC-SHA256 over `t.POST\npath?query\nbody` (core `Signer`, verify with a scope). https only, host allowlisted, resolved through `NetGuard` (public addresses unless `COMPLETION_WEBHOOK_ALLOW_PRIVATE=true`) and pinned for the connection; redirects are not followed.
- `WEBHOOK_OUT_URL`: `POST /v1/events { type, data }` on atc-webhook-out with the event id as `Idempotency-Key`, so its subscribers get it with their own signatures, filters and retries.

Each webhook attempt is bounded by `UPSTREAM_TIMEOUT_MS` from the address lookup on (a DNS resolver that never answers ends the attempt as a timeout, nothing is sent). Delivery is retried `REQUEST_RETRIES` times on network errors, timeouts, 408/425/429/5xx; the outcome is the job's `completionEvent` (`sent`, `failed`, `null` when nothing is configured) and `export_worker_events_total{event="event_sent|event_failed"}`. A failed delivery never changes the job. The completion e-mail (`notifyEmail`) is independent of these events. Details: [examples/completion-events.md](examples/completion-events.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request and every download URL request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor (or, for a key in `ACTOR_KEYS`, the proven person as actor and the key in `meta.via`) and `{ type: "export", id }` as target: `atc-export.export.create` (meta: source, format, filters, whether an e-mail was requested), `atc-export.export.cancel`, `atc-export.export.retry`, `atc-export.export.download`, `atc-export.export.delete`, and for schedules (target `{ type: "schedule", id }`) `atc-export.schedule.create`, `atc-export.schedule.update` (meta: source, format, cron, enabled, filters, whether an e-mail was requested), `atc-export.schedule.delete`, plus one `atc-export.schedule.run` per firing (actor `{ type: "service", id: "atc-export" }`, `success` with the job id, `failure` when skipped or not created). Exported data and e-mail addresses never appear in events. Details: [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** The shipped PM2 file runs one process (`instances: 1`) with the API and the worker. Several processes may share one SQLite file on the same host (same `DB_PATH` and `SPOOL_DIR`, each its own `PORT`): the schedule tick runs in one process at a time (a lease in the database); claims are `BEGIN IMMEDIATE` transactions, every run is keyed by its owner token (in-flight map and spool file name), so a job is never run twice at once and a run that lost its lease never writes into the new run's file; start-up recovery takes only expired leases; Not supported: processes on different hosts (SQLite on a network filesystem) or separate spool directories (a resume then starts over). See [docs/READINESS.md](docs/READINESS.md).

## Observability

Request logs with request id and trace context; worker logs under `component: worker`. `/metrics` (jobs by status, last 24 h outcomes and bytes, stored bytes, per source, worker events, schedules and their firings), `/v1/stats` for dashboards, `/ready` with the worker state. See [docs/READINESS.md](docs/READINESS.md).

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, 0 = none). A rising `dropped`, or a `pending` that does not drain, means audit events are being lost or delayed; alert on it.

## Backup / restore

The SQLite file at `DB_PATH` holds the job list; export files live in atc-media and expire with their jobs. `sqlite3 data/export.db "VACUUM INTO 'backup.db'"` takes an online copy. Restore by stopping the service, replacing the file and starting again; running jobs in the copy are recovered as interrupted. Migrations are not reversible.

## License

MIT, see [LICENSE](LICENSE).
