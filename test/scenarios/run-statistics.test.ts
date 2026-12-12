// The R9.1 run statistics (Proposal R9.1, R9.2, R9.19, R1.14): every listed Issue's run strip
// is read or named as not read, the Runs tile is compared in one settled state, a strip that
// shows part of its runs is reported as a gap in the harness's evidence, and a mismatch names
// each Issue's counts and the tile's lower-bound note.
import { equal, match, doesNotMatch, throws, rejects, deepEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { checkRunStats, runsTile, settledRunStats, stripPart } from '../../scenarios/dashboard/checks.ts';
import type { StripRead } from '../../scenarios/dashboard/checks.ts';
import { runsMissing, stripNotRead } from '../../scenarios/dashboard/views.ts';

const TILE = 'Runs 3 runs Succeeded 2 Failed 1 Running 0';
const LOWER = ' Some runs were not read or were cut short; the counts are a lower bound.';
const strip = {} as never;

const read = (issue: string, conclusions: string[], extra: Partial<StripRead> = {}): StripRead => ({
  issue,
  conclusions,
  ...extra,
});

/** The failure `fn` throws, so its message can be matched piece by piece. */
function failure(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('expected a failure');
}

test('stripNotRead: a strip button can be read; a link-only control, loading and none each say why not', () => {
  equal(stripNotRead({ state: 'shown', waitedMs: 0, strip }), undefined);
  equal(stripNotRead({ state: 'shown', waitedMs: 0 }), 'run control shown but it is not a button the harness can open');
  doesNotMatch(stripNotRead({ state: 'shown', waitedMs: 0 }) ?? '', /no run control/);
  equal(stripNotRead({ state: 'loading', waitedMs: 30_000 }), runsMissing({ state: 'loading', waitedMs: 30_000 }));
  equal(stripNotRead({ state: 'loading', waitedMs: 30_000 }), 'run strip still loading after 30 s');
  equal(stripNotRead({ state: 'none', waitedMs: 5000 }), 'finished loading with no run control');
});

test('an Issue with no element fails as a harness gap naming it and its reason, with no bucket comparison', () => {
  const reads = [read('o/r#1', ['success', 'success']), read('o/r#2', [], { notRead: 'no Issue element on the page' })];
  // The tile disagrees with the partial tally, yet the failure is about the unread Issue.
  const msg = failure(() => checkRunStats(reads, runsTile(TILE)));
  match(msg, /^R9\.1: expected every listed Issue's run strip read/);
  match(msg, /not read: o\/r#2 \(no Issue element on the page\)/);
  match(msg, /gap in the harness's evidence, so the Runs tile was not compared/);
  match(msg, /\(R9\.19\)/);
  doesNotMatch(msg, /the run statistics to show/);
});

test('a strip still loading and a link-only run control each fail with their own reason', () => {
  for (const s of [
    { state: 'loading', waitedMs: 30_000 },
    { state: 'shown', waitedMs: 0 },
  ] as const) {
    const reason = stripNotRead(s) ?? '';
    const msg = failure(() => checkRunStats([read('o/r#3', [], { notRead: reason })], runsTile(TILE)));
    match(msg, /every listed Issue's run strip read/);
    match(msg, new RegExp(`o/r#3 \\(${reason}\\)`));
  }
});

test('a tile that changes between its two reads is read again, and the settled round is returned', async () => {
  const now = 'Runs 4 runs Succeeded 3 Failed 1 Running 0';
  const tiles = [TILE, now, now, 'Runs 4 runs  Succeeded 3 Failed 1\nRunning 0'];
  let t = 0;
  let s = 0;
  const { reads, tile } = await settledRunStats(
    async () => tiles[t++] ?? '',
    async () => [read('o/r#1', [`round ${++s}`])],
  );
  equal(t, 4);
  deepEqual(reads, [read('o/r#1', ['round 2'])]);
  equal(tile.counts.succeeded, 3);
  equal(tile.counts.runs, 4);
});

test('a tile that never settles fails saying the counts kept changing and quotes both reads', async () => {
  let n = 0;
  await rejects(
    settledRunStats(
      async () => `Runs ${++n} runs Succeeded ${n}`,
      async () => [],
    ),
    (e: Error) => {
      match(e.message, /^R9\.1: expected the Runs tile to hold still/);
      match(e.message, /kept changing over 3 rounds/);
      match(e.message, /before the strips: "Runs 5 runs Succeeded 5"; after: "Runs 6 runs Succeeded 6"/);
      return true;
    },
  );
});

test('the lower-bound note changing alone is a change; whitespace alone is not', async () => {
  let n = 0;
  const { tile } = await settledRunStats(
    async () => [TILE, TILE + LOWER, TILE + LOWER, `${TILE}\n ${LOWER}`][n++] ?? '',
    async () => [],
  );
  equal(n, 4);
  equal(tile.lowerBound, true);
});

test('stripPart: the dialog note, an incomplete name and a stated count above the rows each mark a read in part', () => {
  match(
    stripPart('Run history of #4 (3 runs)', 3, ['Older runs may be missing: only the newest runs were read.']) ?? '',
    /dialog note: "Older runs may be missing/,
  );
  match(stripPart('Run history of #4 (3 runs, incomplete)', 3, []) ?? '', /incomplete/);
  equal(stripPart('Run history of #4 (5 runs)', 3, []), 'dialog listed 3 of the 5 runs the strip names');
  equal(stripPart('Run history of #4 (3 runs)', 3, ['Close']), undefined);
  // A name with no stated count is no sign by itself.
  equal(stripPart('Run history of #4', 2, []), undefined);
});

test('a bucket mismatch with an Issue read in part is reported as a harness gap naming that Issue', () => {
  const part = stripPart('Run history of #4 (5 runs)', 1, []);
  const reads = [read('o/r#1', ['success', 'failure']), read('o/r#4', ['success'], part ? { part } : {})];
  const msg = failure(() => checkRunStats(reads, runsTile('Runs 6 runs Succeeded 5 Failed 1' + LOWER)));
  match(msg, /^R9\.1: expected the run statistics to show 2 succeeded \(from the listed Issues' run strips\); observed 5 \(tile: "Runs 6 runs/);
  match(msg, /read in part: o\/r#4 \(dialog listed 1 of the 5 runs the strip names\)/);
  match(msg, /gap in the harness's evidence for the Issues read in part, not a Dashboard miscount/);
  match(msg, /the tile says its counts are a lower bound/);
});

test('a real mismatch keeps the first part and adds per-Issue counts, the lower-bound flag and the next step', () => {
  const reads = [
    read('o/r#1', ['success', 'success', 'failure']),
    read('o/p#2', ['in progress', 'skipped', 'cancelled']),
    read('o/p#3', []),
  ];
  const msg = failure(() =>
    checkRunStats(reads, runsTile('Runs 9 runs Succeeded 5 Failed 1 Running 1 Skipped or cancelled 2')),
  );
  match(msg, /^R9\.1: expected the run statistics to show 2 succeeded \(from the listed Issues' run strips\); observed 5 \(tile: "Runs 9 runs Succeeded 5/);
  match(
    msg,
    /strips: o\/r#1 succeeded 2, failed 1; o\/p#2 running 1, skipped or cancelled 2; o\/p#3 no runs/,
  );
  match(msg, /read in part: none/);
  match(msg, /the tile does not say its counts are a lower bound/);
  match(msg, /next: compare the named Issues' run lists on GitHub with the tile/);
});

test('equal buckets pass, and an unknown conclusion still fails as before', () => {
  checkRunStats([read('o/r#1', ['success', 'success', 'failure'])], runsTile(TILE));
  throws(
    () => checkRunStats([read('o/r#1', ['unknown:odd'])], runsTile(TILE)),
    /R9\.1: expected each listed run to show its conclusion; observed unknown:odd/,
  );
});

test('a stopped run may be left out of every bucket or held in one other than failed (R9.76)', () => {
  const reads = [read('o/r#1', ['success', 'success', 'failure', 'stopped'])];
  checkRunStats(reads, runsTile(TILE));
  checkRunStats(reads, runsTile('Runs 4 runs Succeeded 2 Failed 1 Running 0 Skipped or cancelled 1'));
  checkRunStats(reads, runsTile('Runs 4 runs Succeeded 3 Failed 1 Running 0'));
});

test('a stopped run counted as failed, or an excess above the stopped runs, is a mismatch (R9.76)', () => {
  const reads = [read('o/r#1', ['success', 'success', 'failure', 'stopped'])];
  const failed = failure(() => checkRunStats(reads, runsTile('Runs 4 runs Succeeded 2 Failed 2')));
  match(failed, /^R9\.1: expected the run statistics to show 1 failed .*observed 2/);
  match(failed, /1 stopped run\(s\), never counted as failed \(R9\.76\)/);
  match(failed, /strips: o\/r#1 succeeded 2, failed 1, stopped 1/);
  const twice = failure(() =>
    checkRunStats(reads, runsTile('Runs 5 runs Succeeded 3 Failed 1 Skipped or cancelled 1')),
  );
  match(twice, /to show 0 skipped or cancelled .*observed 1/);
  match(twice, /1 stopped run\(s\) may be counted in buckets other than failed \(R9\.76\), 1 of them/);
  throws(() => checkRunStats(reads, runsTile('Runs 4 runs Succeeded 4 Failed 1')), /show 2 succeeded/);
  throws(() => checkRunStats(reads, runsTile('Runs 4 runs Succeeded 1 Failed 1')), /show 2 succeeded/);
});

test('a stopped run shown as a failure is reported even when the failed count agrees with it (R9.76)', () => {
  const row = 'shape · ISSUE_CLOSED · on host failure';
  const reads = [read('o/r#7', ['success', 'success', 'failure'], { stoppedAsFailure: [row] })];
  const msg = failure(() => checkRunStats(reads, runsTile(TILE)));
  match(msg, /^R9\.1: expected no run stopped because its Issue was closed to be shown as a failure \(R9\.76\)/);
  match(msg, /o\/r#7 "shape · ISSUE_CLOSED · on host failure"/);
});

test('many Issues are shortened and end with how many were left out', () => {
  const reads = Array.from({ length: 200 }, (_, i) => read(`owner/repository#${i + 1}`, ['success']));
  const msg = failure(() => checkRunStats(reads, runsTile('Runs 1 runs Succeeded 1')));
  match(msg, /… \(\d+ more Issues\)/);
  const strips = /strips: (.*?); read in part/.exec(msg)?.[1] ?? '';
  equal(strips.length < 1300, true);
});
