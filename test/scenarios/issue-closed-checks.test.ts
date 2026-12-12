// What issue-closed-run judges of a run stopped because its Issue was closed (Proposal R9.76): the
// neutral stopped wording, the status lines of that run, the failed count and the "Failed" colour.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { runsTile } from '../../scenarios/dashboard/checks.ts';
import type { StripRead } from '../../scenarios/dashboard/checks.ts';
import {
  colourProblem,
  failedCount,
  shownProblem,
  stoppedStatusLines,
} from '../../scenarios/dashboard/issue-closed-checks.ts';

test('the stopped wording in either language, without failure or success wording, is the neutral stop', () => {
  for (const shown of [
    'shape, 已停止：Issue 已關閉, 12 Dec 2026',
    'Status: completed Conclusion: Stopped: Issue closed',
    'job shape Stopped because the Issue was closed on desk, 10:00 to 10:04',
  ])
    equal(shownProblem('the row', shown), undefined, shown);
});

test('failure or success wording, or a bare code, is quoted as a problem', () => {
  for (const [shown, why] of [
    ['shape failed: Stopped: Issue closed', /has failure wording; it shows "shape failed: Stopped: Issue closed"/],
    ['執行失敗，已停止：Issue 已關閉', /has failure wording/],
    ['error: Stopped: Issue closed', /has failure wording/],
    ['Success, Stopped: Issue closed', /has success wording/],
    ['job shape ISSUE_CLOSED on desk', /does not say the run stopped because its Issue was closed; it shows "job shape ISSUE_CLOSED on desk"/],
    ['Failed', /has failure wording and does not say/],
  ] as const)
    match(String(shownProblem('the row', shown)), why, shown);
});

const STATUS = [
  'o/exec',
  'registered: yes',
  'last job: o/exec#12 shape ISSUE_CLOSED on desk at 2026-12-12T10:04:00Z',
  '  #11 other fixture',
  '    job shape success on desk, a to b',
  '  #12 e2e hold: keep one Runner slot busy for 240 s',
  '    blocked by: o/exec#3 open',
  '    job route success on desk, a to b',
  '    job shape Stopped: Issue closed on desk, a to b',
  '  #13 another',
  '    job shape failure on desk, a to b',
  'nibfin-host: desk',
  '  job o/exec#14  shape  queued',
].join('\n');

test("only the shape job lines under the run's Issue and the last job line that names it are taken", () => {
  deepEqual(stoppedStatusLines(STATUS, 12), {
    jobs: ['job shape Stopped: Issue closed on desk, a to b'],
    last: 'last job: o/exec#12 shape ISSUE_CLOSED on desk at 2026-12-12T10:04:00Z',
  });
  deepEqual(stoppedStatusLines(STATUS, 13), { jobs: ['job shape failure on desk, a to b'] });
  deepEqual(stoppedStatusLines(STATUS, 1), { jobs: [] });
});

test("the last Issue's block ends before lines indented no deeper than its own line", () => {
  const text = ['  #12 mine', '    job route success on desk', 'nibfin-host: desk', '    job shape running'].join('\n');
  deepEqual(stoppedStatusLines(text, 12), { jobs: [] });
});

const ISSUE = 'o/exec#12';
const read = (issue: string, conclusions: string[], extra: Partial<StripRead> = {}): StripRead => ({
  issue,
  conclusions,
  ...extra,
});
const tile = (failed: number) => runsTile(`Runs 5 runs Succeeded 2 Failed ${failed} Running 0`);

test('a failed count that holds the stopped run is a problem, one without it is not', () => {
  const reads = [read('o/exec#1', ['failure', 'success']), read(ISSUE, ['success', 'stopped'])];
  deepEqual(failedCount(tile(1), reads, ISSUE, 0), {});
  match(String(failedCount(tile(2), reads, ISSUE, 0).problem), /shows 2 failed, .* hold 1 real failure\(s\)/);
  // Fewer than the run lists hold is dashboard-views' matter.
  deepEqual(failedCount(tile(0), reads, ISSUE, 0), {});
});

test('a row of the stopped run that reads as a failure is no real failure', () => {
  const reads = [read(ISSUE, ['failure', 'success'])];
  ok(failedCount(tile(1), reads, ISSUE, 1).problem);
  const other = [read('o/exec#1', ['failure'], { stoppedAsFailure: ['x'] }), read(ISSUE, [])];
  ok(failedCount(tile(1), other, ISSUE, 0).problem);
});

test('an unread tile, list or run Issue gives no verdict on the count', () => {
  match(String(failedCount(runsTile('Runs'), [read(ISSUE, [])], ISSUE, 0).unread), /shows no count/);
  match(String(failedCount(tile(0), [read('o/exec#1', [])], ISSUE, 0).unread), /do not include o\/exec#12/);
  const gap = [read(ISSUE, []), read('o/exec#1', [], { notRead: 'no Issue element on the page' })];
  const got = failedCount(tile(1), gap, ISSUE, 0);
  equal(got.problem, undefined);
  match(String(got.unread), /not every run list was read in full: o\/exec#1 \(no Issue element/);
  // With the count no higher than what was read, a gap changes nothing.
  deepEqual(failedCount(tile(0), gap, ISSUE, 0), {});
});

test('a colour of "Failed" is a problem, another colour is not', () => {
  equal(colourProblem('the bar', ['rgb(1, 1, 1)'], ['rgb(2, 2, 2)']), undefined);
  match(
    String(colourProblem('the bar', ['rgb(1, 1, 1)', 'rgb(2, 2, 2)'], ['rgb(2, 2, 2)'])),
    /^the bar has the colour .*"Failed" \(rgb\(2, 2, 2\)\)$/,
  );
});
