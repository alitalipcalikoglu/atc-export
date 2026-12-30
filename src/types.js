/**
 * Shared JSDoc typedefs for the export service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */
/** @typedef {{ id: string, secret: string, role: KeyRole }} ApiKey */
/** @typedef {{ url: string, apiKey: string }} Upstream */
/** @typedef {'csv'|'ndjson'|'xlsx'} Format */
/** @typedef {{ key: string, header: string }} Column One output column: the source's field and the header text written for it. */
/**
 * Output options chosen at creation, stored as the job's `options` JSON.
 * @typedef {object} JobOptions
 * @property {CsvOptions} [csv]         CSV only, defaults filled in.
 * @property {Column[]} [columns]       A column selection; absent = every column of the source.
 * @property {'gzip'} [compress]        CSV and NDJSON only: the stored file is gzip (`.csv.gz`, `.ndjson.gz`).
 */
/** @typedef {{ delimiter?: ','|';'|'\t', bom?: boolean }} CsvOptions CSV output options: field separator (default `,`) and a UTF-8 byte order mark (default off). */
/** @typedef {'queued'|'running'|'succeeded'|'failed'|'cancelled'} JobStatus */

/**
 * @typedef {object} WorkerOptions
 * @property {number} concurrency
 * @property {number} pollMs
 * @property {number} leaseMs
 * @property {number} heartbeatMs
 * @property {number} drainMs
 * @property {number} maxAttempts         Job runs before a transient failure becomes final.
 * @property {number} requestRetries      Retries per upstream request on transient errors.
 * @property {number} upstreamTimeoutMs   Per source request.
 * @property {number} uploadTimeoutMs     Whole upload of one export.
 * @property {string} spoolDir            Local files the export is written to page by page before the upload; a rerun resumes from the last page.
 */

/**
 * @typedef {object} Limits
 * @property {number} maxRows
 * @property {number} maxBytes
 * @property {number} retentionDays
 * @property {number} downloadTtlSec
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {Upstream|null} audit   Audit service to forward events to; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {{ keys: string[], signingKey: string|null }} actors  Keys that act for people (`ACTOR_KEYS`) and the secret their `X-Actor` is signed with (`ACTOR_SIGNING_KEY`).
 * @property {number} rateLimitMax
 * @property {Upstream} media        Where export files are stored.
 * @property {Upstream|null} notify  Optional completion e-mails.
 * @property {import('./net/completion-events.js').CompletionWebhook|null} completionWebhook  Optional signed completion event receiver.
 * @property {Upstream|null} webhookOut  Optional atc-webhook-out to publish completion events through.
 * @property {string} appName        Shown in completion e-mails.
 * @property {Record<string, Upstream>} sources  Configured source services by id.
 * @property {WorkerOptions} worker
 * @property {Limits} limits
 * @property {{ enabled: boolean, max: number }} schedules  The schedule tick (`SCHEDULES_ENABLED`) and the most schedules kept (`SCHEDULES_MAX`).
 */

/**
 * @typedef {object} JobRow
 * @property {string} id
 * @property {string} source
 * @property {Format} format
 * @property {string} filters        JSON object.
 * @property {string} options        JSON object: {@link JobOptions}.
 * @property {string|null} notify_email
 * @property {JobStatus} status
 * @property {number} attempts
 * @property {number} max_attempts
 * @property {number|null} next_run_at
 * @property {string|null} owner_token
 * @property {number|null} lease_until
 * @property {number} cancel_requested
 * @property {number} rows
 * @property {number} bytes
 * @property {string|null} file_id
 * @property {string|null} file_name
 * @property {string|null} error_code
 * @property {string|null} error
 * @property {string|null} notify_status  'sent' | 'failed' | null
 * @property {string|null} event_status   Completion event: 'sent' | 'failed' | null (none configured or not finished)
 * @property {string} created_by
 * @property {number} created_at
 * @property {number|null} started_at
 * @property {number|null} finished_at
 * @property {number} updated_at
 * @property {string|null} checkpoint_cursor  Cursor of the next source page; null with checkpoint_bytes set = every page is spooled.
 * @property {number|null} checkpoint_rows
 * @property {number|null} checkpoint_bytes    Size of the spool file at the checkpoint; null = no checkpoint.
 * @property {string|null} schedule_id         Schedule that created the job; null for a job created through the API.
 * @property {string|null} checkpoint_spool    Spool file name (`<id>.<owner token>.<format>`) of the run that wrote the checkpoint.
 */

/**
 * @typedef {object} ScheduleRow
 * @property {string} id
 * @property {string|null} name
 * @property {string} cron              5-field expression, evaluated in `timezone`.
 * @property {string} timezone          Canonical IANA zone name.
 * @property {'none'|'one'|'all'} catch_up  Runs missed while no process held the lease: skipped, run once, or each queued.
 * @property {string} source
 * @property {Format} format
 * @property {string} filters           JSON object.
 * @property {string} options           JSON {@link JobOptions}.
 * @property {string|null} notify_email
 * @property {number} enabled           1 | 0
 * @property {number|null} next_run_at  Null while disabled.
 * @property {number|null} last_run_at
 * @property {string|null} last_job_id
 * @property {string|null} last_error   Why the last firing created no job (source gone, previous run still active).
 * @property {number} runs              Jobs created so far.
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * One source of rows: describes its filters and pages through the owning service.
 * @typedef {object} SourceAdapter
 * @property {string} id
 * @property {string} label
 * @property {Record<string, FilterSpec>} filters
 * @property {string[]} columns                CSV header, in order.
 * @property {(filters: Record<string, string>, signal: AbortSignal) => AsyncIterable<Record<string, unknown>>} rows
 */

/**
 * @typedef {object} FilterSpec
 * @property {'string'} type
 * @property {string} description
 * @property {boolean} [required]
 * @property {string[]} [enum]
 * @property {string} [pattern]
 * @property {number} [maxLength]
 * @property {'date-time'|'email'} [format]
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */
/** @typedef {{ info: Function, warn: Function, error: Function }} MinimalLogger */

export {};
