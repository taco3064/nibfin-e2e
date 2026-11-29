import { E2E_REPO } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';

/** The workflow whose runs are the gate's retests; mirrors the file name in `.github/workflows/`. */
export const RETEST_WORKFLOW = 'e2e.yml';
/**
 * The start of the run name `e2e.yml` gives an `issue-delivered` dispatch (`e2e · retest <repo>#<n>`).
 * A run object does not carry the dispatch action, so this title is what tells a retest apart
 * from a `proposal-updated` run.
 */
export const RETEST_TITLE_PREFIX = 'e2e · retest ';

interface WorkflowRun {
  id?: number;
  status?: string;
  conclusion?: string | null;
  display_title?: string;
  html_url?: string;
  created_at?: string;
  run_started_at?: string;
}

const PER_PAGE = 100;

/** A retest run that was interrupted: cancelled, or not completed yet while a newer one runs. */
export interface InterruptedRun {
  id: number;
  url: string;
  /** When it was queued (see `queuedAt`). */
  queued: string;
}

export interface RetestHistory {
  /** When the newest completed, non-cancelled retest run was queued; null when there is none. */
  last: string | null;
  /** The retest runs after that one, other than the own run, newest first. */
  interrupted: InterruptedRun[];
}

/**
 * When a run was queued: the earlier of its `run_started_at` and `created_at`. Queued runs report
 * the queue time as their start, and a re-run attempt may move the start later, so the earlier
 * time never skips an Issue delivered while that run waited or ran; such Issues are retested
 * again instead.
 */
function queuedAt(run: WorkflowRun): string | null {
  const times = [run.run_started_at, run.created_at]
    .map((t) => (typeof t === 'string' ? Date.parse(t) : NaN))
    .filter((t) => !Number.isNaN(t));
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

/**
 * The retest runs of `e2e.yml` back to the newest completed, non-cancelled one (other than
 * `ownRunId`). Every retest run between the own run and that one was interrupted: retests share
 * a cancel-in-progress concurrency group, so a newer run cancels the one before it, which may not
 * have completed yet when the newer one looks. Runs listed before the own run are dropped. Pages
 * one at a time, newest first, without a status filter, and stops at the completed run, because
 * the run history only grows. A run without a usable time is skipped.
 */
export async function retestHistory(gh: GitHub, ownRunId?: string): Promise<RetestHistory> {
  const interrupted: InterruptedRun[] = [];
  for (let page = 1; ; page++) {
    const { data } = await gh.rest<{ workflow_runs?: WorkflowRun[] }>(
      'GET',
      `/repos/${E2E_REPO}/actions/workflows/${RETEST_WORKFLOW}/runs?event=repository_dispatch&per_page=${PER_PAGE}&page=${page}`,
    );
    const runs = data.workflow_runs;
    if (!Array.isArray(runs)) throw new Error(`GitHub GET ${RETEST_WORKFLOW} runs: expected workflow_runs`);
    for (const run of runs) {
      if (typeof run.display_title !== 'string' || !run.display_title.startsWith(RETEST_TITLE_PREFIX)) continue;
      if (ownRunId !== undefined && String(run.id) === ownRunId) {
        interrupted.length = 0;
        continue;
      }
      const queued = queuedAt(run);
      if (queued === null || typeof run.id !== 'number') continue;
      if (run.status === 'completed' && run.conclusion !== 'cancelled') return { last: queued, interrupted };
      const url =
        typeof run.html_url === 'string' && run.html_url.startsWith('https://')
          ? run.html_url
          : `https://github.com/${E2E_REPO}/actions/runs/${run.id}`;
      interrupted.push({ id: run.id, url, queued });
    }
    if (runs.length < PER_PAGE) return { last: null, interrupted };
  }
}

/** When the newest completed, non-cancelled retest run (other than `ownRunId`) was queued; null when there is none. */
export async function lastRetestStart(gh: GitHub, ownRunId?: string): Promise<string | null> {
  return (await retestHistory(gh, ownRunId)).last;
}
