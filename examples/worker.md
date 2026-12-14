# Worker, failures and recovery

The worker runs in the service process. Every `POLL_MS` it claims due jobs up to `WORKER_CONCURRENCY` (2). A claim gives the job a random owner token and a lease (`LEASE_MS`, 15 s); a heartbeat every `HEARTBEAT_MS` (5 s) renews it, saves progress and checks for a cancel request. Every write that finishes a job is fenced on that token, so a worker that lost its lease can no longer change the job.

## Errors

| Kind | Examples | What happens |
|---|---|---|
| Transient per request | network error, timeout, 408, 429, 5xx | Retried `REQUEST_RETRIES` (3) times with backoff (250 ms, 500 ms, 1 s ...) |
| Transient per run | still failing after those retries; media 5xx during upload | Job back to `queued` with `nextRunAt` (30 s, 60 s, 120 s ... up to 10 min) until `MAX_ATTEMPTS` (3) |
| Permanent | 4xx from the source or media, `TOO_MANY_ROWS`, `TOO_LARGE`, bad filter at run time | `failed` at once |

## Resume

Rows go to a local spool file (`SPOOL_DIR/<job id>.<owner token>.csv`, one per run) one source page at a time. After each page the file is synced and the job records a checkpoint: the cursor of the next page, the rows and the bytes so far. When a run is interrupted (a transient failure, a restart, a lost lease) the next run copies the checkpointed run's file under its own name, cuts it back to the checkpoint and asks the source only for the pages after it:

```
{"level":30,"job":"exp_…","rows":60000,"bytes":7340032,"msg":"export resumed from its checkpoint"}
```

`/metrics` counts these in `export_worker_events_total{event="resumed"}`. If the spool file is gone or shorter than the checkpoint (another disk, wiped data), the run starts over. `atc-audit` exports are one streamed response without pages, so they always start over. The upload itself is not resumable: a failed upload sends the whole spool file again on the next run.

Media receives only finished files; nothing partial is uploaded. The spool file is deleted when the job succeeds, fails or is cancelled, and the hourly retention pass removes spool files of jobs that no longer exist.

## Crash and restart

A `running` job whose lease expired (the process crashed or hung) is queued again, or failed when its attempts are used up (`error.code: "INTERRUPTED"`). This happens at start and on every pass. A job whose lease is still live is never taken at start: another process may be running it. After a crash the job therefore waits up to `LEASE_MS` (60 s) before it runs again.

## Two processes on one database

```bash
# same host, same DB_PATH and SPOOL_DIR, different ports
PORT=3014 node --env-file=.env src/index.js &
PORT=3015 node --env-file=.env src/index.js &
```

Both serve the API and both run a worker. A job is claimed in a `BEGIN IMMEDIATE` transaction, so only one process gets it. Each run is keyed by its owner token: the process's in-flight map and the spool file name carry it, so if a stalled process loses a lease and the other process takes the job over, the two runs write different files; the new run copies the last checkpointed file, the stale one stops at its next heartbeat and removes its own file. Pitfalls: the processes must share `SPOOL_DIR` (otherwise a resume starts over) and the database must be on a local disk, never a network filesystem.

## Shutdown

`SIGTERM`: HTTP drains first (in-flight requests, at most 5 s); then the worker stops claiming and firing schedules (the schedule lease is handed back), aborts running exports and hands them back to the queue without counting the attempt, waiting at most `DRAIN_MS` (10 s); then the audit backlog is delivered (`AUDIT_DRAIN_MS`) and the database closes. PM2's `kill_timeout` (30 s) is above the internal 25 s force exit.
