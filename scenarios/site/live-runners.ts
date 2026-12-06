// Pure judgement of what the public Live page says about Runners: the data of a snapshot message
// (Proposal R9.57) and the cards of busy Runners on the page (Proposal R9.11). No browser, no network.
// The data's field names follow the `status --json` schema (Proposal R9.45).
import { normalText } from '../dashboard/checks.ts';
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
  stage?: string;
}

/** One entry of `result.runners.slots`; a number that is no non-negative integer is absent. */
interface LiveSlot {
  provider?: string;
  total?: number;
  busy?: number;
}

export interface LiveRunners {
  /** Absent when `slots` is not a list. */
  slots?: LiveSlot[];
  /** Empty when `jobs` is absent or not a list. */
  jobs: LiveJob[];
  /** Whether `jobs` is missing or null, given as something other than a list, or a list. */
  jobsList: 'absent' | 'malformed' | 'list';
  queued?: number;
  running?: number;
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
    stage: filled(o.stage),
  };
}

/** The Runner data of a snapshot message, or undefined when it has no `result.runners`. */
export function liveRunners(snapshot: unknown): LiveRunners | undefined {
  const runners = object(object(object(snapshot)?.result)?.runners);
  if (!runners) return undefined;
  const { slots, jobs } = runners;
  return {
    slots: Array.isArray(slots)
      ? slots.map((entry) => {
          const o = object(entry) ?? {};
          return { provider: filled(o.provider), total: count(o.total), busy: count(o.busy) };
        })
      : undefined,
    jobs: Array.isArray(jobs) ? jobs.map(liveJob) : [],
    jobsList: Array.isArray(jobs) ? 'list' : jobs === undefined || jobs === null ? 'absent' : 'malformed',
    queued: count(runners.queued),
    running: count(runners.running),
  };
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

/** A provider name as a failure may quote it: only a short plain word. */
const providerName = (p: string | undefined) => (p && /^[\w-]{1,32}$/.test(p) ? p : 'a provider');

interface Provider {
  name: string | undefined;
  /** Whether every slot entry of the provider gives both numbers. */
  counted: boolean;
  total: number;
  busy: number;
  jobs: number;
}

/** The slot entries of each provider summed up, with the number of `jobs` entries that name it. */
function providers(r: LiveRunners): Provider[] {
  const out = new Map<string | undefined, Provider>();
  for (const s of r.slots ?? []) {
    const p = out.get(s.provider) ?? { name: s.provider, counted: true, total: 0, busy: 0, jobs: 0 };
    p.counted &&= s.total !== undefined && s.busy !== undefined;
    p.total += s.total ?? 0;
    p.busy += s.busy ?? 0;
    p.jobs = r.jobs.filter((j) => j.provider === s.provider).length;
    out.set(s.provider, p);
  }
  return [...out.values()];
}

/** What a busy slot without its job has, by the state of `runners.jobs`. */
function listed(r: LiveRunners, jobsOfProvider: number): string {
  if (r.jobsList === 'absent') return 'no job list (runners.jobs is absent)';
  if (r.jobsList === 'malformed') return 'no job list (runners.jobs is not a list)';
  return r.jobs.length ? `${jobsOfProvider} jobs entry(s)` : 'an empty job list';
}

/** What the Runner data of one snapshot lacks. */
export interface DataProblems {
  /** What is a failure of the data by itself. */
  problems: string[];
  /**
   * The busy slots of a snapshot that has no job list at all. An older build of the Worker may send
   * none, so these are judged only after the Worker's build is placed against the latest image.
   */
  unlisted: string[];
}

/**
 * What the Runner data of one snapshot lacks (Proposal R9.57). A slot entry gives `busy` of its
 * `total` slots as busy and the others as idle. More `jobs` entries than busy slots, or `busy` above
 * `total`, is no problem by itself: a host may stop declaring a provider while a job of it still runs.
 */
export function dataProblems(snapshot: unknown, allowed: string[]): DataProblems {
  const r = liveRunners(snapshot);
  if (!r) return { problems: ['the Runner data (result.runners) is missing'], unlisted: [] };
  const out: string[] = [];
  const unlisted: string[] = [];
  if (!r.slots) out.push('the list of Runner slots (runners.slots) is missing');
  for (const s of r.slots ?? [])
    for (const key of ['total', 'busy'] as const)
      if (s[key] === undefined)
        out.push(`a slot entry of ${providerName(s.provider)} has no ${key} that is a non-negative integer`);
  for (const key of ['queued', 'running'] as const)
    if (r[key] === undefined) out.push(`the number of ${key} jobs (runners.${key}) is missing or no non-negative integer`);
  if (r.jobsList === 'malformed') out.push('runners.jobs is not a list');
  for (const p of providers(r))
    if (p.jobs < p.busy)
      (r.jobsList === 'absent' ? unlisted : out).push(
        `${providerName(p.name)} has ${p.busy} busy slot(s) and ${listed(r, p.jobs)}, so the Repository, Issue number, Issue title and stage of a busy Runner are missing`,
      );
  for (const job of r.jobs) {
    const missing = lacking(job);
    if (missing.length) out.push(`${jobName(job, allowed)} lacks its ${missing.join(', ')}`);
  }
  return { problems: out, unlisted };
}

/**
 * Judges the busy slots that came without a job list, given where the Owner's Worker stands against
 * the latest image. A Worker shown to be behind is run state, so R9.57 is not judged for them
 * (Proposal R5.93); otherwise each is a failure. Both name the facts of the placement.
 */
export function judgeUnlisted(
  unlisted: string[],
  place: { behind: boolean; text: string },
): { problems: string[]; notReached: string[] } {
  const seen = [...new Set(unlisted)];
  if (!seen.length) return { problems: [], notReached: [] };
  if (!place.behind) return { problems: seen.map((s) => `${s}; ${place.text}`), notReached: [] };
  return {
    problems: [],
    notReached: [
      `R9.57 not judged: the Owner's Worker runs a build behind the latest image, so its Live data has no job list (run state, Proposal R5.93): ${place.text}; observed ${seen.join('; ')}`,
    ],
  };
}

/**
 * The URL of the Owner's Nibfin Worker, taken to share the workers.dev subdomain of the Worker the
 * Live page's socket goes to; undefined when the socket host is no `<name>.<subdomain>.workers.dev`.
 */
export function workerUrlOf(socketUrl: string, ownerId: number): string | undefined {
  if (!URL.canParse(socketUrl)) return undefined;
  const subdomain = /^[a-z0-9-]+\.([a-z0-9-]+)\.workers\.dev$/.exec(new URL(socketUrl).hostname)?.[1];
  return subdomain === undefined ? undefined : `https://nibfin-${ownerId}.${subdomain}.workers.dev`;
}

/**
 * The jobs of a snapshot the page can be judged for: those with all their facts whose provider has a
 * slot entry, no more busy slots than slots and no more `jobs` entries than busy slots. The page draws
 * one card per slot, so otherwise any job of that provider may be the one without a card.
 */
export function pageJobs(snapshot: unknown): LiveJob[] {
  const r = liveRunners(snapshot);
  if (!r) return [];
  const carded = new Set(
    providers(r)
      .filter((p) => p.name !== undefined && p.counted && p.busy <= p.total && p.jobs <= p.busy)
      .map((p) => p.name),
  );
  return r.jobs.filter((j) => carded.has(j.provider) && !lacking(j).length);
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
 * What the page lacks of one job's facts (Proposal R9.11), or undefined when one busy Runner row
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
  return best ? `the busy Runner row with the most of its facts lacks the ${best.join(', ')}` : 'no busy Runner row was found';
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

/** The part of the result about Runners: the latest counts, and whether a busy Runner was seen and judged. */
export function runnerSummary(snapshots: unknown[], pageJudged: boolean): string {
  const latest = liveRunners(snapshots[snapshots.length - 1]);
  const slots = (latest?.slots ?? []).reduce((sum, s) => sum + (s.total ?? 0), 0);
  const busySeen = snapshots.some((s) => {
    const r = liveRunners(s);
    return r !== undefined && (r.jobs.length > 0 || (r.slots ?? []).some((slot) => (slot.busy ?? 0) > 0));
  });
  const busy = pageJudged
    ? 'a busy Runner was judged in the data and on the page'
    : busySeen
      ? 'a job was seen in the data, but the page was not judged for a busy Runner, because no job both stayed long enough and was sure to have a card'
      : 'no Runner was busy while the scenario watched, so the busy part was not seen';
  return `${slots} Runner slot(s), ${latest?.queued} queued and ${latest?.running} running job(s); ${busy}`;
}
