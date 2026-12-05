import { DELIVERED_REPOS, E2E_REPO, PLUS_APP_LOGIN, REQUEST_LABEL, RUN_MARKER_LINE } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import type { PlanHistory } from '../plan-file.ts';
import { COVER_LABELS, coveredTitle, ORIGIN_LINE, SCENARIO_FAILED } from './file.ts';

/** How far back the failure history reaches. */
export const HISTORY_WINDOW_DAYS = 7;
/** A failure's weight halves every this many hours, so newer failures weigh more. */
export const HISTORY_HALF_LIFE_HOURS = 24;
/** Most pages of 100 one Issue listing reads; a listing still full after them fails the read. */
export const HISTORY_MAX_PAGES = 10;
/** Most pages of 100 comments read on one Issue. */
export const HISTORY_MAX_COMMENT_PAGES = 5;
/** Most comment pages one history read requests over every Issue. */
export const HISTORY_MAX_COMMENT_READS = 200;

const PER_PAGE = 100;
const HOUR_MS = 3_600_000;

interface Author {
  login?: string;
  type?: string;
}

interface ListedIssue {
  number: number;
  title?: string;
  html_url?: string;
  body?: string | null;
  created_at?: string;
  comments?: number;
  user?: Author | null;
  pull_request?: unknown;
}

interface ListedComment {
  body?: string | null;
  created_at?: string;
  user?: Author | null;
}

/** One filed failure: the scenario id, the run it was filed for, and when it was written. */
interface Entry {
  id: string;
  run: string;
  at: number;
}

export interface FailureHistory {
  history: Extract<PlanHistory, { window: unknown }>;
  /** Scenario ids of `Scenario failed` writes the registry does not know, sorted; they count nowhere. */
  ignored: string[];
}

/** Every page of one list call, `per_page=100`, failing once `maxPages` pages were all full. */
async function pages<T>(gh: GitHub, path: string, maxPages: number, onPage?: () => void): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= maxPages; page++) {
    onPage?.();
    const call = `${path}${sep}per_page=${PER_PAGE}&page=${page}`;
    const { data } = await gh.rest<T[]>('GET', call);
    if (!Array.isArray(data)) throw new Error(`GitHub GET ${call}: expected a list`);
    out.push(...data);
    if (data.length < PER_PAGE) return out;
  }
  throw new Error(`GitHub GET ${path}: more than ${maxPages} pages of ${PER_PAGE}; the failure history reads at most that many`);
}

/** The run id of a body or comment filed for a gate run, or undefined. */
const runOf = (body: string | null | undefined) => RUN_MARKER_LINE.exec(body ?? '')?.[1];

const timeOf = (iso: string | undefined) => (iso === undefined ? NaN : Date.parse(iso));

/**
 * Reads the gate's recent `Scenario failed: <id>` filings from GitHub (Proposal R8.20, R8.28):
 * every such `request` Issue created in this repository in the last `HISTORY_WINDOW_DAYS` days,
 * and every comment added in that window on such a request, or on a covering `scope` or `request`
 * Issue in `DELIVERED_REPOS` that was commented on instead of filing again. Only writes by the
 * Owner (the token's account) or by the Nibfin Plus App (its login on a `Bot` account, which only
 * an App has) count, since anyone can write to a public repository. They must also start with the
 * run marker, and each run counts once per scenario. A scenario's score sums `0.5 ^ (age / HISTORY_HALF_LIFE_HOURS)` over
 * its runs. The result depends only on GitHub state and `now`; any failed or bounded read throws
 * with a message that names the call.
 */
export async function readFailureHistory(gh: GitHub, scenarioIds: readonly string[], now: number): Promise<FailureHistory> {
  const startMs = now - HISTORY_WINDOW_DAYS * 24 * HOUR_MS;
  const start = new Date(startMs).toISOString();
  const { data: me } = await gh.rest<{ login?: string }>('GET', '/user');
  const owner = me?.login;
  if (!owner) throw new Error('GitHub GET /user returned no login');
  const counted = (u: Author | null | undefined) =>
    u?.login === owner || (u?.login === PLUS_APP_LOGIN && u.type === 'Bot');
  const inWindow = (iso: string | undefined) => timeOf(iso) >= startMs;

  // GitHub lists by update time; every Issue created or commented in the window was updated in it.
  const listed = new Map<string, { repo: string; label: string; issue: ListedIssue }>();
  for (const repo of DELIVERED_REPOS) {
    for (const label of COVER_LABELS) {
      const path = `/repos/${repo}/issues?state=all&labels=${label}&since=${encodeURIComponent(start)}`;
      for (const issue of await pages<ListedIssue>(gh, path, HISTORY_MAX_PAGES)) {
        if (issue.pull_request) continue;
        const key = issue.html_url ?? `${repo}#${issue.number}`;
        const known = listed.get(key);
        // An Issue with both labels counts as a `request` once.
        if (!known || label === REQUEST_LABEL) listed.set(key, { repo, label, issue });
      }
    }
  }

  const entries: Entry[] = [];
  let commentReads = 0;
  const countRead = () => {
    if (++commentReads > HISTORY_MAX_COMMENT_READS)
      throw new Error(
        `the failure history reads at most ${HISTORY_MAX_COMMENT_READS} comment pages (HISTORY_MAX_COMMENT_READS); more were needed`,
      );
  };
  for (const { repo, label, issue } of listed.values()) {
    const title = issue.title ?? '';
    const failedTitle = title.startsWith(SCENARIO_FAILED) ? title : undefined;
    if (failedTitle && repo === E2E_REPO && label === REQUEST_LABEL && counted(issue.user) && inWindow(issue.created_at)) {
      const run = runOf(issue.body);
      if (run !== undefined) entries.push({ id: failedTitle, run, at: timeOf(issue.created_at) });
    }
    const mayCover = (issue.body ?? '').split(/\r?\n/).some((line) => ORIGIN_LINE.test(line.trim()));
    if (!(issue.comments ?? 0) || (!failedTitle && !mayCover)) continue;
    const path = `/repos/${repo}/issues/${issue.number}/comments?since=${encodeURIComponent(start)}`;
    for (const c of await pages<ListedComment>(gh, path, HISTORY_MAX_COMMENT_PAGES, countRead)) {
      if (!counted(c.user) || !inWindow(c.created_at)) continue;
      const run = runOf(c.body);
      const covered = coveredTitle(c.body ?? '') ?? failedTitle;
      if (run !== undefined && covered !== undefined) entries.push({ id: covered, run, at: timeOf(c.created_at) });
    }
  }

  const known = new Set(scenarioIds);
  const ignored = new Set<string>();
  /** Per scenario id, the earliest time of each run that failed it. */
  const runs = new Map<string, Map<string, number>>();
  const allRuns = new Set<string>();
  for (const e of entries) {
    const id = e.id.slice(SCENARIO_FAILED.length);
    if (!known.has(id)) {
      ignored.add(id);
      continue;
    }
    const mine = runs.get(id) ?? new Map<string, number>();
    mine.set(e.run, Math.min(mine.get(e.run) ?? Infinity, e.at));
    runs.set(id, mine);
    allRuns.add(e.run);
  }
  const scenarios = [...runs.keys()].sort().map((id) => {
    const times = [...(runs.get(id) as Map<string, number>).values()];
    const sum = times.reduce((acc, t) => acc + 0.5 ** (Math.max(0, now - t) / (HISTORY_HALF_LIFE_HOURS * HOUR_MS)), 0);
    return [id, { failures: times.length, score: Math.round(sum * 1000) / 1000 }] as const;
  });
  return {
    // fromEntries defines each id as an own property, so an id such as "__proto__" stays data.
    history: { window: { runs: allRuns.size, since: start }, scenarios: Object.fromEntries(scenarios) },
    ignored: [...ignored].sort(),
  };
}
