import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE jobs (
      id               TEXT PRIMARY KEY,
      source           TEXT NOT NULL,
      format           TEXT NOT NULL CHECK (format IN ('csv', 'ndjson')),
      filters          TEXT NOT NULL DEFAULT '{}',
      notify_email     TEXT,
      status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      attempts         INTEGER NOT NULL DEFAULT 0,
      max_attempts     INTEGER NOT NULL,
      next_run_at      INTEGER,
      -- Lease: owner_token fences every write a worker makes while it holds the job.
      owner_token      TEXT,
      lease_until      INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      rows             INTEGER NOT NULL DEFAULT 0,
      bytes            INTEGER NOT NULL DEFAULT 0,
      file_id          TEXT,
      file_name        TEXT,
      error_code       TEXT,
      error            TEXT,
      notify_status    TEXT,
      created_by       TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      started_at       INTEGER,
      finished_at      INTEGER,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX jobs_due ON jobs (status, next_run_at);
    CREATE INDEX jobs_finished ON jobs (finished_at) WHERE finished_at IS NOT NULL;
    `,
    `
    -- Resume: after each source page the spooled bytes and the next cursor are recorded; a rerun
    -- truncates the spool file to checkpoint_bytes and continues from checkpoint_cursor.
    ALTER TABLE jobs ADD COLUMN checkpoint_cursor TEXT;
    ALTER TABLE jobs ADD COLUMN checkpoint_rows INTEGER;
    ALTER TABLE jobs ADD COLUMN checkpoint_bytes INTEGER;
    `,
    `
    -- Output options chosen at creation: { csv: { delimiter, bom } } for a CSV export, {} otherwise.
    ALTER TABLE jobs ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
    `,
    `
    -- List keyset: newest first by creation time, id as the tie-breaker (fixed-width independent).
    CREATE INDEX jobs_created ON jobs (created_at DESC, id DESC);
    `,
    `
    -- XLSX output: SQLite cannot widen a CHECK in place, so the table is rebuilt with every column,
    -- the rows copied over and the indexes recreated (one transaction, like every migration).
    CREATE TABLE jobs_v5 (
      id               TEXT PRIMARY KEY,
      source           TEXT NOT NULL,
      format           TEXT NOT NULL CHECK (format IN ('csv', 'ndjson', 'xlsx')),
      filters          TEXT NOT NULL DEFAULT '{}',
      notify_email     TEXT,
      status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      attempts         INTEGER NOT NULL DEFAULT 0,
      max_attempts     INTEGER NOT NULL,
      next_run_at      INTEGER,
      owner_token      TEXT,
      lease_until      INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      rows             INTEGER NOT NULL DEFAULT 0,
      bytes            INTEGER NOT NULL DEFAULT 0,
      file_id          TEXT,
      file_name        TEXT,
      error_code       TEXT,
      error            TEXT,
      notify_status    TEXT,
      created_by       TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      started_at       INTEGER,
      finished_at      INTEGER,
      updated_at       INTEGER NOT NULL,
      checkpoint_cursor TEXT,
      checkpoint_rows  INTEGER,
      checkpoint_bytes INTEGER,
      options          TEXT NOT NULL DEFAULT '{}'
    );
    INSERT INTO jobs_v5 (id, source, format, filters, notify_email, status, attempts, max_attempts, next_run_at, owner_token, lease_until, cancel_requested, rows, bytes, file_id, file_name, error_code, error, notify_status, created_by, created_at, started_at, finished_at, updated_at, checkpoint_cursor, checkpoint_rows, checkpoint_bytes, options)
      SELECT id, source, format, filters, notify_email, status, attempts, max_attempts, next_run_at, owner_token, lease_until, cancel_requested, rows, bytes, file_id, file_name, error_code, error, notify_status, created_by, created_at, started_at, finished_at, updated_at, checkpoint_cursor, checkpoint_rows, checkpoint_bytes, options FROM jobs;
    DROP TABLE jobs;
    ALTER TABLE jobs_v5 RENAME TO jobs;
    CREATE INDEX jobs_due ON jobs (status, next_run_at);
    CREATE INDEX jobs_finished ON jobs (finished_at) WHERE finished_at IS NOT NULL;
    CREATE INDEX jobs_created ON jobs (created_at DESC, id DESC);
    `,
    `
    -- Multi-process workers: every run spools into its own file (job id + owner token); the checkpoint
    -- names the file it refers to, so the next run copies exactly that one.
    ALTER TABLE jobs ADD COLUMN checkpoint_spool TEXT;
    `,
    `
    -- Completion event (export.completed / export.failed) delivery outcome: 'sent' | 'failed' | NULL.
    ALTER TABLE jobs ADD COLUMN event_status TEXT;
    `,
    `
    -- Scheduled exports: a cron (5 fields, UTC) and the export it creates as an ordinary job.
    CREATE TABLE schedules (
      id           TEXT PRIMARY KEY,
      name         TEXT,
      cron         TEXT NOT NULL,
      source       TEXT NOT NULL,
      format       TEXT NOT NULL CHECK (format IN ('csv', 'ndjson', 'xlsx')),
      filters      TEXT NOT NULL DEFAULT '{}',
      options      TEXT NOT NULL DEFAULT '{}',
      notify_email TEXT,
      enabled      INTEGER NOT NULL DEFAULT 1,
      next_run_at  INTEGER,
      last_run_at  INTEGER,
      last_job_id  TEXT,
      last_error   TEXT,
      runs         INTEGER NOT NULL DEFAULT 0,
      created_by   TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX schedules_due ON schedules (next_run_at) WHERE enabled = 1;
    CREATE INDEX schedules_created ON schedules (created_at DESC, id DESC);
    -- Named leases between processes sharing this file (the schedule tick).
    CREATE TABLE leases (
      name  TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      until INTEGER NOT NULL
    );
    ALTER TABLE jobs ADD COLUMN schedule_id TEXT;
    CREATE INDEX jobs_schedule ON jobs (schedule_id, created_at DESC) WHERE schedule_id IS NOT NULL;
    `,
    `
    -- Schedules evaluate their cron in an IANA time zone, and say what happens to runs missed while
    -- no process held the schedule lease: 'none' skips them, 'one' runs once, 'all' queues each.
    -- Rows from before keep their UTC evaluation and skip missed runs.
    ALTER TABLE schedules ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC';
    ALTER TABLE schedules ADD COLUMN catch_up TEXT NOT NULL DEFAULT 'none' CHECK (catch_up IN ('none', 'one', 'all'));
    `,
    `
    -- Media files of exports that are gone, until media has confirmed their removal.
    CREATE TABLE file_deletions (
      file_id    TEXT PRIMARY KEY,
      job_id     TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    `,
  ];
}
