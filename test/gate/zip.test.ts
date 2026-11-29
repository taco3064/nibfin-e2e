import { deepEqual, equal, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { readZipEntry } from '../../src/gate/zip.ts';
import { zipOf } from './zipfile.ts';

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

test('readZipEntry reads stored, deflated and data-descriptor entries by name', () => {
  const zip = zipOf([
    { name: 'other.txt', data: 'x', method: 0 },
    { name: 'plan.json', data: '{"a":1}', method: 0 },
    { name: 'result.json', data: '{"b":2}'.repeat(100), method: 8, descriptor: true },
  ]);
  equal(text(readZipEntry(zip, 'plan.json')), '{"a":1}');
  equal(text(readZipEntry(zip, 'result.json')), '{"b":2}'.repeat(100));
  throws(() => readZipEntry(zip, 'missing.json'), /no missing\.json in the archive/);
});

test('readZipEntry rejects truncated, oversized, corrupt and unsupported archives', () => {
  const zip = zipOf([{ name: 'result.json', data: 'y'.repeat(1000) }]);
  throws(() => readZipEntry(zip.subarray(0, zip.length - 5), 'result.json'), /no end of central directory/);
  throws(() => readZipEntry(zip.subarray(10), 'result.json'), /does not fit|invalid|truncated/);
  throws(() => readZipEntry(new Uint8Array([1, 2, 3]), 'result.json'), /not a zip archive/);
  throws(() => readZipEntry(zip, 'result.json', 999), /larger than the 999-byte limit/);

  const stored = zipOf([{ name: 'a', data: 'hello', method: 0 }]);
  const flipped = new Uint8Array(stored);
  flipped[31] = (flipped[31] ?? 0) ^ 0xff; // the first data byte, after the 30-byte header and the 1-byte name
  throws(() => readZipEntry(flipped, 'a'), /CRC-32 mismatch/);

  const encrypted = new Uint8Array(stored);
  const cd = stored.length - 22 - 46 - 1;
  encrypted[cd + 8] = 1;
  throws(() => readZipEntry(encrypted, 'a'), /encrypted/);
  const bzip = new Uint8Array(stored);
  bzip[cd + 10] = 12;
  throws(() => readZipEntry(bzip, 'a'), /compression method 12/);
  const zip64 = new Uint8Array(stored);
  zip64.set([0xff, 0xff, 0xff, 0xff], cd + 24);
  throws(() => readZipEntry(zip64, 'a'), /zip64/);
  deepEqual([...readZipEntry(stored, 'a')], [...Buffer.from('hello')]);
});
