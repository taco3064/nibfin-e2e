// live-page's judgement of the Capacity area (Proposal R9.57, R9.11), which the Live page does not
// show while it waits for current data. The reads of the area are supplied; their values are made up.
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import type { RunnerRow } from '../../scenarios/dashboard/runner-checks.ts';
import { capacityJudge } from '../../scenarios/site/live-capacity.ts';
import type { CapacityRead } from '../../scenarios/site/live-capacity.ts';
import { pageProblems } from '../../scenarios/site/live-runners.ts';
import { NIBFIN_REPOS } from '../../scenarios/site/live-page.ts';

const job = { provider: 'claude', repo: 'taco3064/nibfin-core', issue: 891, title: 'Show the grid', stage: 'deliver' };
const snapshot = (total: number, busy: number) => ({
  event: 'snapshot',
  result: { runners: { shared: { total, busy }, jobs: busy ? [job] : [], queued: 0, running: busy } },
});
const row = (text: string): RunnerRow => ({ text, stage: '' });
const card = row('Job 1 Busy taco3064/nibfin-core#891 Show the grid Stage: deliver (claude)');
const shown = (...rows: RunnerRow[]): CapacityRead => ({ state: 'shown', rows });
const hidden: CapacityRead = { state: 'hidden' };

/** A judge whose reads are `reads` in turn, the last one repeating. */
function judge(data: unknown, reads: CapacityRead[]) {
  let n = 0;
  return capacityJudge(async () => reads[Math.min(n++, reads.length - 1)] as CapacityRead, () => data, { tryMs: 40, everyMs: 5 });
}

test('a hidden area is not judged, and once shown it is', async () => {
  const j = judge(snapshot(2, 1), [hidden, hidden, shown(card, row('Job 2 Idle'))]);
  await j.attempt();
  deepEqual(j.result(), {
    gridMatched: false,
    gridMiss: 'the Capacity area stayed hidden while the page waited for current data',
    judged: undefined,
  });
  await j.finish();
  equal(j.result().gridMatched, true);
  deepEqual(j.result().judged, { waiting: [], shown: 1 });
});

test('a station with no cells is not matched while hidden', async () => {
  const j = judge(snapshot(0, 0), [hidden]);
  await j.attempt();
  await j.finish();
  equal(j.result().gridMatched, false);
  match(j.result().gridMiss ?? '', /stayed hidden/);
});

test('an area hidden at first still fails a wrong grid and a busy job without its facts once shown', async () => {
  const j = judge(snapshot(2, 1), [hidden, hidden, hidden, shown(row('Job 1 Busy'))]);
  await j.attempt();
  await j.finish();
  const { gridMatched, gridMiss, judged } = j.result();
  equal(gridMatched, false);
  equal(gridMiss, 'the page shows 1 cell(s), 1 busy; the data has 2, 1 busy');
  match(pageProblems(judged ?? { waiting: [], shown: 0 }, NIBFIN_REPOS).join(), /#891 "Show the grid": .*lacks the/);
});

test('a try that ends hidden keeps no busy-cell verdict, so a later try judges the job', async () => {
  let area: CapacityRead = shown(row('Job 1 Busy'), row('Job 2 Idle'));
  let reads = 0;
  // The grid takes the first two reads; the area is hidden after the busy try's first two.
  const j = capacityJudge(async () => (++reads > 4 ? hidden : area), () => snapshot(2, 1), { tryMs: 40, everyMs: 5 });
  await j.attempt();
  equal(j.result().gridMatched, true);
  equal(j.result().judged, undefined);
  area = shown(card, row('Job 2 Idle'));
  reads = 0;
  await j.attempt();
  deepEqual(j.result().judged, { waiting: [], shown: 1 });
});

test('an area hidden again keeps what it lacked when last shown', async () => {
  const j = judge(snapshot(2, 0), [shown(row('Job 1 Idle')), shown(row('Job 1 Idle')), hidden]);
  await j.attempt();
  await j.finish();
  match(j.result().gridMiss ?? '', /hidden again .*when last shown, the page shows 1 cell/);
});

test('a missing region still fails', async () => {
  const j = judge(snapshot(0, 0), [{ state: 'missing' }]);
  await j.finish();
  equal(j.result().gridMiss, 'the Live page has no Capacity region');
});
