import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { ContainerEvent } from '../../scenarios/lib/containers.ts';
import { failWhenHeld, heldJobCheck } from '../../scenarios/lib/held-job.ts';
import type { HeldJobCheck } from '../../scenarios/lib/held-job.ts';
import { DEADLINE } from '../../scenarios/lib/waits.ts';
import { EXEC, PEER, setup } from './kit.ts';
import type { FakeJob } from './nibfin-host.ts';

const WHAT = 'the Shape Job container to start';
const job = (change: Partial<FakeJob> = {}): FakeJob => ({
  id: 'j-1',
  repo: EXEC,
  issue: 7,
  stage: 'route',
  state: 'held',
  code: 'GITHUB_READ_FAILED',
  startedAt: '2026-11-30T03:00:00Z',
  ...change,
});

/** A check for Issue 7 over the fake nibfin-host; `look` passes the time and reads once. */
function checking() {
  const h = setup();
  const held = heldJobCheck(h.kit, EXEC, 7);
  const look = async (jobs: FakeJob[], after = 0) => {
    if (after) await h.kit.sleep(after);
    h.nibfin.jobs = jobs;
    await held.check(WHAT);
  };
  return { h, held, look };
}
const LIMIT = DEADLINE.held;
const failed = /^Error: nibfin-host has held /;
const incomplete = { code: 'job_unreadable', message: 'a job could not be read' };

test('a job that stays held for the limit fails, naming it, its reason and what the step waited for', async () => {
  const { look } = checking();
  await look([job()]);
  await look([job()], LIMIT - 1);
  await rejects(
    look([job({ reason: 'GET /repos/o/exec returned 502' })], 1),
    /^Error: nibfin-host has held route of o\/exec#7 \(job j-1, no provider, held with GITHUB_READ_FAILED: GET \/repos\/o\/exec returned 502, started 2026-11-30T03:00:00Z\) for 300 s while the step waited for the Shape Job container to start$/,
  );
});

test('a job listed in another state, or gone from a complete list, is forgotten and a later hold timed afresh', async () => {
  for (const [state, error] of [['running', undefined], ['running', incomplete], ['waiting', incomplete], [undefined, undefined]] as const) {
    const { h, look } = checking();
    await look([job()]);
    h.nibfin.error = error;
    await look(state ? [job({ state })] : [], LIMIT);
    h.nibfin.error = undefined;
    await look([job()], 1000);
    await look([job()], LIMIT - 1);
    await rejects(look([job()], 1), failed);
  }
});

test('a job missing from an incomplete list, or behind failed reads, stays held; a failed run of reads is logged once', async () => {
  const lost = checking();
  await lost.look([job()]);
  lost.h.nibfin.error = incomplete;
  await lost.look([], LIMIT);
  lost.h.nibfin.error = undefined;
  await rejects(lost.look([job()], 1000), failed);

  const { h, look } = checking();
  const read = h.kit.ghNibfin;
  const down = async () => ({ code: 1, stdout: '', stderr: 'sandbox-token-value: no podman' });
  await look([job()]);
  h.kit.ghNibfin = down;
  await look([job()], LIMIT);
  await look([job()], LIMIT);
  equal(h.logs.length, 1);
  match(h.logs[0] ?? '', /^looking for a held job of o\/exec#7 failed: .*exited 1: .*no podman/);
  equal(h.logs[0]?.includes('sandbox-token-value'), false);
  h.kit.ghNibfin = read;
  await rejects(look([job()]), failed);
});

test("another held job of the Issue replaces the tracked one; other Issues' and repositories' jobs do not count", async () => {
  const { look } = checking();
  await look([job()]);
  await look([job({ id: 'j-2', stage: 'finish' })], LIMIT);
  await look([job({ id: 'j-2', stage: 'finish' })], LIMIT - 1);
  await rejects(look([job({ id: 'j-2', stage: 'finish' })], 1), /held finish of o\/exec#7 \(job j-2,/);

  const others = [job({ id: 'a', issue: 8 }), job({ id: 'b', repo: PEER })];
  const other = checking();
  await other.look(others);
  await other.look(others, 2 * LIMIT);
});

test('an abort during a read ends the check with its reason', async () => {
  const { h, held } = checking();
  h.kit.ghNibfin = () => new Promise(() => {});
  const checked = held.check(WHAT);
  h.abort('budget ran out');
  await rejects(checked, /^Error: budget ran out$/);
  deepEqual(h.logs, []);
});

const tick = () => new Promise<void>((r) => setImmediate(r));
const yielding = { sleep: () => tick() };
const started: ContainerEvent = { kind: 'start', id: 'c1', labels: {} };
const counting = (check: () => Promise<void> = async () => {}) => {
  const seen = { checks: 0, forgotten: 0 };
  const held: HeldJobCheck = {
    check: () => (seen.checks++, check()),
    forget: () => void seen.forgotten++,
  };
  return { seen, held };
};
const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await tick();
};

test("the wrapper gives the wait's result without finishing its sleep", async () => {
  const { seen, held } = counting();
  const asleep = { sleep: () => new Promise<void>(() => {}) };
  equal(await failWhenHeld(asleep, { events: [] }, held, WHAT, Promise.resolve('started')), 'started');
  await rejects(failWhenHeld(asleep, { events: [] }, held, WHAT, Promise.reject(new Error('timed out'))), /^Error: timed out$/);
  equal(seen.checks, 0);
});

test('no status is read while a container of the Issue runs, and the held job is forgotten', async () => {
  const { seen, held } = counting();
  const events: ContainerEvent[] = [];
  let end = () => {};
  const done = failWhenHeld(yielding, { events }, held, WHAT, new Promise<void>((r) => (end = r)));
  await ticks(5);
  events.push(started);
  await ticks(2);
  const before = seen.checks;
  await ticks(5);
  equal(seen.checks, before);
  equal(seen.forgotten > 0, true);
  events.push({ ...started, kind: 'died' });
  await ticks(5);
  equal(seen.checks > before, true);
  end();
  await done;
});

test('a held job rejects the wrapper, and the abandoned wait may still be rejected', async () => {
  const { held } = counting(async () => {
    throw new Error('held too long');
  });
  let stop: (error: Error) => void = () => {};
  const wait = new Promise<void>((_, reject) => (stop = reject));
  await rejects(failWhenHeld(yielding, { events: [] }, held, WHAT, wait), /^Error: held too long$/);
  // What `watch.stop()` does to the wait afterwards; an unhandled rejection would fail this test.
  stop(new Error('the watch was stopped'));
  await ticks(2);
});

test("a wait that settles during a read wins over that read's failure, after the read has ended", async () => {
  let fail = () => {};
  const { seen, held } = counting(() => new Promise<void>((_, reject) => (fail = () => reject(new Error('held')))));
  let end = () => {};
  let returned = false;
  const done = failWhenHeld(yielding, { events: [] }, held, WHAT, new Promise<void>((r) => (end = r))).then(() => (returned = true));
  await ticks(3);
  equal(seen.checks, 1);
  end();
  await ticks(3);
  equal(returned, false);
  fail();
  await done;
});
