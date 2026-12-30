import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { ExportError } from '../src/domain/errors.js';
import { MediaClient } from '../src/net/media-client.js';
import { ServiceHttp } from '../src/net/service-http.js';

test('media: an answer that stops in the middle of its body is a transient MEDIA_ERROR for the upload and the link', async (t) => {
  const server = createServer((req, res) => {
    req.resume().on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{"file":');
      setTimeout(() => res.destroy(), 20);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  const media = new MediaClient(new ServiceHttp({ id: 'atc-media', upstream: { url, apiKey: 'k' }, timeoutMs: 1_000, retries: 0 }));
  const transient = (/** @type {unknown} */ err) => err instanceof ExportError && err.code === 'MEDIA_ERROR' && err.transient === true;
  const body = async function* () { yield Buffer.from('a,b\n'); };
  await assert.rejects(media.upload(body(), 'x.csv', new AbortController().signal, 1_000), transient);
  await assert.rejects(media.url('file_1', 60), transient);
});

test('service http: an answer over the limit is refused without a retry, and a message in an error body is kept', async () => {
  const big = new ServiceHttp({ id: 'atc-auth', upstream: { url: 'http://auth.test', apiKey: 'k' }, timeoutMs: 1_000, retries: 0, fetch: async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(16 * 1_048_576).fill(32)) })) });
  await assert.rejects(big.json('/v1/users', new AbortController().signal), (/** @type {any} */ err) => err instanceof ExportError && !err.transient && /^atc-auth: /.test(err.message));
  const refused = new ServiceHttp({ id: 'atc-auth', upstream: { url: 'http://auth.test', apiKey: 'k' }, timeoutMs: 1_000, retries: 0, fetch: async () => Response.json({ error: { message: 'no such role' } }, { status: 403 }) });
  await assert.rejects(refused.json('/v1/users', new AbortController().signal), /^ExportError: atc-auth: no such role$/);
});
