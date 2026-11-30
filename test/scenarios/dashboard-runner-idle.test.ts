// dashboard-updates' back-to-idle check (Proposal R9.23 Live, R9.5 after a refresh): it judges the
// Runner row of the Runner that ran fixture E on the same Runner row reads as the busy check,
// times its window from E's Job end (or from the cancel when that end is not known), and its
// failure names the reads, rows, Job end and window it observed (Proposal R1.14).
import { deepEqual, doesNotMatch, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import {
  idleRow,
  idleRunnerOf,
  idleStart,
  idleWithin,
  jobEndOf,
  judgeIdleRows,
  namesRunner,
  RUNNER_ROWS_MAX,
  runnerIdleMissed,
} from '../../scenarios/dashboard/checks.ts';
import type { ERun, IdleRead, IdleWait, RunnerRow } from '../../scenarios/dashboard/checks.ts';

const T0 = Date.parse('2026-11-29T10:00:00Z');
const FULL = 'runnervm0j63q-eaa76216-u127829492-claude-3';
const runner = idleRunnerOf(FULL);
const row = (text: string, stage = ''): RunnerRow => ({ text, stage });

test('the Runner is named by its full name and by the claude-<n> slot it ends with', () => {
  deepEqual(runner, { full: FULL, slot: 'claude-3' });
  deepEqual(idleRunnerOf('some-host'), { full: 'some-host' });
  equal(namesRunner(`${FULL} idle`, runner), 'full');
  equal(namesRunner('claude-3 · runnervm0j63q-eaa idle', runner), 'slot');
  equal(namesRunner('claude-30 idle', runner), undefined);
  equal(namesRunner('xclaude-3 idle', runner), undefined);
  equal(namesRunner('host.claude-3 idle', runner), undefined);
  equal(namesRunner('claude-3-b idle', runner), undefined);
  equal(namesRunner('claude-1 idle', runner), undefined);
});

test('an idle row without #E passes', () => {
  deepEqual(idleRow([row('claude-1 busy #12 Shape 0:03'), row(`${FULL} idle`)], runner, 765), {
    index: 1,
    matched: true,
    misses: [],
    by: 'full',
  });
});

test('a row still busy with #E fails, naming the state and #E', () => {
  deepEqual(idleRow([row(`${FULL} busy #765 Shape 1:12`)], runner, 765), {
    index: 0,
    matched: false,
    misses: ['state busy, not idle', 'holds #765'],
    by: 'full',
  });
  // `#7650` is not #765.
  equal(idleRow([row(`${FULL} idle #7650`)], runner, 765).matched, true);
  deepEqual(idleRow([row(`${FULL} idle #765`)], runner, 765).misses, ['holds #765']);
});

test('a wider element naming the Runner with #E is not judged; the Runner own row is', () => {
  const rows = [
    // A Runner card that holds the row and a timeline: idle and busy both appear.
    row(`${FULL} idle Timeline: busy 10:00–10:05 #765`),
    // The R9.5 timeline track: the name and #E, no state word.
    row(`${FULL} 10:00–10:05 #765 Shape`),
    // An article spanning two Runners in different states.
    row(`claude-1 busy #12 Shape 0:03 ${FULL} idle`),
    row(`${FULL} idle`),
    // A later element with no state word is never the judged row.
    row(`${FULL} 24h #765`),
  ];
  deepEqual(idleRow(rows, runner, 765), { index: 3, matched: true, misses: [], by: 'full' });
});

test('slot rows count only when no row names the full name', () => {
  deepEqual(idleRow([row('claude-3 · runnervm0j63q-eaa idle')], runner, 765), {
    index: 0,
    matched: true,
    misses: [],
    by: 'slot',
  });
  // A slot row later in the document does not win over the full-name row.
  const rows = [row(`${FULL} busy #765 Shape 1:00`), row('claude-3 idle')];
  deepEqual(idleRow(rows, runner, 765), {
    index: 0,
    matched: false,
    misses: ['state busy, not idle', 'holds #765'],
    by: 'full',
  });
  equal(idleRow([row('claude-30 idle')], runner, 765).index, -1);
});

test('no row naming the Runner is a miss that says so', () => {
  deepEqual(idleRow([row('claude-1 idle'), row('Legend idle busy offline')], runner, 765), {
    index: -1,
    matched: false,
    misses: [`no row names Runner ${FULL} (or slot claude-3) with one state word`],
    by: undefined,
  });
});

test('a judge read records its start, end, row and verdict; a thrown read counts as not seen and keeps its message', async () => {
  let t = T0;
  const now = () => (t += 500);
  const ok = await judgeIdleRows(async () => [row('claude-3 idle')], runner, 765, now);
  deepEqual(ok, {
    startedAt: T0 + 500,
    endedAt: T0 + 1000,
    row: 'claude-3 idle',
    by: 'slot',
    matched: true,
    misses: [],
  });
  const thrown = await judgeIdleRows(
    async () => {
      throw new Error('Target page closed');
    },
    runner,
    765,
    now,
  );
  deepEqual(thrown, { startedAt: T0 + 1500, endedAt: T0 + 2000, matched: false, misses: [], error: 'Target page closed' });
});

test('the window start is the Job end when known, else the cancel; the Job end comes from the cancelled run', () => {
  deepEqual(idleStart(T0 + 5000, T0), { at: T0 + 5000, from: 'job end' });
  deepEqual(idleStart(undefined, T0), { at: T0, from: 'cancel' });
  const run: ERun = {
    issue: 765,
    runs: [
      { id: 8, status: 'completed', conclusion: 'success', job: job('2026-11-29T09:00:00Z') },
      { id: 9, status: 'completed', conclusion: 'cancelled', job: job('2026-11-29T10:01:00Z') },
      { id: 10, status: 'in_progress', conclusion: null, job: job(null) },
    ],
  };
  equal(jobEndOf(run, 9), Date.parse('2026-11-29T10:01:00Z'));
  equal(jobEndOf(run, 10), undefined);
  equal(jobEndOf(run, 11), undefined);
  equal(jobEndOf({ issue: 765, runs: [], error: 'HTTP 502' }, 9), undefined);
});

function job(completed: string | null) {
  return { status: completed ? 'completed' : 'in_progress', conclusion: null, runner_name: FULL, started_at: '2026-11-29T09:59:00Z', completed_at: completed };
}

/** A fake clock that each read and sleep advance, and a read that turns idle at `idleAt`. */
function fakeWait(idleAt: number, readMs = 200) {
  let t = T0;
  const reads: IdleRead[] = [];
  return {
    reads,
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    read: async () => {
      t += readMs;
      return [row(t >= idleAt ? 'claude-3 idle' : 'claude-3 busy #765 Shape 1:00')];
    },
    at: () => t,
  };
}

test('idleWithin passes within the cancel window, timed from the cancel', async () => {
  const f = fakeWait(T0 + 30_000);
  const w = await idleWithin({ ...f, runner, n: 765, cancelAt: T0, windowMs: 90_000, everyMs: 1000 });
  equal(w.start.from, 'cancel');
  equal(w.start.at, T0);
  equal(w.ms !== undefined && w.ms >= 30_000 && w.ms < 32_000, true);
  equal(f.reads.at(-1)?.matched, true);
});

test('idleWithin re-times a missed window from a Job end known at the first deadline', async () => {
  const f = fakeWait(T0 + 150_000);
  let asked = 0;
  const w = await idleWithin({
    ...f,
    runner,
    n: 765,
    cancelAt: T0,
    windowMs: 90_000,
    everyMs: 1000,
    jobEnd: async () => {
      asked++;
      return T0 + 80_000;
    },
  });
  equal(asked, 1);
  deepEqual(w.start, { at: T0 + 80_000, from: 'job end' });
  equal(w.deadlineAt, T0 + 170_000);
  equal(w.ms !== undefined && w.ms >= 70_000 && w.ms < 72_000, true);
});

test('idleWithin keeps the cancel as the start when the Job end is not known, and asks once', async () => {
  const f = fakeWait(Infinity);
  let asked = 0;
  const w = await idleWithin({
    ...f,
    runner,
    n: 765,
    cancelAt: T0,
    windowMs: 90_000,
    everyMs: 1000,
    jobEnd: async () => {
      asked++;
      return undefined;
    },
  });
  equal(asked, 1);
  equal(w.ms, undefined);
  deepEqual(w.start, { at: T0, from: 'cancel' });
  equal(w.deadlineAt, T0 + 90_000);
  equal(f.at() > T0 + 90_000 && f.at() < T0 + 92_000, true);
  equal(w.waitedMs, f.at() - T0);
});

test('a Job end before the cancel adds no wait; a late one is bounded by two windows', async () => {
  const early = fakeWait(Infinity);
  const e = await idleWithin({ ...early, runner, n: 765, cancelAt: T0, windowMs: 90_000, everyMs: 1000, jobEnd: async () => T0 - 5000 });
  equal(e.ms, undefined);
  deepEqual(e.start, { at: T0 - 5000, from: 'job end' });
  equal(early.at() < T0 + 92_000, true);

  // A Job end is never later than the moment it is read, so the wait stays within two windows plus one read.
  const late = fakeWait(Infinity);
  const l = await idleWithin({ ...late, runner, n: 765, cancelAt: T0, windowMs: 90_000, everyMs: 1000, jobEnd: async () => late.at() });
  equal(l.ms, undefined);
  equal(l.start.from, 'job end');
  equal(late.at() <= T0 + 2 * 90_000 + 2 * 1200, true);
});

test('idleWithin without jobEnd is a fixed window labelled by its start', async () => {
  const f = fakeWait(Infinity);
  const w = await idleWithin({ ...f, runner, n: 765, cancelAt: T0, from: 'refresh', windowMs: 15_000, everyMs: 1000 });
  equal(w.ms, undefined);
  deepEqual(w.start, { at: T0, from: 'refresh' });
  equal(f.at() < T0 + 17_000, true);
});

const cancelled: ERun = {
  issue: 765,
  runs: [{ id: 9, status: 'completed', conclusion: 'cancelled', job: job('2026-11-29T10:00:04Z') }],
};

function missed(over: Partial<Parameters<typeof runnerIdleMissed>[0]> = {}) {
  const wait: IdleWait = { start: { at: T0 + 4000, from: 'job end' }, deadlineAt: T0 + 94_000, waitedMs: 95_000 };
  const reads: IdleRead[] = [
    { startedAt: T0 + 1000, endedAt: T0 + 1200, row: `${FULL} busy #765 Shape 1:00`, by: 'full', matched: false, misses: ['state busy, not idle', 'holds #765'] },
    { startedAt: T0 + 2000, endedAt: T0 + 2300, matched: false, misses: [`no row names Runner ${FULL} (or slot claude-3) with one state word`] },
    { startedAt: T0 + 3000, endedAt: T0 + 3100, matched: false, misses: [], error: 'Target page closed' },
  ];
  return runnerIdleMissed({
    issue: 765,
    runner,
    busyRow: 'claude-3 · runnervm0j63q-eaa busy #765 Shape 0:12',
    wait,
    windowMs: 90_000,
    cancelAt: T0,
    reads,
    last: { at: T0 + 99_000, rows: [row(`${FULL} busy #765 Shape 1:30`), row('claude-1 idle'), row(`${FULL} 10:00 #765`)] },
    runId: 9,
    run: cancelled,
    runReadAt: T0 + 99_500,
    ...over,
  });
}

test('the failure names the Runner, the busy row, the window, each read, the rows and E’s Job end and run', () => {
  const text = missed();
  match(text, /^not seen idle; /);
  match(text, new RegExp(`Runner ${FULL} \\(slot claude-3\\); the last judged row named it by its full name`));
  match(text, /the busy check's row: "claude-3 · runnervm0j63q-eaa busy #765 Shape 0:12"/);
  match(
    text,
    /window 90 s from the job end at 2026-11-29T10:00:04\.000Z; cancel requested at 2026-11-29T10:00:00\.000Z; waited 95 s from the job end/,
  );
  match(text, /idle-check reads: 3 read\(s\): \[1\] -3\.0–-2\.8 s after the job end "runnervm\S+ busy #765 Shape 1:00" \(misses: state busy, not idle, holds #765\)/);
  match(text, /\[2\] -2\.0–-1\.7 s after the job end \(misses: no row names Runner \S+ \(or slot claude-3\) with one state word\)/);
  match(text, /\[3\] -1\.0–-0\.9 s after the job end \(failed: Target page closed\)/);
  match(text, /Runner view at the check: 3 element\(s\), 3 distinct row\(s\): \[1\] \(the row the check judged\) "runnervm\S+ busy #765 Shape 1:30" \(state busy, Issue #765, names the Runner: full\)/);
  match(text, /\[2\] "claude-1 idle" \(state idle, Issue none, names the Runner: no\)/);
  match(text, /\[3\] "runnervm\S+ 10:00 #765" \(state none, Issue #765, names the Runner: full\)/);
  match(text, /E's Job end \(run 9\): job completed_at 2026-11-29T10:00:04\.000Z/);
  match(text, /E's run: run 9 completed \(cancelled\) at 2026-11-29T10:00:04\.000Z/);
  doesNotMatch(text, /refreshed by/);
});

test('the failure says when no row named the Runner, the Job end was not recorded, or the document was reloaded', () => {
  const none = missed({
    reads: [{ startedAt: T0, endedAt: T0 + 100, matched: false, misses: ['x'] }],
    last: { at: T0, rows: [row('claude-1 idle')] },
    busyRow: undefined,
    run: { issue: 765, runs: [{ id: 9, status: 'in_progress', conclusion: null, job: job(null) }] },
    wait: { start: { at: T0, from: 'cancel' }, deadlineAt: T0 + 90_000, waitedMs: 91_000 },
  });
  match(none, /no read found a row naming it with one state word/);
  match(none, /the busy check's row: none recorded/);
  match(none, /window 90 s from the cancel at 2026-11-29T10:00:00\.000Z/);
  match(none, /; no row names Runner \S+ \(or slot claude-3\) with one state word/);
  match(none, /E's Job end \(run 9\): not recorded by 2026-11-29T10:01:39\.500Z/);
  match(none, /E's run: run 9 still in_progress at the deadline/);
  match(missed({ reloaded: true }), /^the idle row was seen but the Runner view's document was reloaded; /);
  match(missed({ last: { at: T0, rows: undefined, error: 'Target closed' } }), /Runner view at the check: could not be read \(Target closed\)/);
  match(missed({ last: { at: T0, rows: [], excerpt: 'nothing here' } }), /no Runner row \(0 elements matched [^)]+\); view text: "nothing here"/);
});

test('the failure names a manual refresh and its start', () => {
  const text = missed({
    wait: { start: { at: T0 + 70_000, from: 'refresh' }, deadlineAt: T0 + 85_000, waitedMs: 16_000 },
    windowMs: 15_000,
    refresh: { method: 'fresh view', at: T0 + 70_000, start: { at: T0 + 4000, from: 'job end' } },
  });
  match(
    text,
    /refreshed by fresh view at 2026-11-29T10:01:10\.000Z, 66 s after the job end at 2026-11-29T10:00:04\.000Z/,
  );
  match(text, /window 15 s from the refresh at 2026-11-29T10:01:10\.000Z/);
});

test('the failure caps the rows and the reads it lists', () => {
  const many = Array.from({ length: RUNNER_ROWS_MAX + 3 }, (_, i) => row(`claude-${i + 10} idle`));
  const reads: IdleRead[] = Array.from({ length: RUNNER_ROWS_MAX + 2 }, (_, i) => ({
    startedAt: T0 + i * 1000,
    endedAt: T0 + i * 1000 + 100,
    matched: false,
    misses: ['state busy, not idle'],
  }));
  const text = missed({ last: { at: T0, rows: many }, reads });
  match(text, new RegExp(`\\[${RUNNER_ROWS_MAX}\\] "claude-${RUNNER_ROWS_MAX + 9} idle"`));
  match(text, / … and 3 more; no row names Runner/);
  match(text, new RegExp(`idle-check reads: ${RUNNER_ROWS_MAX + 2} read\\(s\\): 2 earlier read\\(s\\) not listed … \\[3\\] `));
  doesNotMatch(text, /idle-check reads: [^;]*\[2\] /);
});
