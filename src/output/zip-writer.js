import { createDeflateRaw, crc32 } from 'node:zlib';
import { ExportError } from '../domain/errors.js';
import { ZlibStream } from './zlib-stream.js';

/**
 * Minimal streaming ZIP writer (PKWARE APPNOTE 6.3, no ZIP64): every entry is deflated (method 8)
 * with a data descriptor after its bytes (flag bit 3), so nothing has to be known up front and no
 * entry is ever held in memory whole. Names are UTF-8 (flag bit 11). Sizes and offsets are 32-bit;
 * an archive that would pass 4 GiB fails with `TOO_LARGE` instead of writing a corrupt file.
 */
export class ZipWriter {
  static MAX_32 = 0xffffffff;
  static FLAGS = 0x0808;
  static DEFLATE = 8;
  static VERSION = 20;

  constructor(now = new Date()) {
    /** @type {{ name: Buffer, crc: number, csize: number, usize: number, offset: number }[]} */
    this.entries = [];
    this.offset = 0;
    this.time = ((now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1)) & 0xffff;
    this.date = (((Math.max(1980, now.getUTCFullYear()) - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate()) & 0xffff;
  }

  /**
   * One deflated entry. Yields the local header, the compressed bytes and the data descriptor.
   * @param {string} name
   * @param {AsyncIterable<Uint8Array>|Iterable<Uint8Array>} body
   * @returns {AsyncGenerator<Buffer>}
   */
  async *entry(name, body) {
    const nameBuf = Buffer.from(name, 'utf8');
    const offset = this.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(ZipWriter.VERSION, 4);
    header.writeUInt16LE(ZipWriter.FLAGS, 6);
    header.writeUInt16LE(ZipWriter.DEFLATE, 8);
    header.writeUInt16LE(this.time, 10);
    header.writeUInt16LE(this.date, 12);
    // CRC and sizes are 0 here: they follow in the data descriptor.
    header.writeUInt16LE(nameBuf.length, 26);
    yield* this.#emit(Buffer.concat([header, nameBuf]));
    let crc = 0;
    let usize = 0;
    let csize = 0;
    const source = ZipWriter.#async(body);
    for await (const c of ZlibStream.pipe(source, createDeflateRaw(), (chunk) => { crc = crc32(chunk, crc); usize += chunk.length; })) {
      csize += c.length;
      yield* this.#emit(c);
    }
    if (usize > ZipWriter.MAX_32 || csize > ZipWriter.MAX_32) throw new ExportError('TOO_LARGE', 'the XLSX sheet would exceed 4 GiB (ZIP without ZIP64)');
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc >>> 0, 4);
    desc.writeUInt32LE(csize, 8);
    desc.writeUInt32LE(usize, 12);
    yield* this.#emit(desc);
    this.entries.push({ name: nameBuf, crc: crc >>> 0, csize, usize, offset });
  }

  /** Central directory and end record; call once after the last entry. @returns {Generator<Buffer>} */
  *finish() {
    const start = this.offset;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(ZipWriter.VERSION, 4);
      h.writeUInt16LE(ZipWriter.VERSION, 6);
      h.writeUInt16LE(ZipWriter.FLAGS, 8);
      h.writeUInt16LE(ZipWriter.DEFLATE, 10);
      h.writeUInt16LE(this.time, 12);
      h.writeUInt16LE(this.date, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.csize, 20);
      h.writeUInt32LE(e.usize, 24);
      h.writeUInt16LE(e.name.length, 28);
      h.writeUInt32LE(e.offset, 42);
      yield* this.#emit(Buffer.concat([h, e.name]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(this.offset - start, 12);
    end.writeUInt32LE(start, 16);
    yield* this.#emit(end);
  }

  /** @param {Buffer} b */
  *#emit(b) {
    if (this.offset + b.length > ZipWriter.MAX_32) throw new ExportError('TOO_LARGE', 'the XLSX file would exceed 4 GiB (ZIP without ZIP64)');
    this.offset += b.length;
    yield b;
  }

  /** @param {AsyncIterable<Uint8Array>|Iterable<Uint8Array>} body @returns {AsyncIterable<Uint8Array>} */
  static async *#async(body) {
    yield* body;
  }
}
