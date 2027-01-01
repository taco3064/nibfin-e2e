// The judgement of the Live page's Capacity area: its grid of one cell per concurrent job (Proposal
// R9.57) and the facts of a busy cell (R9.11). While the stored data is old, the page keeps the area's
// content but does not show it until a check answers, so it is judged only while it is shown. The
// page is read through supplied functions.
import type { Locator } from 'playwright-core';
import type { RunnerRow } from '../dashboard/runner-checks.ts';
import { until } from '../dashboard/github.ts';
import { readRunnerRows } from '../dashboard/support.ts';
import { inPage } from '../dashboard/visible-text.ts';
import type { ReadElement } from '../dashboard/visible-text.ts';
import { GRID_NOT_JUDGED, cells, gridMismatch, liveRunners, pageJobs, pageStep, watchJobs } from './live-runners.ts';
import type { PageWatch } from './live-runners.ts';

/** How long the page has to show the grid and a job of the latest data. */
const PAGE_JOB_MS = 10_000;

/** One read of the Capacity area. */
export type CapacityRead = { state: 'missing' } | { state: 'hidden' } | { state: 'shown'; rows: RunnerRow[] };

/**
 * Reads the Capacity region. It is hidden when an element in it has text of its own and takes up
 * room but is not visible; an element that is not displayed at all takes up none.
 */
export async function readCapacity(region: Locator): Promise<CapacityRead> {
  if (!(await region.count())) return { state: 'missing' };
  const hidden = await region.evaluateAll(
    inPage((els, _arg: null, read) =>
      (els as unknown as ReadElement[]).some((area) =>
        [area, ...Array.from(area.querySelectorAll('*'))].some(
          (el) => read.ownText(el) && el.getClientRects().length > 0 && !read.shown(el),
        ),
      ),
    ),
    null,
  );
  // Looked at before the rows: a hidden area reads as rows without text, which would match a station
  // with no cells.
  return hidden ? { state: 'hidden' } : { state: 'shown', rows: await readRunnerRows(region) };
}

const HIDDEN = 'the Capacity area stayed hidden while the page waited for current data';
const HIDDEN_AGAIN = 'the Capacity area was hidden again while the page waited for current data';

/**
 * Judges the Capacity area against the latest data, one try at a time, until the grid has matched
 * once and one try has judged the busy cells. Jobs and counts change at any time.
 */
export function capacityJudge(
  read: () => Promise<CapacityRead>,
  latest: () => unknown,
  { tryMs = PAGE_JOB_MS, everyMs = 1000 } = {},
) {
  let gridMatched = false;
  let gridMiss: string | undefined;
  /** What the last read of a shown or missing area lacked, kept for when it is hidden afterwards. */
  let shownMiss: string | undefined;
  let judged: PageWatch | undefined;

  const gridPending = () => !gridMatched && cells(liveRunners(latest())) !== undefined;
  const busyPending = () => !judged && pageJobs(latest()).length > 0;
  const hidden = () => (shownMiss === undefined ? HIDDEN : `${HIDDEN_AGAIN}; when last shown, ${shownMiss}`);

  const judgeGrid = async () => {
    if (!gridPending()) return;
    if ((await read()).state === 'hidden') {
      gridMiss = hidden();
      return;
    }
    const miss = await until(
      async () => {
        const area = await read();
        if (area.state === 'hidden') return hidden();
        // A missing region has no rows, which would match a station with no cells.
        const found = area.state === 'missing' ? 'the Live page has no Capacity region' : gridMismatch(area.rows, latest());
        if (found !== undefined && found !== GRID_NOT_JUDGED) shownMiss = found;
        return found;
      },
      (m) => m === undefined || m === GRID_NOT_JUDGED,
      tryMs,
      everyMs,
    );
    if (miss === undefined) gridMatched = true;
    else if (miss !== GRID_NOT_JUDGED) gridMiss = miss;
  };

  const judgeBusy = async () => {
    const jobs = pageJobs(latest());
    if (judged || !jobs.length || (await read()).state === 'hidden') return;
    let watch = watchJobs(jobs);
    let endedHidden = false;
    await until(
      async () => {
        const area = await read();
        endedHidden = area.state === 'hidden';
        // A hidden area says nothing about a job, so the watch is not stepped.
        if (area.state !== 'hidden') watch = pageStep(watch, area.state === 'shown' ? area.rows : [], latest());
        return watch;
      },
      (w) => !w.waiting.length,
      tryMs,
      everyMs,
    );
    // Jobs still waiting when the area went hidden are left to a later try.
    if (endedHidden && watch.waiting.length) return;
    if (watch.shown || watch.waiting.length) judged = watch;
  };

  const attempt = async () => {
    await judgeGrid();
    await judgeBusy();
  };

  return {
    attempt,
    /** The last try: waits up to one try's time for the area to be shown, then judges it. */
    async finish() {
      if (gridPending() || busyPending()) await until(read, (area) => area.state !== 'hidden', tryMs, everyMs);
      await attempt();
    },
    result: () => ({ gridMatched, gridMiss, judged }),
  };
}
