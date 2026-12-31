# API keys and roles

`EXPORT_API_KEYS=id:secret[:role]`, comma separated; secrets at least 32 characters (`openssl rand -hex 32`). The id is recorded as `createdBy` and as the audit actor.

| Role | Can |
|---|---|
| `read` | sources, list, get, download URL, stats, metrics |
| `write` | create, cancel, retry, delete |
| `readwrite` (default) | both |
| `admin` | both, plus creating, retrying and downloading exports of sources marked `personal` (notify recipients, the suppression list, media file names): data about people outside the platform, under data-protection rules |

```
EXPORT_API_KEYS=atc-console:<64 hex>,reporting:<64 hex>:read,nightly-job:<64 hex>:write
```

A `read` key can fetch download URLs, so it can read every exported row except those of `personal` sources, which only an `admin` key can download: treat it like access to the source data itself. The service's own keys for the sources (`SOURCE_*_API_KEY`) should be `read` keys there.

## Acting person (`X-Actor`)

A key listed in `ACTOR_KEYS` acts for people. Every request of it other than a read must say for whom, and prove it with the secret it shares with this service:

```
ACTOR_KEYS=atc-console
ACTOR_SIGNING_KEY=<64 hex>
```

```bash
T=$(($(date +%s) * 1000))
SIG=$(printf 'atc-actor\natc-export\nayse.k\natc-console\n%s\nadmin' "$T" | openssl dgst -sha256 -hmac "$ACTOR_SIGNING_KEY" -r | cut -d' ' -f1)
curl -s -X POST -H "Authorization: Bearer $CONSOLE_KEY" -H "X-Actor: ayse.k" -H "X-Actor-Signature: t=$T,r=admin,v1=$SIG" ...
```

The signed lines are `atc-actor`, the service id, the person, the key id, the time in milliseconds and the person's role (an empty line without `r=`). A signature is good for five minutes, for this service only.

| Status | Code | Meaning |
|---|---|---|
| 400 | `ACTOR_REQUIRED` | `X-Actor` or `X-Actor-Signature` is missing or malformed. The write is not recorded under the key instead. |
| 403 | `ACTOR_SIGNATURE_INVALID` | Another person, key, service or secret was signed, or it is older than five minutes. |

Records created by that call carry `ayse.k` (in `createdBy`, `updatedBy`) instead of `atc-console`, and so do audit events, with the key in `meta.via`. The name must match `[A-Za-z0-9][A-Za-z0-9._@-]{0,63}`. For any key not in the list both headers are ignored. The console sends the signed-in admin's username.
