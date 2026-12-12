// A prompt that reads like survey: it asks, then twice sends a cursor-position query and reads
// the reply with a single read, dropping any bytes after the "R"; then it reads one key.
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import process from 'node:process';

process.stdin.setRawMode(true);
const buf = Buffer.alloc(64);
// The terminal's input is non-blocking here, so a read that finds nothing is retried.
const readOnce = () => {
  for (;;) {
    try {
      return fs.readSync(0, buf, 0, 64, null);
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
};
process.stdout.write('Apply this plan? (y/N) ');
for (let i = 0; i < 2; i++) {
  process.stdout.write('\u001b[6n');
  if (!buf.subarray(0, readOnce()).toString('latin1').includes('R')) process.exit(3);
}
const n = readOnce();
process.stdout.write('GOT:' + JSON.stringify(buf.subarray(0, n).toString()));
process.exit(0);
