# Audit events

Set both variables to forward events to the audit service (repository `atc-audit`); leave both empty to keep the service silent:

```
AUDIT_URL=http://10.0.0.5:3005
AUDIT_API_KEY=<the export key from AUDIT_API_KEYS, role write>
```

Events are buffered in memory (up to 5 000), flushed every 2 seconds in batches, retried with backoff and idempotent ids. A request is never slowed down or failed by auditing.

## Actions

One event per completed request, `outcome: "success"` for 2xx, `"denied"` when the key's role refused it (403). Validation errors are not events. Target: `{ "type": "export", "id": "<id>" }`.

| Action | Request | `meta` |
|---|---|---|
| `atc-export.export.create` | `POST /v1/exports` | `source`, `format`, `filters`, `notify` (whether an e-mail was asked for; never the address) |
| `atc-export.export.cancel` | `POST /v1/exports/:id/cancel` | `status` after the request |
| `atc-export.export.retry` | `POST /v1/exports/:id/retry` | |
| `atc-export.export.download` | `GET /v1/exports/:id/download` | |
| `atc-export.export.delete` | `DELETE /v1/exports/:id` | |
| `atc-export.schedule.create` | `POST /v1/schedules` | `source`, `format`, `cron`, `timezone`, `catchUp`, `enabled`, `filters`, `notify` |
| `atc-export.schedule.update` | `PATCH /v1/schedules/:id` | the same, after the change |
| `atc-export.schedule.delete` | `DELETE /v1/schedules/:id` | |

Schedule events have the target `{ "type": "schedule", "id": "<sch_…>" }`. Each firing of a schedule is one more event, recorded by the service itself:

| Action | When | Actor | `outcome` and `meta` |
|---|---|---|---|
| `atc-export.schedule.run` | a schedule fired | `{ "type": "service", "id": "atc-export" }` | `success` with `job`, `source`, `format` (plus `catchUp: "all"` and `dueAt` for each missed run queued at takeover); `failure` with `skipped: true, previous` (the last job was still active), `skipped: true, reason: "MISSED", catchUp: "none", since` (missed runs skipped), or `reason` (the error code, e.g. `UNKNOWN_SOURCE`) |

Exported data never appears in events. Query the audit service by `source=atc-export` or `actionPrefix=atc-export.`.


## Who is the actor

The actor is the calling API key (`{ "type": "apikey", "id": "<key id>" }`). When the key is listed in `ACTOR_KEYS` (the console) and `X-Actor` is proven by its signature, the event names that person instead, and the key moves to `meta.via`:

```json
{ "action": "atc-export.export.create", "actor": { "type": "admin", "id": "ayse.k" }, "meta": { "via": "atc-console" } }
```

`X-Actor` from any other key is ignored; its events keep the key as actor. A write refused for a signature that does not verify (`403`) is recorded as `denied` under the key.
