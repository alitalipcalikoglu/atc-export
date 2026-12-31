# Downloading the file

```bash
ecurl $EXPORT/v1/exports/exp_mv7nhnir3b3cab534a3d9f1e/download
```

```json
{ "url": "https://media.example.com/files/f_8c1.../original?exp=1791968700&sig=...", "expiresAt": "2026-10-14T09:05:00.000Z" }
```

The file is a **private** atc-media file; the URL is signed by media and valid for `DOWNLOAD_TTL_SEC` (300 s by default). Fetch a new URL whenever you need one; every download URL request is an audit event (`atc-export.export.download`). Media serves export files as attachments, never inline.

## Deleting

```bash
ecurl -X DELETE $EXPORT/v1/exports/exp_mv7nhnir3b3cab534a3d9f1e     # 204
```

The job goes first (a running one must be cancelled before; `409 INVALID_STATE` otherwise), then the media file. When media cannot be reached the answer is `204` all the same: the file stays noted and the hourly maintenance removes it as soon as media answers. `export_file_deletions_pending` on `/metrics` counts the files still waiting. The file in atc-media is named `<source>-export-<date>-<job id>.<format>`, unique per job.

## Pitfalls

- `403 FORBIDDEN`: the export holds personal data (sources marked `personal`), or its source is no longer configured; use an `admin` key.
- `409 NO_FILE`: the job did not succeed, or it was an NDJSON export with no rows.
- The URL works for anyone who has it until it expires. Do not paste it into tickets; share the job id instead.
