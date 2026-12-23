// Pure judgement of what the public Live page says about the Owner's station: the data of a snapshot
// message and the page's grid of one cell per concurrent job (Proposal R9.57), and the cards of busy
// cells (Proposal R9.11). No browser, no network. The data's field names follow the `status --json`
// schema (Proposal R9.45).
import { PRODUCTION_WORKER_ORIGIN } from '../lib/worker-live.ts';
import { liveWorkNames, normalText } from '../dashboard/checks.ts';
import { issueRef, slotRows } from '../dashboard/runner-checks.ts';
import type { RunnerRow } from '../dashboard/runner-checks.ts';

const OWNER = 'taco3064';

/** One entry of `result.runners.jobs`, with only the facts it really gives. */
export interface LiveJob {
  provider?: string;
  repo?: string;
  issue?: number;
  sha?: string;
  title?: string;
  /** Set when the entry has no title (null or no key), as against one that is blank or not a string. */
  titleAbsent?: boolean;
  stage?: string;
}

export interface LiveRunners {
  /** The station's concurrent jobs; a number that is no non-negative integer is absent. */
  shared?: { total?: number; busy?: number };
  /** Whether `shared` is missing or null, given as something other than an object, or an object. */
  sharedForm: 'absent' | 'malformed' | 'object';
  /** Empty when `jobs` is absent or not a list. */
  jobs: LiveJob[];
  /** Whether `jobs` is missing or null, given as something other than a list, or a list. */
  jobsList: 'absent' | 'malformed' | 'list';
  queued?: number;
  running?: number;
  /** Which of `queued` and `running` are missing (null or no key), as against given but invalid. */
  countsAbsent: { queued: boolean; running: boolean };
}

type Obj = Record<string, unknown>;
const object = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const count = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined);
const filled = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

function liveJob(entry: unknown): LiveJob {
  const o = object(entry) ?? {};
  return {
    provider: filled(o.provider),
    repo: filled(o.repo),
    issue: count(o.issue) || undefined,
    sha: filled(o.sha),
    title: filled(o.title),
    titleAbsent: o.title === undefined || o.title === null,
    stage: filled(o.stage),
  };
}

/** The station data of a snapshot message, or undefined when it has no `result.runners`. */
export function liveRunners(snapshot: unknown): LiveRunners | undefined {
  const runners = object(object(object(snapshot)?.result)?.runners);
  if (!runners) return undefined;
  const { jobs } = runners;
  const shared = object(runners.shared);
  return {
    shared: shared && { total: count(shared.total), busy: count(shared.busy) },
    sharedForm: shared ? 'object' : runners.shared === undefined || runners.shared === null ? 'absent' : 'malformed',
    jobs: Array.isArray(jobs) ? jobs.map(liveJob) : [],
    jobsList: Array.isArray(jobs) ? 'list' : jobs === undefined || jobs === null ? 'absent' : 'malformed',
    queued: count(runners.queued),
    running: count(runners.running),
    countsAbsent: {
      queued: runners.queued === undefined || runners.queued === null,
      running: runners.running === undefined || runners.running === null,
    },
  };
}

/**
 * The cells of the station: one for each concurrent job, `busy` of them busy. `busy` may be above
 * `total` after a host lowers its count, so no more cells are busy than there are. Undefined when
 * either count is missing.
 */
export function cells(r: LiveRunners | undefined): { total: number; busy: number } | undefined {
  const { total, busy } = r?.shared ?? {};
  return total === undefined || busy === undefined ? undefined : { total, busy: Math.min(busy, total) };
}

/** A job of a commit names no Issue, so it is not judged for an Issue number or title. */
const ofCommit = (job: LiveJob) => job.issue === undefined && job.sha !== undefined;

/** The facts the data of a job lacks (Proposal R9.57). */
function lacking(job: LiveJob): string[] {
  const out: string[] = [];
  if (!job.repo) out.push('Repository');
  if (!ofCommit(job)) {
    if (job.issue === undefined) out.push('Issue number');
    if (!job.title) out.push('Issue title');
  }
  if (!job.stage) out.push('stage');
  return out;
}

const bareRepo = (repo: string) => repo.replace(/^github\.com\//i, '');

/**
 * A job as a failure may name it. Failures are published, so the Repository, Issue number and title
 * are given only for the Repositories in `allowed`, which belong to the Owner.
 */
export function jobName(job: LiveJob, allowed: string[]): string {
  const repo = job.repo === undefined ? undefined : bareRepo(job.repo);
  if (repo === undefined || !allowed.some((name) => repo === `${OWNER}/${name}`)) return 'a job of another Repository';
  if (ofCommit(job)) return `a commit job of ${repo}`;
  const number = job.issue === undefined ? '' : `#${job.issue}`;
  return `the job of ${repo}${number}${job.title ? ` "${job.title}"` : ''}`;
}

/** What busy cells without their jobs have, by the state of `runners.jobs`. */
function listed(r: LiveRunners): string {
  if (r.jobsList === 'absent') return 'no job list (runners.jobs is absent)';
  if (r.jobsList === 'malformed') return 'no job list (runners.jobs is not a list)';
  return r.jobs.length ? `${r.jobs.length} jobs entry(s)` : 'an empty job list';
}

/** What the station data of one snapshot lacks. */
export interface DataProblems {
  /** What is a failure of the data by itself. */
  problems: string[];
  /**
   * What a snapshot lacks that an older build of the Worker may not send: the station's concurrent
   * jobs, the queued and running counts, any job list for its busy cells, or a job's Issue title. Judged
   * only after the Worker's build is placed against the latest image.
   */
  unlisted: string[];
}

/**
 * What the station data of one snapshot lacks (Proposal R9.57): the concurrent jobs and how many are
 * busy, the queued and running counts, and a job for each busy cell. `busy` above `total`, or more
 * `jobs` entries than busy cells, is no problem by itself: a host may lower its count while jobs still
 * run. The per-provider `slots` are not judged: each provider repeats the station's shared count. A job
 * without its Issue title is listed apart from its other missing facts, in `unlisted`; a title that is
 * blank or not a string is a problem like them.
 */
export function dataProblems(snapshot: unknown, allowed: string[]): DataProblems {
  const r = liveRunners(snapshot);
  if (!r) return { problems: ['the station data (result.runners) is missing'], unlisted: [] };
  const out: string[] = [];
  const unlisted: string[] = [];
  if (r.sharedForm === 'absent') unlisted.push("the station's concurrent jobs (runners.shared) are missing");
  else if (r.sharedForm === 'malformed') out.push("the station's concurrent jobs (runners.shared) are not an object");
  else
    for (const key of ['total', 'busy'] as const)
      if (r.shared?.[key] === undefined) out.push(`runners.shared has no ${key} that is a non-negative integer`);
  for (const key of ['queued', 'running'] as const) {
    if (r[key] !== undefined) continue;
    if (r.countsAbsent[key]) unlisted.push(`the number of ${key} jobs (runners.${key}) is missing`);
    else out.push(`the number of ${key} jobs (runners.${key}) is no non-negative integer`);
  }
  if (r.jobsList === 'malformed') out.push('runners.jobs is not a list');
  const grid = cells(r);
  if (grid && r.jobs.length < grid.busy)
    (r.jobsList === 'absent' ? unlisted : out).push(
      `${grid.busy} busy cell(s) and ${listed(r)}, so the Repository, Issue number, Issue title and stage of a busy cell are missing`,
    );
  for (const job of r.jobs) {
    let missing = lacking(job);
    if (job.titleAbsent && missing.includes('Issue title')) {
      unlisted.push(`${jobName(job, allowed)} lacks its Issue title`);
      missing = missing.filter((fact) => fact !== 'Issue title');
    }
    if (missing.length) out.push(`${jobName(job, allowed)} lacks its ${missing.join(', ')}`);
  }
  return { problems: out, unlisted };
}

/**
 * Judges what an older Worker build may not send, given where the production Worker stands against
 * the latest image. A Worker that is behind, or not deployed yet, is run state (`runState`): production
 * is deployed only after the gate passes (Proposal R8.39) and `upgrade` never deploys it (R5.93), so
 * R9.57 is not judged for it; otherwise each is a failure. Both name the facts of the placement.
 */
export function judgeUnlisted(
  unlisted: string[],
  place: { runState: boolean; text: string },
  worker: 'production' | 'staging' = 'production',
): { problems: string[]; notReached: string[] } {
  const seen = [...new Set(unlisted)];
  if (!seen.length) return { problems: [], notReached: [] };
  if (!place.runState) return { problems: seen.map((s) => `${s}; ${place.text}`), notReached: [] };
  return {
    problems: [],
    notReached: [
      `R9.57 not judged: the ${worker} Worker is behind the latest image or not deployed yet, so its Live data lacks part of what R9.57 asks (run state, Proposal R5.93, R8.39): ${place.text}; observed ${seen.join('; ')}`,
    ],
  };
}

/**
 * The station summary of a Worker's `GET /live`, wrapped as the snapshot form the page receives, so
 * the judgement of `result.runners` reads it unchanged. The `build` is not part of the summary.
 */
export function summarySnapshot(data: Record<string, unknown>): { result: { runners: Record<string, unknown> } } {
  const runners = { ...data };
  delete runners.build;
  return { result: { runners } };
}

/** Whether `/live` carries the station summary: the Worker adds it only with `hosts` (nibfin-core's liveSummaryOf). */
export const hasSummary = (data: Record<string, unknown>): boolean => data.hosts !== undefined && data.hosts !== null;

/**
 * The production Nibfin Worker's URL, the value `gh nibfin` carries built in (Proposal R2.11, R2.17).
 * Its old workers.dev URL still answers the same. It serves the Live page's data, and no Worker is
 * derived per owner.
 */
export const PRODUCTION_WORKER_URL: string = PRODUCTION_WORKER_ORIGIN;

/**
 * The jobs of a snapshot the page can be judged for: the page gives its busy cells the jobs in list
 * order, so these are the first as many as there are busy cells, less those that lack a fact.
 */
export function pageJobs(snapshot: unknown): LiveJob[] {
  const r = liveRunners(snapshot);
  const grid = cells(r);
  return r && grid ? r.jobs.slice(0, grid.busy).filter((j) => !lacking(j).length) : [];
}

/** The page text without the Issue titles and Repositories the Live data names, which say nothing of their own. */
export function withoutWork(text: string, messages: unknown[]): string {
  const spaced = (s: string) => s.replace(/\s+/g, ' ').trim();
  const names = [...new Set(messages.flatMap(liveWorkNames).map(spaced))].filter(Boolean);
  // The longest first, so a title that holds another one is taken out whole.
  return names.sort((a, b) => b.length - a.length).reduce((out, n) => out.split(n).join(' '), spaced(text));
}

/** What `gridMismatch` gives for data without the station's counts, which `dataProblems` reports. */
export const GRID_NOT_JUDGED = 'the grid was not judged: the data has no concurrent job counts';

/**
 * How the page's grid, read as the rows of its capacity region, differs from the cells of the snapshot
 * (Proposal R9.57), or undefined when they match. The snapshot's titles and Repositories are taken out
 * of each row first, so a title holding "idle" or "busy" is no state.
 */
export function gridMismatch(rows: RunnerRow[], snapshot: unknown): string | undefined {
  const grid = cells(liveRunners(snapshot));
  if (!grid) return GRID_NOT_JUDGED;
  const states = slotRows(rows.map((r) => ({ ...r, text: withoutWork(r.text, [snapshot]) }))).map((r) => r.state);
  const of = (state: string) => states.filter((s) => s === state).length;
  const busy = of('busy');
  const offline = of('offline');
  const shown = busy + of('idle') + offline;
  if (shown === grid.total && busy === grid.busy && !offline) return undefined;
  const also = offline ? `, ${offline} offline` : '';
  return `the page shows ${shown} cell(s), ${busy} busy${also}; the data has ${grid.total}, ${grid.busy} busy`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const spaced = (s: string) => normalText(s.replace(/-/g, ' '));

/** Whether `text`, already normalized, names the Repository as a whole name, with or without its owner. */
function namesRepo(text: string, repo: string): boolean {
  const parts = normalText(bareRepo(repo)).split('/');
  const name = parts.pop() ?? '';
  const owner = parts.length ? `(?:(?:github\\.com/)?${escapeRe(parts.join('/'))}/)?` : '';
  return new RegExp(`(?<![\\w./-])${owner}${escapeRe(name)}(?![\\w-]|\\.\\w)`).test(text);
}

/** Whether `text` names the stage as whole words, ignoring case and treating hyphens as spaces. */
const namesStage = (text: string, stage: string) =>
  new RegExp(`(?<![a-z0-9])${escapeRe(spaced(stage))}(?![a-z0-9])`).test(spaced(text));

/**
 * What the page lacks of one job's facts (Proposal R9.11), or undefined when one busy cell
 * shows them all. An Issue title may hold state words, stage words and `#N`, so it is looked for in
 * the whole row and taken out of the row before anything else is read from it.
 */
export function pageMissing(job: LiveJob, rows: RunnerRow[]): string | undefined {
  const title = ofCommit(job) || job.title === undefined ? '' : normalText(job.title);
  const untitled = rows.map((r) => {
    const text = normalText(r.text);
    return { ...r, text: title ? text.replace(title, ' ') : text };
  });
  let best: string[] | undefined;
  for (const row of slotRows(untitled)) {
    if (row.state !== 'busy') continue;
    const missing: string[] = [];
    if (job.repo === undefined || !namesRepo(row.text, job.repo)) missing.push('Repository');
    if (!ofCommit(job)) {
      if (job.issue === undefined || !issueRef(job.issue).test(row.text)) missing.push('Issue number');
      if (!title || !normalText(rows[row.at]?.text ?? '').includes(title)) missing.push('Issue title');
    }
    if (job.stage === undefined || !namesStage(row.stage || row.text, job.stage)) missing.push('stage');
    if (!missing.length) return undefined;
    if (!best || missing.length < best.length) best = missing;
  }
  return best ? `the busy cell with the most of its facts lacks the ${best.join(', ')}` : 'no busy cell was found';
}

const sameJob = (a: LiveJob, b: LiveJob) =>
  a.repo === b.repo && a.issue === b.issue && a.sha === b.sha && a.title === b.title && a.stage === b.stage;

/** The page check of one set of jobs while the page is polled. */
export interface PageWatch {
  /** Jobs the page has not shown yet, each with what the last read lacked. */
  waiting: { job: LiveJob; missing: string }[];
  /** How many jobs the page showed with all their facts. */
  shown: number;
}

export const watchJobs = (jobs: LiveJob[]): PageWatch => ({
  waiting: jobs.map((job) => ({ job, missing: 'the page was not read' })),
  shown: 0,
});

/**
 * One poll: `rows` as just read from the page, `latest` the latest snapshot read after them. A job the
 * rows show is done. One that left the data, took another stage or Issue, or can no longer be judged on
 * the page is dropped unjudged, because the Live data and the page change at any time. Jobs that arrive
 * during the poll are not added.
 */
export function pageStep(watch: PageWatch, rows: RunnerRow[], latest: unknown): PageWatch {
  const current = pageJobs(latest);
  let { shown } = watch;
  const waiting: PageWatch['waiting'] = [];
  for (const { job } of watch.waiting) {
    const missing = pageMissing(job, rows);
    if (missing === undefined) shown++;
    else if (current.some((c) => sameJob(c, job))) waiting.push({ job, missing });
  }
  return { waiting, shown };
}

/** The failures of a finished poll: every job still waiting. */
export const pageProblems = (watch: PageWatch, allowed: string[]) =>
  watch.waiting.map((w) => `${jobName(w.job, allowed)}: ${w.missing}`);

/**
 * The part of the result about the station: the latest counts, whether the page's grid matched them,
 * and whether a busy cell was seen and judged.
 */
export function runnerSummary(snapshots: unknown[], pageJudged: boolean, gridMatched: boolean): string {
  const latest = liveRunners(snapshots[snapshots.length - 1]);
  const grid = cells(latest);
  const busySeen = snapshots.some((s) => {
    const r = liveRunners(s);
    return r !== undefined && (r.jobs.length > 0 || (r.shared?.busy ?? 0) > 0);
  });
  const busy = pageJudged
    ? 'a busy cell was judged in the data and on the page'
    : busySeen
      ? 'a job was seen in the data, but the page was not judged for a busy cell, because no job both stayed long enough and was sure to have a cell'
      : 'no cell was busy while the scenario watched, so the busy part was not seen';
  const page = gridMatched ? "the page's grid matched the data" : "the page's grid was not matched";
  return `${grid?.total} concurrent job(s), ${grid?.busy} busy, ${latest?.queued} queued and ${latest?.running} running job(s); ${page}; ${busy}`;
}
