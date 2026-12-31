import { ExportError } from './errors.js';

/** @typedef {import('../types.js').JobRow} JobRow */
/**
 * @typedef {object} ExportInput
 * @property {string} source
 * @property {import('../types.js').Format} format
 * @property {unknown} [filters]
 * @property {import('../types.js').CsvOptions} [csv]
 * @property {{ key: string, header?: string }[]} [columns]
 * @property {'gzip'} [compress]
 * @property {string} [notifyEmail]
 */

/** API-side operations on export jobs. The worker does the exporting. */
export class ExportService {
  static FORMATS = ['csv', 'ndjson', 'xlsx'];

  /**
   * @param {object} deps
   * @param {import('../store/job-store.js').JobStore} deps.jobs
   * @param {import('../sources/registry.js').SourceRegistry} deps.sources
   * @param {import('../net/media-client.js').MediaClient} deps.media
   * @param {import('../net/notifier.js').Notifier} deps.notifier
   * @param {import('../types.js').WorkerOptions} deps.options
   * @param {import('../types.js').Limits} deps.limits
   * @param {() => number} [deps.now]
   * @param {{ warn: (o: object, m: string) => void }} [deps.log]
   */
  constructor({ jobs, sources, media, notifier, options, limits, now = Date.now, log = { warn() {} } }) {
    this.log = log;
    this.jobs = jobs;
    this.sources = sources;
    this.media = media;
    this.notifier = notifier;
    this.options = options;
    this.limits = limits;
    this.now = now;
  }

  /** @param {string} id @returns {JobRow} */
  get(id) {
    const j = this.jobs.get(id);
    if (!j) throw new ExportError('EXPORT_NOT_FOUND', `export "${id}" does not exist`);
    return j;
  }

  /**
   * @param {ExportInput} input
   * @param {string} actor
   * @param {import('../types.js').KeyRole} [role]  The caller's role; personal-data sources need `admin`.
   * @param {{ scheduleId?: string }} [o]  Set when a schedule creates the job.
   */
  create(input, actor, role = 'admin', { scheduleId } = {}) {
    const { source, filters, options, notifyEmail } = this.validate(input, role);
    return this.jobs.insert({ source: source.id, format: input.format, filters, options, notifyEmail, maxAttempts: this.options.maxAttempts, createdBy: actor, scheduleId }, this.now());
  }

  /**
   * Personal data is for `admin` keys: to export, and to run again or download what was exported. A
   * source that is no longer configured cannot say what it held, so it counts as personal.
   * @param {{ personal: boolean }|undefined} source @param {string} id @param {import('../types.js').KeyRole} role
   */
  static #assertPersonal(source, id, role) {
    if ((source?.personal ?? true) && role !== 'admin') throw new ExportError('FORBIDDEN', source ? `${id} holds personal data; its exports need an admin key` : `${id} is not configured any more; its exports need an admin key`);
  }

  /**
   * Everything an export request is checked against, shared by `POST /v1/exports` and schedules:
   * the source and its role rule, filters, notify, and the output options of the format.
   * @param {ExportInput} input
   * @param {import('../types.js').KeyRole} role
   */
  validate(input, role) {
    const source = this.sources.get(input.source);
    ExportService.#assertPersonal(source, source.id, role);
    if (!ExportService.FORMATS.includes(input.format)) throw new ExportError('INVALID_OPTIONS', `format must be one of ${ExportService.FORMATS.join(', ')}`);
    const filters = source.validate(input.filters);
    if (input.notifyEmail && !this.notifier.enabled) throw new ExportError('NOTIFY_DISABLED', 'completion e-mails need NOTIFY_URL and NOTIFY_API_KEY on the export service');
    if (input.csv && input.format !== 'csv') throw new ExportError('INVALID_OPTIONS', 'csv options apply to format "csv" only');
    if (input.compress && input.format === 'xlsx') throw new ExportError('INVALID_OPTIONS', 'an XLSX file is already compressed; compress applies to csv and ndjson');
    /** @type {import('../types.js').JobOptions} */
    const options = {};
    if (input.format === 'csv') options.csv = { delimiter: input.csv?.delimiter ?? ',', bom: input.csv?.bom === true };
    if (input.columns) options.columns = ExportService.columns(input.columns, source.columns, source.id);
    if (input.compress) options.compress = input.compress;
    return { source, filters, options, notifyEmail: input.notifyEmail || null };
  }

  /**
   * A column selection: known keys of the source, each once, header defaulting to the key.
   * @param {{ key: string, header?: string }[]} given @param {string[]} known @param {string} sourceId
   * @returns {import('../types.js').Column[]}
   */
  static columns(given, known, sourceId) {
    if (!Array.isArray(given) || given.length === 0) throw new ExportError('INVALID_COLUMNS', 'columns must list at least one column', { details: { allowed: known } });
    const seen = new Set();
    return given.map(({ key, header }) => {
      if (!known.includes(key)) throw new ExportError('INVALID_COLUMNS', `${sourceId} has no column "${key}"`, { details: { allowed: known } });
      if (seen.has(key)) throw new ExportError('INVALID_COLUMNS', `column "${key}" is listed twice`);
      seen.add(key);
      return { key, header: header ?? key };
    });
  }

  /** Queued jobs are cancelled at once; a running one stops at its next heartbeat. @param {string} id */
  cancel(id) {
    const j = this.get(id);
    if (j.status === 'queued' && this.jobs.cancelQueued(id, this.now())) return this.get(id);
    if (j.status === 'running' && this.jobs.requestCancel(id, this.now())) return this.get(id);
    throw new ExportError('INVALID_STATE', `a ${j.status} export cannot be cancelled`);
  }

  /** @param {string} id @param {import('../types.js').KeyRole} [role] */
  retry(id, role = 'admin') {
    const j = this.get(id);
    ExportService.#assertPersonal(this.sources.byId.get(j.source), j.source, role);
    if (!this.jobs.retry(id, this.now())) throw new ExportError('INVALID_STATE', `only failed or cancelled exports can be retried (this one is ${j.status})`);
    return this.get(id);
  }

  /**
   * Removes the job row (guarded: a job that started running meanwhile is left alone), then its media
   * file. The row goes first so that a worker claiming the job in the same instant cannot upload into a
   * job that is being deleted. The file is noted in the same transaction and stays noted until media has
   * removed it: when that fails now, the worker's hourly maintenance tries again.
   * @param {string} id
   */
  async delete(id) {
    const j = this.get(id);
    if (j.status === 'running') throw new ExportError('INVALID_STATE', 'cancel the running export before deleting it');
    if (!this.jobs.deleteOwingFile(j, this.now())) throw new ExportError('INVALID_STATE', 'the export started running; cancel it first');
    if (!j.file_id) return;
    try {
      await this.media.delete(j.file_id);
      this.jobs.fileGone(j.file_id);
    } catch (err) {
      this.log.warn({ err, job: id, fileId: j.file_id }, 'export deleted, its media file not yet; the hourly maintenance tries again');
    }
  }

  /** Short-lived signed URL of the export file. @param {string} id @param {import('../types.js').KeyRole} [role] */
  async download(id, role = 'admin') {
    const j = this.get(id);
    ExportService.#assertPersonal(this.sources.byId.get(j.source), j.source, role);
    if (j.status !== 'succeeded' || !j.file_id) throw new ExportError('NO_FILE', j.status === 'succeeded' ? 'the export had no rows, so there is no file' : `a ${j.status} export has no file`);
    return this.media.url(j.file_id, this.limits.downloadTtlSec);
  }

  /** Queue, running and last-24h outcome counts. */
  stats() {
    const now = this.now();
    const s = this.jobs.stats(now - 86_400_000);
    return {
      queued: s.counts.queued ?? 0,
      running: s.counts.running ?? 0,
      total: Object.values(s.counts).reduce((a, b) => a + b, 0),
      last24h: {
        succeeded: s.recent.succeeded?.n ?? 0,
        failed: s.recent.failed?.n ?? 0,
        cancelled: s.recent.cancelled?.n ?? 0,
        rows: s.recent.succeeded?.rows ?? 0,
        bytes: s.recent.succeeded?.bytes ?? 0,
      },
      storedBytes: s.storedBytes,
      bySource: s.bySource,
      sources: this.sources.list().map((x) => x.id),
      retentionDays: this.limits.retentionDays,
    };
  }
}
