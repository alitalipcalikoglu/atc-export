# Completion events

Instead of polling `GET /v1/exports/:id`, let the service tell you when an export is done. Two targets, each optional; configure one or both.

## A signed webhook

```bash
COMPLETION_WEBHOOK_URL=https://ops.example.com/hooks/exports?tenant=acme
COMPLETION_WEBHOOK_SECRET=<openssl rand -hex 32>
# COMPLETION_WEBHOOK_ALLOWED_HOSTS=example.com      # default: the URL's own host
# COMPLETION_WEBHOOK_ALLOW_PRIVATE=true             # only for a receiver on an internal address
```

When an export finishes, the receiver gets:

```http
POST /hooks/exports?tenant=acme HTTP/1.1
Content-Type: application/json
User-Agent: atc-export
X-Export-Event: export.completed
X-Export-Delivery: atc-export:exp_mx3k2a9b1f0e9d8c7b6a5f4e3d:succeeded:1797156000000
X-Export-Signature: t=1797840000,v2=5c1f…

{"id":"atc-export:exp_mx3k…:succeeded:1797156000000","type":"export.completed","createdAt":"2026-12-13T10:00:00.000Z",
 "data":{"id":"exp_mx3k…","status":"succeeded","source":"atc-auth","format":"csv","rows":1520,"bytes":183044,
         "file":"auth-export-2026-12-13-exp_mx3k….csv","error":null,"finishedAt":"2026-12-13T10:00:00.000Z"}}
```

A failed export sends `export.failed` with `"status": "failed"` and `"error": { "code": "UPSTREAM_ERROR" }` (or `MEDIA_ERROR`, `TOO_MANY_ROWS`, `TOO_LARGE`, `INTERRUPTED`). Cancelled exports send nothing.

### Verifying the signature

`v2` is HMAC-SHA256 with the secret over `<t>.<METHOD>\n<path?query>\n<raw body>`: the path as the receiver sees it, with the query string, without scheme and host.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, header, method, pathWithQuery, rawBody, toleranceSec = 300) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${method}\n${pathWithQuery}\n${rawBody}`).digest();
  const given = Buffer.from(parts.v2 ?? '', 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Services built on atc-service-core can call `Signer.verify([secret], rawBody, header, { scope: { method: 'POST', path } })`.

## Through atc-webhook-out

```bash
WEBHOOK_OUT_URL=https://webhooks.internal:3009
WEBHOOK_OUT_API_KEY=<a key with the publish role in WEBHOOK_OUT's API keys>
```

Each event is published as `POST /v1/events { "type": "export.completed", "data": { … } }` with the event id as `Idempotency-Key`; subscribers of `export.*` receive it with webhook-out's own signature, filters, retries and delivery history.

## What to expect

- `GET /v1/exports/:id` shows `"completionEvent": "sent"` (every configured target answered 2xx), `"failed"` (a target still failed after `REQUEST_RETRIES`) or `null` (nothing configured, or not finished yet).
- `/metrics`: `export_worker_events_total{event="event_sent"}` and `{event="event_failed"}`.
- The completion e-mail (`notifyEmail`) is separate and still goes out.

## Pitfalls

- Delivery is best effort: a receiver that is down for longer than the retries misses the event. Reconcile with `GET /v1/exports?status=succeeded` if you must not miss one.
- Each attempt to the webhook has `UPSTREAM_TIMEOUT_MS` for the address lookup, the connect and the answer together; a DNS resolver that does not answer in time fails the attempt as a timeout (retried like any timeout) and the body is never sent.
- `X-Export-Delivery` is stable for one finish of a job: a receiver should treat a repeat as a duplicate. A job that is retried by hand and ends again sends a new id.
- Redirects are not followed, and a receiver host outside `COMPLETION_WEBHOOK_ALLOWED_HOSTS` or on a private address (without `COMPLETION_WEBHOOK_ALLOW_PRIVATE=true`) is refused before any connection; the job then shows `completionEvent: "failed"`.
- The event carries no download URL; call `GET /v1/exports/:id/download` with a read key.
