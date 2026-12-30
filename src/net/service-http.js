import { setTimeout as sleep } from 'node:timers/promises';
import { ResponseBody, ResponseTooLargeError } from '@atc-web/atc-service-core/http';
import { ExportError } from '../domain/errors.js';

/** Ends a request that gets nothing for `ms`: started before each wait for the other side, stopped while the caller works. */
class IdleTimeout {
  /** @type {AbortController} */ #controller = new AbortController();
  /** @type {NodeJS.Timeout|undefined} */ #timer;

  /** @param {number} ms */
  constructor(ms) { this.ms = ms; }

  /** Signal of a new attempt, its wait already started. */
  begin() {
    this.#controller = new AbortController();
    this.wait();
    return this.#controller.signal;
  }

  wait() {
    this.stop();
    this.#timer = setTimeout(() => this.#controller.abort(new DOMException(`nothing received for ${this.ms} ms`, 'TimeoutError')), this.ms);
  }

  stop() { clearTimeout(this.#timer); }
}

/**
 * Calls one platform service with its bearer key. Transient failures (network, timeout, 429, 5xx)
 * are retried with exponential backoff; everything else fails at once.
 */
export class ServiceHttp {
  /** Largest JSON answer read into memory: a full page of the largest records a source holds. */
  static MAX_JSON = 64 * 1_048_576;

  /**
   * @param {object} o
   * @param {string} o.id               Service id, used in errors.
   * @param {import('../types.js').Upstream} o.upstream
   * @param {number} o.timeoutMs
   * @param {number} o.retries
   * @param {typeof fetch} [o.fetch]
   * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [o.sleep]
   */
  constructor({ id, upstream, timeoutMs, retries, fetch: fetchImpl = fetch, sleep: sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }) }) {
    this.id = id;
    this.upstream = upstream;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.fetch = fetchImpl;
    this.sleep = sleepImpl;
  }

  /** @param {number} status */
  static transient(status) {
    return status === 408 || status === 429 || status >= 500;
  }

  /** @param {number} attempt */
  static backoffMs(attempt) {
    return Math.min(10_000, 250 * 2 ** attempt);
  }

  /**
   * Request with retries. Returns the successful response; the caller consumes its body. `timeoutMs`
   * covers the whole exchange, body included; with `idle` that timer decides instead (see {@link stream}).
   * @param {string} method
   * @param {string} path
   * @param {{ signal: AbortSignal, body?: unknown, timeoutMs?: number, retry?: boolean, headers?: Record<string, string>, idle?: IdleTimeout }} o
   * @returns {Promise<Response>}
   */
  async request(method, path, { signal, body, timeoutMs = this.timeoutMs, retry = true, headers = {}, idle }) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let res;
      try {
        res = await this.fetch(`${this.upstream.url}${path}`, {
          method,
          headers: { authorization: `Bearer ${this.upstream.apiKey}`, accept: 'application/json, application/x-ndjson', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.any([signal, idle ? idle.begin() : AbortSignal.timeout(timeoutMs)]),
        });
      } catch (err) {
        idle?.stop();
        if (signal.aborted) throw err;
        if (retry && attempt < this.retries) { await this.sleep(ServiceHttp.backoffMs(attempt), signal); continue; }
        throw new ExportError('UPSTREAM_ERROR', `${this.id} unreachable: ${err instanceof Error ? err.message : String(err)}`, { transient: true });
      }
      if (res.ok) return res;
      const message = await ResponseBody.failure(res, this.id);
      idle?.stop();
      if (retry && ServiceHttp.transient(res.status) && attempt < this.retries) { await this.sleep(ServiceHttp.backoffMs(attempt), signal); continue; }
      throw new ExportError('UPSTREAM_ERROR', message, { transient: ServiceHttp.transient(res.status), details: { service: this.id, status: res.status } });
    }
  }

  /**
   * GET whose body is read as it arrives. The timeout bounds each wait (for the headers, for the next
   * bytes), not the whole transfer: a large answer may take as long as it keeps coming. A connection
   * that breaks or stalls is a transient error.
   * @param {string} path
   * @param {AbortSignal} signal
   * @returns {Promise<{ headers: Headers, body: AsyncGenerator<Uint8Array> }>}
   */
  async stream(path, signal) {
    const idle = new IdleTimeout(this.timeoutMs);
    const res = await this.request('GET', path, { signal, idle });
    idle.stop();
    return { headers: res.headers, body: this.#chunks(res, signal, idle) };
  }

  /** @param {Response} res @param {AbortSignal} signal @param {IdleTimeout} idle @returns {AsyncGenerator<Uint8Array>} */
  async *#chunks(res, signal, idle) {
    if (!res.body) return;
    const reader = res.body.getReader();
    try {
      for (;;) {
        idle.wait();
        const { done, value } = await reader.read().catch((err) => { throw this.#broken(err, signal); });
        idle.stop();
        if (done) return;
        yield value;
      }
    } finally {
      idle.stop();
      await reader.cancel().catch(() => {}); // the caller stopped early: let the connection go
    }
  }

  /** A body that ended before its time, as the transient error it is (fetch reports a `TypeError`). @param {unknown} err @param {AbortSignal} signal */
  #broken(err, signal) {
    if (signal.aborted || err instanceof SyntaxError) return err;
    if (err instanceof ResponseTooLargeError) return new ExportError('UPSTREAM_ERROR', `${this.id}: ${err.message}`);
    return new ExportError('UPSTREAM_ERROR', `${this.id} stopped answering: ${err instanceof Error ? err.message : String(err)}`, { transient: true });
  }

  /**
   * @template T
   * @param {string} path
   * @param {AbortSignal} signal
   * @returns {Promise<T>}
   */
  async json(path, signal) {
    const res = await this.request('GET', path, { signal });
    return /** @type {T} */ (await ResponseBody.json(res, ServiceHttp.MAX_JSON).catch((err) => { throw this.#broken(err, signal); }));
  }
}
