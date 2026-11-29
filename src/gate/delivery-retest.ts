import { E2E_REPO } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import { RETEST_TITLE_PREFIX, RETEST_WORKFLOW } from './retest.ts';

/**
 * Recognises a retest that a later delivery interrupted (Proposal R8.28). `e2e.yml` runs every
 * retest in one concurrency group that cancels the running retest when a newer delivery's retest
 * enters it, so a cancelled retest whose own run is followed by a later retest run was
 * interrupted by that delivery rather than failing.
 */

interface WorkflowRun {
  id?: number;
  display_title?: string;
  created_at?: string;
  html_url?: string;
}

/** A later delivery's retest run: its id, its GitHub link when given, and when it was created. */
export interface LaterRetest {
  id: number;
  htmlUrl?: string;
  createdAt: string;
}

const PER_PAGE = 100;

/** Whether a run is a retest, from its run name (`e2e · retest <repo>#<n>`). */
export function isRetestRun(run: { display_title?: string }): boolean {
  return typeof run.display_title === 'string' && run.display_title.startsWith(RETEST_TITLE_PREFIX);
}

/**
 * The earliest retest run of `e2e.yml`, other than `ownRunId`, created strictly after `since`, or
 * null when there is none. Under the concurrency group the first newer retest is the one that
 * cancelled the run started at `since`; later ones interrupted nothing of it. The choice does not
 * depend on the order GitHub lists runs in: every page is read, and ties go to the lowest id.
 * Other runs' titles are only compared, never returned, because they come from dispatch payloads.
 */
export async function laterRetest(gh: GitHub, ownRunId: string, since: string): Promise<LaterRetest | null> {
  const after = Date.parse(since);
  if (Number.isNaN(after)) throw new Error(`not a time: ${JSON.stringify(since)}`);
  const created = encodeURIComponent(`>=${since}`);
  let best: { id: number; htmlUrl?: string; createdAt: string; at: number } | null = null;
  for (let page = 1; ; page++) {
    const { data } = await gh.rest<{ workflow_runs?: WorkflowRun[] }>(
      'GET',
      `/repos/${E2E_REPO}/actions/workflows/${RETEST_WORKFLOW}/runs?event=repository_dispatch&created=${created}&per_page=${PER_PAGE}&page=${page}`,
    );
    const runs = data.workflow_runs;
    if (!Array.isArray(runs)) throw new Error(`GitHub GET ${RETEST_WORKFLOW} runs: expected workflow_runs`);
    for (const run of runs) {
      if (typeof run.id !== 'number' || String(run.id) === ownRunId || !isRetestRun(run)) continue;
      const at = typeof run.created_at === 'string' ? Date.parse(run.created_at) : NaN;
      if (Number.isNaN(at) || at <= after) continue;
      if (best && (best.at < at || (best.at === at && best.id <= run.id))) continue;
      best = { id: run.id, createdAt: run.created_at as string, at };
      if (typeof run.html_url === 'string') best.htmlUrl = run.html_url;
    }
    if (runs.length < PER_PAGE) break;
  }
  if (!best) return null;
  return best.htmlUrl === undefined
    ? { id: best.id, createdAt: best.createdAt }
    : { id: best.id, htmlUrl: best.htmlUrl, createdAt: best.createdAt };
}
