import { crc32, inflateRawSync } from 'node:zlib';

/** The largest entry `readZipEntry` returns by default; a plan or a harness result is far smaller. */
export const MAX_ENTRY_BYTES = 8 * 1024 * 1024;

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const ZIP64_MARK = 0xffffffff;

/**
 * The bytes of the entry named `name` in an in-memory zip archive, such as a GitHub Actions
 * artifact. Sizes and offsets come from the central directory, so entries written with data
 * descriptors work. Only stored (0) and deflated (8) entries are read, and the CRC-32 is checked.
 * Zip64, encrypted entries, other methods, entries larger than `max` and anything that does not
 * fit the buffer throw: the archive is untrusted, so nothing is extracted to disk and no path is
 * ever used.
 */
export function readZipEntry(zip: Uint8Array, name: string, max = MAX_ENTRY_BYTES): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const fits = (at: number, length: number) => at >= 0 && length >= 0 && at + length <= zip.byteLength;

  // The End Of Central Directory record: 22 bytes plus a comment of at most 65535 bytes.
  let eocd = -1;
  for (let at = zip.byteLength - 22; at >= 0 && at >= zip.byteLength - 22 - 0xffff; at--) {
    if (u32(at) === EOCD) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive: no end of central directory record');
  const count = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) throw new Error('multi-disk zip archives are not supported');
  if (count === 0xffff || cdSize === ZIP64_MARK || cdOffset === ZIP64_MARK)
    throw new Error('zip64 archives are not supported');
  if (!fits(cdOffset, cdSize) || cdOffset + cdSize > eocd) throw new Error('the central directory does not fit the archive');

  const decoder = new TextDecoder('utf-8', { fatal: false });
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    if (!fits(at, 46) || u32(at) !== CENTRAL) throw new Error('a central directory entry is truncated or invalid');
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const crc = u32(at + 16);
    const compressed = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const next = at + 46 + nameLength + u16(at + 30) + u16(at + 32);
    const localOffset = u32(at + 42);
    if (!fits(at + 46, nameLength) || next > cdOffset + cdSize)
      throw new Error('a central directory entry does not fit the archive');
    const entryName = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
    at = next;
    if (entryName !== name) continue;

    if (flags & 0x1) throw new Error(`${name}: encrypted entries are not supported`);
    if (compressed === ZIP64_MARK || size === ZIP64_MARK || localOffset === ZIP64_MARK)
      throw new Error(`${name}: zip64 entries are not supported`);
    if (size > max) throw new Error(`${name}: ${size} bytes is larger than the ${max}-byte limit`);
    if (!fits(localOffset, 30) || u32(localOffset) !== LOCAL) throw new Error(`${name}: the local header is invalid`);
    const data = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28);
    if (!fits(data, compressed) || data + compressed > cdOffset)
      throw new Error(`${name}: the entry's data does not fit the archive`);
    const raw = zip.subarray(data, data + compressed);
    let out: Uint8Array;
    if (method === 0) {
      if (compressed !== size) throw new Error(`${name}: a stored entry's sizes differ`);
      out = raw;
    } else if (method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: Math.max(1, max) });
      } catch (error) {
        throw new Error(`${name}: cannot inflate: ${(error as Error).message}`, { cause: error });
      }
    } else throw new Error(`${name}: compression method ${method} is not supported`);
    if (out.byteLength !== size) throw new Error(`${name}: inflated to ${out.byteLength} bytes, expected ${size}`);
    if (crc32(out) >>> 0 !== crc) throw new Error(`${name}: CRC-32 mismatch`);
    return out;
  }
  throw new Error(`no ${name} in the archive`);
}
