# Scheduled exports

A schedule is a cron expression plus the same export body as `POST /v1/exports`. The worker fires it and every firing creates an ordinary job (with `scheduleId`), which then runs, retries, resumes, notifies and expires like any other export.

## Nightly XLSX of users

```bash
ecurl -X POST $EXPORT/v1/schedules -d '{
  "name": "users nightly",
  "cron": "0 2 * * *",
  "source": "atc-auth",
  "format": "xlsx",
  "columns": [{ "key": "email", "header": "E-mail" }, { "key": "status" }, { "key": "createdAt", "header": "Signed up" }],
  "notifyEmail": "ops@example.com"
}'
```

```json
{ "schedule": { "id": "sch_mx3k2a9b1f0e9d8c7b6a5f4e3d", "name": "users nightly", "cron": "0 2 * * *", "timezone": "UTC", "enabled": true,
  "source": "atc-auth", "format": "xlsx", "filters": {}, "csv": null, "columns": [ … ], "compress": null, "notifyEmail": "ops@example.com",
  "nextRunAt": "2026-12-14T02:00:00.000Z", "lastRunAt": null, "lastJobId": null, "lastError": null, "runs": 0, … } }
```

`201`, with `Location: /v1/schedules/<id>`. The body is checked like an export when it is saved: unknown source `400 UNKNOWN_SOURCE`, bad filter `INVALID_FILTER`, unknown column `INVALID_COLUMNS`, bad cron `400 INVALID_CRON`, personal-data sources need an `admin` key (`403 FORBIDDEN`). More than `SCHEDULES_MAX` (100) schedules is `429 QUOTA_EXCEEDED`.

## Cron

Five fields, evaluated in **UTC**: `minute hour day-of-month month day-of-week`. `*`, `5`, `1-5`, `*/15`, `8-18/2`, `1,15`, names (`jan`, `mon`), weekday `7` = Sunday, and `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. With both day fields restricted, a day matches either (`0 9 1 * mon` = the 1st and every Monday).

| Cron | Fires (UTC) |
|---|---|
| `0 2 * * *` | every day at 02:00 |
| `0 6 * * 1` | Mondays at 06:00 |
| `*/30 8-18 * * mon-fri` | every half hour in office hours |
| `0 0 1 * *` | the 1st of every month |

Istanbul (UTC+3) 05:00 is `0 2 * * *`.

## What happens at a firing

```bash
ecurl "$EXPORT/v1/schedules/sch_…"
# "runs": 1, "lastRunAt": "2026-12-14T02:00:03.120Z", "lastJobId": "exp_…", "nextRunAt": "2026-12-15T02:00:00.000Z", "lastError": null
ecurl "$EXPORT/v1/exports?scheduleId=sch_…"       # the jobs this schedule created, newest first
```

- **Previous job still running**: the firing is skipped, `lastError` says so, the schedule moves on. A slow export never queues up behind itself.
- **Service was down**: missed firings run once when it is back, then the schedule continues from now.
- **Job cannot be created** (the source was removed from the configuration, a filter is no longer valid): `lastError` holds the reason, the schedule is kept and tries again at the next run.
- Every firing is an audit event `atc-export.schedule.run` (see [audit-events.md](audit-events.md)).

## Changing, pausing, deleting

```bash
ecurl -X PATCH $EXPORT/v1/schedules/sch_… -d '{ "enabled": false }'                 # paused: nextRunAt null
ecurl -X PATCH $EXPORT/v1/schedules/sch_… -d '{ "enabled": true }'                  # counts from now
ecurl -X PATCH $EXPORT/v1/schedules/sch_… -d '{ "cron": "0 3 * * *", "notifyEmail": null }'
ecurl -X DELETE $EXPORT/v1/schedules/sch_…                                          # 204; its jobs stay
```

A patch may change any field; the resulting export is checked again with your key's role (a `readwrite` key cannot edit an `admin`'s personal-data schedule). Changing the format drops the stored CSV options unless the patch sends new ones.

## Several processes

The tick runs in the worker loop every 5 seconds, in one process at a time: it holds a lease in the database, renews it every tick and hands it back at shutdown; if the process dies, another process sharing the database takes over when the lease lapses (`LEASE_MS`, 60 s). Creating the job and advancing the schedule is one transaction, so a firing is never doubled or lost. `SCHEDULES_ENABLED=false` keeps the schedules and their API but fires nothing in that process.

## Alternative: atc-scheduler

Time zones other than UTC, or a body computed per run (a "yesterday" window), are not part of a schedule. For those, let atc-scheduler call `POST /v1/exports` (give it an export key with the `write` role and name it in the scheduler's `TARGET_KEYS` as `atc-export`):

```bash
curl -X POST "$SCHEDULER/v1/jobs" -H "Authorization: Bearer $SCHED_KEY" -H 'content-type: application/json' -d '{
  "name": "export.failed-logins.nightly",
  "schedule": { "cron": "0 2 * * *", "timezone": "Europe/Istanbul" },
  "target": { "url": "http://export.internal:3014/v1/exports", "method": "POST",
              "body": { "source": "atc-audit", "format": "csv", "filters": { "actionPrefix": "atc-auth.login", "outcome": "failure" } } },
  "targetKey": "atc-export",
  "retry": { "max": 3, "backoffSec": 60 }
}'
```

## Pitfalls

- Files are kept `EXPORT_RETENTION_DAYS` (7) and then deleted with their job; copy them elsewhere if you need them longer. A completion event ([completion-events.md](completion-events.md)) tells a receiver when to fetch.
- Large recurring exports need `SPOOL_DIR` space and an atc-media upload limit of at least `EXPORT_MAX_BYTES` for the export key.
- Filters are fixed in the schedule: an export of "the last day" needs a filter the source already narrows, or the atc-scheduler route above.
