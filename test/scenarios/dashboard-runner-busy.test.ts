// dashboard-updates' Runner-busy check (Proposal R9.23 Live, R9.5 after a refresh): its failure
// names each Runner row with what the harness took from it and which part missed, the Job
// container start with its labels and timing, and fixture E's run state (Proposal R1.14).
import { deepEqual, doesNotMatch, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import {
  busyRow,
  busyWithin,
  describeERun,
  judgedRunnerRow,
  judgeRunnerRows,
  parseJobStarts,
  readRunnerRow,
  RUNNER_ROWS_MAX,
  runnerBusyMissed,
} from '../../scenarios/dashboard/checks.ts';
import type { ContainerStart, ERun, JudgeRead, RunnerRow } from '../../scenarios/dashboard/checks.ts';

const T0 = Date.parse('2026-11-29T10:00:00Z');
const EXEC = 'taco3064/nibfin-e2e-sandbox';
const start: ContainerStart = {
  at: T0,
  name: 'nibfin-job-1',
  image: 'ghcr.io/taco3064/nibfin@sha256:aa',
  labels: { 'x.repo': EXEC, 'x.issue': '765', other: 'v' },
};
const inProgress: ERun = { issue: 765, runs: [{ id: 9, status: 'in_progress', conclusion: null }] };

const row = (text: string, stage = ''): RunnerRow => ({ text, stage });

test('a Runner row reading names each part of the busy check it missed, in order', () => {
  deepEqual(readRunnerRow(row('claude-1 · runnervm0 idle'), 765).misses, [
    'no #765',
    'no busy',
    'stage not Shape (read: none)',
    'no time',
  ]);
  deepEqual(readRunnerRow(row('claude-1 busy #765 Deliver 0:12', 'Deliver'), 765).misses, [
    'stage not Shape (read: "Deliver")',
  ]);
  deepEqual(readRunnerRow(row('claude-1 busy #765 Shape'), 765).misses, ['no time']);
  const ok = readRunnerRow(row('claude-1 busy #765 Shape 12 s'), 765);
  deepEqual(ok, { state: 'busy', refs: ['#765'], stage: 'Shape', time: '12 s', misses: [] });
  // `#7650` is not #765.
  deepEqual(readRunnerRow(row('claude-2 busy #7650 Shape 1:02'), 765).misses, ['no #765']);
});

test('the judged row is the last one with both #n and busy', () => {
  const rows = [row('busy #765 Shape 0:01'), row('idle #765'), row('busy #765 Scope 0:02')];
  equal(judgedRunnerRow(rows, 765), 2);
  equal(judgedRunnerRow([row('idle #765')], 765), -1);
});

test('the failure lists each distinct row with what was taken from it and marks the judged row', () => {
  const text = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0 + 1000,
    lastJudgedAt: T0 + 20_500,
    deadline: {
      at: T0 + 21_000,
      rows: [
        row('claude-1 · runnervm0j63q-eaa busy #765 Deliver 0:12', 'Deliver'),
        row('claude-1 · runnervm0j63q-eaa busy #765 Deliver 0:12', 'Deliver'),
        row('claude-2 · runnervm0j63q-eab idle'),
        row('Legend'),
      ],
    },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(text, /^not shown; /);
  match(text, /Runner view at the deadline: 4 element\(s\), 3 distinct row\(s\)/);
  match(
    text,
    /\[1\] \(the row the check judged\) "claude-1 · runnervm0j63q-eaa busy #765 Deliver 0:12" \(state busy, Issue #765, stage "Deliver", time 0:12; misses: stage not Shape \(read: "Deliver"\)\)/,
  );
  match(text, /\[2\] "claude-2 · runnervm0j63q-eab idle" \(state idle, Issue none, stage none, time none; misses: no #765, no busy/);
  // Rows without a state word come last.
  match(text, /\[3\] "Legend"/);
  equal(text.match(/the row the check judged/g)?.length, 1);
});

test('the failure bounds the rows it lists and gives the count and excerpt when there is none', () => {
  const many = Array.from({ length: RUNNER_ROWS_MAX + 3 }, (_, i) => row(`claude-${i} idle`));
  const bounded = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0,
    deadline: { at: T0 + 20_000, rows: many },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(bounded, new RegExp(`\\[${RUNNER_ROWS_MAX}\\] "claude-${RUNNER_ROWS_MAX - 1} idle"`));
  doesNotMatch(bounded, new RegExp(`\\[${RUNNER_ROWS_MAX + 1}\\]`));
  match(bounded, / … and 3 more; no row has both #765 and busy/);

  const empty = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0,
    deadline: { at: T0 + 20_000, rows: [], excerpt: 'claude-1 · runnervm0j63q-eaa Busy with nothing' },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(empty, /no Runner row \(0 elements matched li, \[role="row"\], \[role="listitem"\], article\); view text: "claude-1 · runnervm0j63q-eaa Busy with nothing"/);

  const unreadable = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0,
    deadline: { at: T0 + 20_000, rows: undefined, error: 'Target page closed' },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(unreadable, /Runner view at the deadline: could not be read \(Target page closed\)/);
});

test('parseJobStarts reads the event Attributes into labels, without image and name', () => {
  const ev = (attrs?: unknown) =>
    JSON.stringify({
      Status: 'start',
      Type: 'container',
      Image: 'ghcr.io/taco3064/nibfin@sha256:aa',
      Name: 'job1',
      time: 1,
      ...(attrs === undefined ? {} : { Attributes: attrs }),
    });
  const [withLabels, without, notObject] = parseJobStarts(
    [ev({ image: 'ghcr.io/taco3064/nibfin@sha256:aa', name: 'job1', 'a.repo': EXEC, 'a.issue': '765' }), ev(), ev('x')].join(
      '\n',
    ),
  );
  deepEqual(withLabels?.labels, { 'a.repo': EXEC, 'a.issue': '765' });
  deepEqual(without?.labels, {});
  deepEqual(notObject?.labels, {});
});

test('the failure names the container start, its labels by value and the time to each read', () => {
  const text = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0 + 1500,
    lastJudgedAt: T0 + 20_200,
    deadline: { at: T0 + 21_000, rows: [row('claude-1 idle')] },
    last: { at: T0 + 95_000, rows: [row('claude-1 idle')] },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(text, /Job container nibfin-job-1 started at 2026-11-29T10:00:00\.000Z; labels x\.repo=taco3064\/nibfin-e2e-sandbox, x\.issue=765(;|$)/);
  doesNotMatch(text, /other=v/);
  match(text, /reads after the Job start: first read \+1\.5 s, last judged read \+20\.2 s, deadline read \+21 s, check read \+95 s/);
  match(text, /Runner view at the check: /);

  const none = runnerBusyMissed({
    issue: 765,
    start: { ...start, labels: {} },
    execution: EXEC,
    firstReadAt: undefined,
    deadline: { at: T0 + 20_000, rows: [] },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(none, /the start event carried no labels/);
  match(none, /first read never/);

  const unrelated = runnerBusyMissed({
    issue: 765,
    start: { ...start, labels: { 'x.repo': 'someone/else', 'x.issue': '17650' } },
    execution: EXEC,
    firstReadAt: T0,
    deadline: { at: T0 + 20_000, rows: [] },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  });
  match(unrelated, /no label names taco3064\/nibfin-e2e-sandbox \/ #765 \(label keys: x\.repo, x\.issue\)/);
});

test("E's run reads as in progress at the deadline, completed before or after it, or not found", () => {
  const deadline = T0 + 20_000;
  match(describeERun(inProgress, deadline), /^run 9 still in_progress at the deadline; no self-hosted job$/);
  const done = (completed: string): ERun => ({
    issue: 765,
    runs: [
      {
        id: 9,
        status: 'completed',
        conclusion: 'success',
        job: {
          status: 'completed',
          conclusion: 'success',
          runner_name: 'claude-1',
          started_at: '2026-11-29T09:59:58Z',
          completed_at: completed,
        },
      },
    ],
  });
  match(
    describeERun(done('2026-11-29T10:00:15Z'), deadline),
    /completed \(success\) at 2026-11-29T10:00:15\.000Z, 5 s before the deadline; self-hosted job completed on claude-1/,
  );
  match(describeERun(done('2026-11-29T10:00:50Z'), deadline), /30 s after the deadline, so in progress at it/);
  equal(describeERun({ issue: 765, runs: [] }, deadline), 'no run titled #765 was found');
  match(describeERun({ issue: 765, runs: [], error: 'HTTP 502' }, deadline), /could not be read: HTTP 502/);
  match(
    runnerBusyMissed({
      issue: 765,
      start,
      execution: EXEC,
      firstReadAt: T0,
      deadline: { at: deadline, rows: [] },
      run: { issue: 765, runs: [] },
      deadlineAt: deadline,
    }),
    /E's run: no run titled #765 was found$/,
  );
});

test('a manual failure names how and when the view was refreshed; a Live reload is named', () => {
  const manual = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0 + 40_000,
    deadline: { at: T0 + 40_000, rows: [row('claude-1 idle')] },
    run: inProgress,
    deadlineAt: T0 + 40_000,
    refresh: { method: 'fresh view', atMs: 60_000, sinceStartMs: 39_000 },
  });
  match(manual, /^not shown; refreshed by fresh view at \+39 s after the Job start; Runner view at the deadline: /);

  const reloaded = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0,
    last: { at: T0 + 90_000, rows: [row('claude-1 busy #765 Shape 0:05')] },
    run: inProgress,
    deadlineAt: T0 + 20_000,
    reloaded: true,
  });
  match(reloaded, /^the busy row was seen but the Runner view's document was reloaded; Runner view at the check: .*matches/);
});

// ---- The busy judge on one fresh read per poll (R9.23, R9.5, R1.14) -------------

test('the busy judge takes the last row with #n and busy and judges it by the failure-text rules', () => {
  deepEqual(busyRow([row('busy #765 Shape 0:01'), row('busy #765 Deliver 0:02', 'Deliver')], 765), {
    index: 1,
    matched: false,
    misses: ['stage not Shape (read: "Deliver")'],
  });
  // Without an aria-current step the row's own text stands in for the stage.
  deepEqual(busyRow([row('claude-1 Busy taco3064/nibfin-e2e-sandbox#765 shape · for <1m')], 765), {
    index: 0,
    matched: true,
    misses: [],
  });
  deepEqual(busyRow([row('idle #765')], 765), { index: -1, matched: false, misses: ['no row has both #765 and busy'] });
});

/** A clock that only moves when the window sleeps or a read takes time. */
function fakeClock(at: number) {
  let t = at;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
}

test('a row completed late in the window is judged on that read and passes before the deadline', async () => {
  const clock = fakeClock(T0 + 2000);
  const shown = [
    [row('claude-1 busy #765 Shape')],
    [row('claude-1 busy #765 Scope 0:03', 'Scope')],
    [row('claude-1 busy #765 Shape 0:05', 'Shape')],
  ];
  let i = 0;
  const reads: JudgeRead[] = [];
  const ms = await busyWithin({
    read: async () => {
      clock.advance(50);
      return shown[Math.min(i++, shown.length - 1)] as RunnerRow[];
    },
    n: 765,
    ms: 18_000,
    everyMs: 1000,
    reads,
    now: clock.now,
    sleep: clock.sleep,
  });
  equal(ms, 2150);
  deepEqual(
    reads.map((r) => [r.startedAt - T0, r.endedAt - T0, r.matched]),
    [
      [2000, 2050, false],
      [3050, 3100, false],
      [4100, 4150, true],
    ],
  );
  deepEqual(reads[1]?.misses, ['stage not Shape (read: "Scope")']);
});

test('the window reads at least once, keeps polling after a thrown read and stops once its time passed', async () => {
  const clock = fakeClock(T0);
  const reads: JudgeRead[] = [];
  let i = 0;
  const ms = await busyWithin({
    read: async () => {
      if (i++ === 0) throw new Error('Execution context was destroyed');
      return [row('claude-1 idle')];
    },
    n: 765,
    ms: 2500,
    everyMs: 1000,
    reads,
    now: clock.now,
    sleep: clock.sleep,
  });
  equal(ms, undefined);
  equal(reads.length, 4);
  equal(reads[0]?.error, 'Execution context was destroyed');
  equal(reads[0]?.matched, false);
  equal(reads[1]?.row, undefined);
  const once = await busyWithin({
    read: async () => [],
    n: 765,
    ms: 0,
    everyMs: 1000,
    reads: [],
    now: clock.now,
    sleep: clock.sleep,
  });
  equal(once, undefined);
});

test('judgeRunnerRows never throws and records the read start and end', async () => {
  let t = T0 + 4000;
  const now = () => (t += 100);
  deepEqual(await judgeRunnerRows(async () => [row('busy #765 Shape 0:04')], 765, now), {
    startedAt: T0 + 4100,
    endedAt: T0 + 4200,
    row: 'busy #765 Shape 0:04',
    matched: true,
    misses: [],
  });
  deepEqual(
    await judgeRunnerRows(
      async () => {
        throw new Error('page closed');
      },
      765,
      now,
    ),
    { startedAt: T0 + 4300, endedAt: T0 + 4400, matched: false, misses: [], error: 'page closed' },
  );
});

test("the failure names each judge read's start and end after the Job start, the row it judged and its verdict", () => {
  const base = {
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0 + 2000,
    lastJudgedAt: T0 + 19_100,
    deadline: { at: T0 + 20_100, rows: [row('claude-1 busy #765 Shape 0:20')] },
    run: inProgress,
    deadlineAt: T0 + 20_000,
  };
  const text = runnerBusyMissed({
    ...base,
    judgeReads: [
      { startedAt: T0 + 2000, endedAt: T0 + 17_000, matched: false, misses: ['no row has both #765 and busy'] },
      { startedAt: T0 + 18_000, endedAt: T0 + 18_100, matched: false, misses: [], error: 'page closed' },
      { startedAt: T0 + 19_000, endedAt: T0 + 19_100, row: 'claude-1 busy #765 Shape', matched: false, misses: ['no time'] },
    ],
  });
  match(text, /busy-check reads: 3 read\(s\): \[1\] \+2\.0–\+17\.0 s after the Job start \(misses: no row has both #765 and busy\)/);
  match(text, /\[2\] \+18\.0–\+18\.1 s after the Job start \(failed: page closed\)/);
  match(text, /\[3\] \+19\.0–\+19\.1 s after the Job start "claude-1 busy #765 Shape" \(misses: no time\)/);
  // The deadline read and the existing read times stay.
  match(text, /Runner view at the deadline: 1 element\(s\)/);
  match(text, /first read \+2 s, last judged read \+19\.1 s, deadline read \+20\.1 s/);
  // Without judge reads the text is as before.
  doesNotMatch(runnerBusyMissed(base), /busy-check reads/);
});

test('the failure bounds the judge reads it lists to the latest ones and counts the earlier ones', () => {
  const judgeReads: JudgeRead[] = Array.from({ length: RUNNER_ROWS_MAX + 3 }, (_, i) => ({
    startedAt: T0 + i * 1000,
    endedAt: T0 + i * 1000 + 10,
    matched: false,
    misses: ['no row has both #765 and busy'],
  }));
  const text = runnerBusyMissed({
    issue: 765,
    start,
    execution: EXEC,
    firstReadAt: T0,
    run: inProgress,
    deadlineAt: T0 + 20_000,
    judgeReads,
  });
  match(text, new RegExp(`${RUNNER_ROWS_MAX + 3} read\\(s\\): 3 earlier read\\(s\\) not listed … \\[4\\] \\+3\\.0–`));
  doesNotMatch(text, /\[3\] \+2\.0/);
  match(text, new RegExp(`\\[${RUNNER_ROWS_MAX + 3}\\] \\+${RUNNER_ROWS_MAX + 2}\\.0–`));
});
