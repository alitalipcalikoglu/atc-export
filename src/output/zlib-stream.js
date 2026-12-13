import { once } from 'node:events';

/**
 * Runs an async iterable of bytes through a `node:zlib` transform (gzip, deflate-raw) and yields
 * the compressed bytes as they come, with backpressure on the input side. Errors of the source or
 * of zlib end the iteration with that error.
 */
export class ZlibStream {
  /**
   * @param {AsyncIterable<Uint8Array>} source
   * @param {import('node:zlib').Gzip|import('node:zlib').DeflateRaw} transform A fresh zlib stream, used once.
   * @param {(chunk: Uint8Array) => void} [onInput] Sees every input chunk (CRC, byte counts).
   * @returns {AsyncGenerator<Buffer>}
   */
  static async *pipe(source, transform, onInput) {
    /** @type {Buffer[]} */
    const out = [];
    /** @type {Error|null} */
    let failed = null;
    transform.on('data', (/** @type {Buffer} */ c) => out.push(c));
    transform.on('error', (/** @type {Error} */ err) => { failed = err; });
    const ended = once(transform, 'end');
    ended.catch(() => {});
    try {
      for await (const chunk of source) {
        if (failed) throw failed;
        onInput?.(chunk);
        if (!transform.write(chunk)) await Promise.race([once(transform, 'drain'), ended]);
        while (out.length) yield /** @type {Buffer} */ (out.shift());
      }
      transform.end();
      await ended;
      if (failed) throw failed;
      while (out.length) yield /** @type {Buffer} */ (out.shift());
    } finally {
      if (!transform.destroyed) transform.destroy();
    }
  }
}
