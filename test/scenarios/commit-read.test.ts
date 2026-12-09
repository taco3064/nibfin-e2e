import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult, Running } from '../../src/host/exec.ts';
import { readCommit } from '../../scenarios/lib/single.ts';
import { setup } from './kit.ts';

const SHA = 'a'.repeat(40);
const ARGV = 'podman exec c1 git -C /workspace rev-parse HEAD';

/**
 * A child that ends with `result` at once when `ends`, else runs until stopped, having printed
 * `result.stdout` so far. `calls` records its argv and how often it was stopped.
 */
function child(result: Partial<ExecResult>, ends = true) {
  const calls = { argv: [] as string[], stops: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const running: Running = {
    output: () => result.stdout ?? '',
    waitFor: (_pattern, timeoutMs) =>
      new Promise((_resolve, reject) => {
        if (ends) return reject(new Error('exited before printing it'));
        // As a real child's wait: its timer keeps the process alive until the child is stopped.
        timer = setTimeout(() => reject(new Error('printed nothing')), timeoutMs);
      }),
    stop: async () => {
      calls.stops++;
      clearTimeout(timer);
      return { code: ends ? 0 : 137, stdout: '', stderr: '', ...result };
    },
  };
  const start = (argv: string[]) => {
    calls.argv.push(argv.join(' '));
    return running;
  };
  return { start, calls };
}

const read = (c: ReturnType<typeof child>, timeoutMs = 60_000, signal?: AbortSignal) =>
  readCommit(setup().kit, 'c1', { timeoutMs, start: c.start, ...(signal ? { signal } : {}) });

test('readCommit, bounded: a full commit id is taken and the child is stopped', async () => {
  const c = child({ stdout: `${SHA}\n` });
  deepEqual(await read(c), { commit: SHA });
  deepEqual(c.calls, { argv: [ARGV], stops: 1 });
});

test('readCommit, bounded: an exit and a bad output are errors naming the command', async () => {
  deepEqual(await read(child({ code: 125, stderr: 'no such container' })), {
    error: `the commit of the Job could not be read: ${ARGV} exited 125: no such container`,
  });
  deepEqual(await read(child({ stdout: 'HEAD\n' })), {
    error: `the commit of the Job could not be read: ${ARGV} did not print a 40-digit commit id`,
  });
});

test('readCommit: git finding no workspace is marked, and the error still names the command', async () => {
  for (const stderr of [
    'fatal: not a git repository (or any of the parent directories): .git',
    "fatal: cannot change to '/workspace': No such file or directory",
  ]) {
    const want = { error: `the commit of the Job could not be read: ${ARGV} exited 128: ${stderr}`, noWorkspace: true };
    deepEqual(await read(child({ code: 128, stderr })), want);
    const h = setup({ respond: (argv) => (argv[1] === 'exec' ? { code: 128, stderr } : undefined) });
    deepEqual(await readCommit(h.kit, 'c1'), want);
  }
});

test('readCommit: no other failure is marked as a missing workspace', async () => {
  for (const result of [
    { code: 125, stderr: 'no such container' },
    { code: 128, stderr: 'fatal: detected dubious ownership' },
    { code: 1, stderr: 'not a git repository' },
    { stdout: 'not a git repository' },
  ])
    equal((await read(child(result))).noWorkspace, undefined, JSON.stringify(result));
  equal((await read(child({ stderr: 'not a git repository' }, false), 20)).noWorkspace, undefined);
});

test('readCommit, bounded: a read that never returns ends at its bound and stops the child', async () => {
  const c = child({}, false);
  deepEqual(await read(c, 20), { error: `the commit of the Job could not be read: ${ARGV} printed no commit within 0 s` });
  equal(c.calls.stops, 1);
});

test('readCommit, bounded: a child stopped after it printed the whole id still counts', async () => {
  deepEqual(await read(child({ stdout: `${SHA}\n` }, false), 20), { commit: SHA });
});

test("readCommit, bounded: either signal's abort ends the read at once and stops the child", async () => {
  const own = new AbortController();
  const c = child({}, false);
  const mine = read(c, 60_000, own.signal);
  own.abort(new Error('cut now'));
  deepEqual(await mine, { error: `the commit of the Job could not be read: ${ARGV} was stopped after 0 s: cut now` });
  equal(c.calls.stops, 1);

  const h = setup();
  const d = child({}, false);
  const theirs = readCommit(h.kit, 'c1', { timeoutMs: 60_000, start: d.start });
  h.abort();
  match((await theirs).error ?? '', /was stopped after 0 s: harness budget of 190 min ran out$/);
  equal(d.calls.stops, 1);
});

test('readCommit, bounded: a child that cannot be started is a read error, not a rejection', async () => {
  const got = await readCommit(setup().kit, 'c1', {
    timeoutMs: 60_000,
    start: () => {
      throw new Error('spawn failed');
    },
  });
  deepEqual(got, { error: `the commit of the Job could not be read: ${ARGV}: spawn failed` });
});

test('readCommit without a bound reads through kit.exec', async () => {
  const h = setup({ respond: (argv) => (argv[1] === 'exec' ? { stdout: `${SHA}\n` } : undefined) });
  deepEqual(await readCommit(h.kit, 'c1'), { commit: SHA });
  equal(h.calls.filter((x) => JSON.stringify(x).includes('rev-parse')).length, 1);
});
