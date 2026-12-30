import { setTimeout as sleep } from 'node:timers/promises';
import { CallError, HttpCaller, NetGuard, NetGuardError, Signer } from '@atc-web/atc-service-core/http';

/** @typedef {import('../types.js').JobRow} JobRow */
/** @typedef {{ url: string, secret: string, allowedHosts: string[], allowPrivate: boolean, allowHttp: boolean }} CompletionWebhook */

/**
 * Announces finished exports: `export.completed` (succeeded) and `export.failed`, with the job id,
 * status, rows and bytes. Two independent targets, each optional:
 *
 * - a fixed receiver (`COMPLETION_WEBHOOK_URL`): a signed POST (`X-Export-Signature`, the platform's
 *   v2 signature over `t.POST\npath?query\nbody`), https only, its host allowlisted and resolved
 *   through core `NetGuard` (public addresses only unless private ones are allowed), the vetted
 *   address pinned for the connection;
 * - atc-webhook-out (`WEBHOOK_OUT_URL`): `POST /v1/events { type, data }` with an `Idempotency-Key`,
 *   so the platform's subscribers get the event with their own signatures and retries.
 *
 * Delivery is best effort with bounded retries; the outcome is recorded on the job, a failure never
 * changes the job's own status. No exported data, filters or e-mail addresses are sent.
 */
export class CompletionEvents {
  static SIGNATURE_HEADER = 'x-export-signature';
  static TYPES = /** @type {const} */ ({ succeeded: 'export.completed', failed: 'export.failed' });

  /**
   * @param {object} o
   * @param {CompletionWebhook|null} o.webhook
   * @param {import('./service-http.js').ServiceHttp|null} o.webhookOut
   * @param {number} o.timeoutMs  Per attempt: address lookup, connect and response together.
   * @param {number} o.retries    Retries per target on network errors, timeouts, 408/425/429/5xx.
   * @param {() => number} [o.now]
   * @param {NetGuard} [o.guard]  Injected in tests; built from `webhook` otherwise.
   * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [o.sleep]
   */
  constructor({ webhook, webhookOut, timeoutMs, retries, now = Date.now, guard, sleep: sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }) }) {
    this.webhook = webhook;
    this.webhookOut = webhookOut;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.now = now;
    this.sleep = sleepImpl;
    this.guard = guard ?? (webhook ? new NetGuard({ allowHttp: webhook.allowHttp, allowPrivate: webhook.allowPrivate, allowedHosts: webhook.allowedHosts }) : null);
  }

  get enabled() {
    return this.webhook !== null || this.webhookOut !== null;
  }

  /**
   * The event of a finished job; null for a job that did not finish as succeeded or failed.
   * @param {JobRow} job
   */
  static event(job) {
    if (job.status !== 'succeeded' && job.status !== 'failed') return null;
    return {
      // The finish it reports, not the attempt: a manual retry starts counting attempts from 1 again.
      id: `atc-export:${job.id}:${job.status}:${job.finished_at}`,
      type: CompletionEvents.TYPES[job.status],
      data: {
        id: job.id, status: job.status, source: job.source, format: job.format,
        rows: Number(job.rows), bytes: Number(job.bytes), file: job.file_name,
        error: job.error_code ? { code: job.error_code } : null,
        finishedAt: job.finished_at === null ? null : new Date(Number(job.finished_at)).toISOString(),
      },
    };
  }

  /**
   * Send the event of a finished job to every configured target.
   * @param {JobRow} job
   * @param {AbortSignal} signal
   * @returns {Promise<'sent'|null>} null when nothing is configured or the job has no event; rejects when a target failed.
   */
  async publish(job, signal) {
    const event = CompletionEvents.event(job);
    if (!event || !this.enabled) return null;
    const results = await Promise.allSettled([
      this.webhook ? this.#post(event, signal) : Promise.resolve(),
      this.webhookOut ? this.webhookOut.request('POST', '/v1/events', { signal, headers: { 'idempotency-key': event.id }, body: { type: event.type, data: event.data } }) : Promise.resolve(),
    ]);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) throw new Error(failed.map((r) => { const e = /** @type {PromiseRejectedResult} */ (r).reason; return e instanceof Error ? e.message : String(e); }).join('; '));
    return 'sent';
  }

  /**
   * Signed POST to the completion webhook, retried on transient failures.
   * @param {{ id: string, type: string, data: object }} event @param {AbortSignal} signal
   */
  async #post(event, signal) {
    const webhook = /** @type {CompletionWebhook} */ (this.webhook);
    const guard = /** @type {NetGuard} */ (this.guard);
    const body = JSON.stringify({ id: event.id, type: event.type, createdAt: new Date(this.now()).toISOString(), data: event.data });
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        // One budget per attempt: the address lookup races it and its time is taken from the request.
        const started = performance.now();
        const target = await guard.resolve(webhook.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) });
        const left = Math.floor(this.timeoutMs - (performance.now() - started));
        if (left <= 0) throw new NetGuardError('TIMEOUT', `completion webhook: the address lookup used the ${this.timeoutMs} ms budget`, { retryable: true, statusCode: 504 });
        const t = Math.floor(this.now() / 1000);
        const path = `${target.url.pathname}${target.url.search}`;
        await HttpCaller.send(target, 'POST', {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          'user-agent': 'atc-export',
          'x-export-event': event.type,
          'x-export-delivery': event.id,
          [CompletionEvents.SIGNATURE_HEADER]: Signer.sign(body, t, [webhook.secret], { method: 'POST', path }),
        }, body, left, 'completion webhook', { signal });
        return;
      } catch (err) {
        const retryable = err instanceof NetGuardError ? err.retryable : err instanceof CallError ? err.retryable : false;
        if (!retryable || attempt >= this.retries || signal.aborted) throw err;
        await this.sleep(Math.min(10_000, 250 * 2 ** attempt), signal);
      }
    }
  }
}
