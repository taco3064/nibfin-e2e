// The judges of the jobs `view_person` and `view_repo` give with their Issues, for mcp-status:
// Proposal R14.37 (the Issues redone without being delivered), R14.39 (each Issue's next job) and
// R14.40 (only the newest finished job, successful `route` jobs left out, and in the person view only
// open blockers). The answer no
// longer lists every finished job, so past jobs come from the Worker's records of the last 24 hours,
// read once before and once after the view. Each returns its problems without a rule id.
import { isDeepStrictEqual } from 'node:util';
import { message } from '../lib/check.ts';
import { workerOfOwner, workerRecords } from '../lib/host-status.ts';
import type { HostStatus, WorkerRecord } from '../lib/host-status.ts';
import { newestRecords } from './newest-record.ts';
import { issuesOf } from './status-checks.ts';
import type { AnswerIssue, View } from './status-checks.ts';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const quote = (v: unknown): string => (v === undefined ? 'absent' : JSON.stringify(v).slice(0, 200));
const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/** One `gh nibfin status --json` read, or why it failed. */
export type StatusRead = HostStatus | string;

/** The reads taken immediately before and after one view call. */
export interface Around {
  before: StatusRead;
  after: StatusRead;
}

/** The records of the Worker of `repo`'s owner, or why they were not read; never taken for none. */
function recordsOf(read: StatusRead, repo: string): WorkerRecord[] | string {
  if (typeof read === 'string') return read;
  const owner = String(repo.split('/')[0]);
  const worker = workerOfOwner(read, owner);
  if (!worker) return `gh nibfin status --json lists no Nibfin Worker of ${owner}`;
  try {
    return workerRecords(read, worker);
  } catch (error) {
    return message(error);
  }
}

// The views give end times in milliseconds and `gh nibfin status --json` in whole seconds with the
// fraction dropped, so both are compared by the whole second.
const second = (at: unknown) => Math.floor(Date.parse(String(at)) / 1000);
const jobKey = (j: { stage?: unknown; result?: unknown; endedAt?: unknown }) =>
  `${String(j.stage)} ${String(j.result)} ${second(j.endedAt)}`;

/** The next job of an Issue's running and queued jobs, which come in arrival order. */
function nextJobOf(jobs: readonly Json[]): 'running' | 'queued' | 'waiting' | null {
  if (jobs.some((j) => j.state === 'running')) return 'running';
  if (!jobs[0]) return null;
  return jobs[0].waiting === 'NEXT_EVENT' ? 'queued' : 'waiting';
}

/**
 * The next job each listed Issue's summary entry must show, from the running and queued jobs of the
 * same answer, which come in arrival order (Proposal R14.39). `live` says whether any listed Issue
 * had such a job, so that more than the "no next job" case was exercised.
 */
export function nextJobProblems(answer: Json, view: View): { problems: string[]; live: boolean } {
  const problems: string[] = [];
  let live = false;
  const summary = isObject(answer.summary) ? objects(answer.summary.issues) : [];
  const issues = issuesOf(answer, view);
  if (issues.length && !Array.isArray(answer.liveJobs))
    return { problems: [`returns no liveJobs array: ${quote(answer.liveJobs)}`], live };
  for (const { repo, issue } of issues) {
    const name = `${repo}#${String(issue.number)}`;
    const jobs = objects(answer.liveJobs).filter((j) => same(j.repo, repo) && j.issue === issue.number);
    live ||= jobs.length > 0;
    const entry = summary.find((e) => e.number === issue.number && (view === 'RepoView' || same(e.repo, repo)));
    if (!entry) {
      problems.push(`has no summary.issues entry for ${name}, so no next job`);
      continue;
    }
    const expected = issue.jobsError !== undefined ? null : nextJobOf(jobs);
    if (entry.nextJob !== expected)
      problems.push(
        `gives ${name} nextJob ${quote(entry.nextJob)}, expected ${quote(expected)} from its liveJobs ` +
          quote(jobs.map((j) => ({ stage: j.stage, state: j.state, waiting: j.waiting }))) +
          (issue.jobsError === undefined ? '' : ` and jobsError ${quote(issue.jobsError)}`),
      );
  }
  return { problems, live };
}

export interface JobRecordJudged {
  /** The summary.repeated problems (Proposal R14.37). */
  repeated: string[];
  /** The one-finished-job and open-blocker problems (Proposal R14.40). */
  jobs: string[];
  notReached: string[];
  /** Issues of another owner whose records this station could not read. */
  left: string[];
}

/**
 * `jobs`, `blockedBy` and `summary.repeated` against the Worker's records. An answer that agrees with
 * either read is right; one that disagrees is a problem only when both reads hold the same records of
 * that Issue. `owner` is the sandboxes' owner, whose unread records leave a comparison not reached.
 */
export function jobRecordProblems(answer: Json, view: View, reads: Around, owner: string): JobRecordJudged {
  const out: JobRecordJudged = { repeated: [], jobs: [], notReached: [], left: [] };
  const issues = issuesOf(answer, view);
  const entries = isObject(answer.summary) ? answer.summary.repeated : undefined;
  if (!Array.isArray(entries)) out.repeated.push(`returns no summary.repeated array: ${quote(entries)}`);

  const delivered = ({ issue }: AnswerIssue) => Array.isArray(issue.labels) && issue.labels.some((l) => same(l, 'delivered'));
  const matched = new Map<AnswerIssue, Json>();
  (Array.isArray(entries) ? entries : []).forEach((entry: unknown, i) => {
    if (!isObject(entry)) {
      out.repeated.push(`has a summary.repeated entry ${i} that is not an object`);
      return;
    }
    const name = `summary.repeated entry ${String(entry.repo)}#${String(entry.number)}`;
    const found = issues.find((x) => same(entry.repo, x.repo) && x.issue.number === entry.number);
    if (!found || delivered(found)) {
      out.repeated.push(`has a ${name} for no listed Issue without delivered`);
    } else if (matched.has(found)) {
      out.repeated.push(`has a second ${name}`);
    } else {
      matched.set(found, entry);
      if (typeof entry.url !== 'string' || entry.url !== found.issue.url)
        out.repeated.push(`has a ${name} with url ${quote(entry.url)}, but the Issue's is ${quote(found.issue.url)}`);
    }
  });

  for (const item of issues) {
    const { repo, issue } = item;
    const name = `${repo}#${String(issue.number)}`;
    if (view === 'PersonView') {
      const closed = objects(issue.blockedBy).filter((b) => b.state !== 'OPEN');
      // A blocker's title is left out: it can belong to a private repository.
      const named = closed.map((b) => `${String(b.repo)}#${String(b.number)} ${String(b.state)}`);
      // Not cut: a repository name cut short would no longer be recognized and hidden.
      if (closed.length) out.jobs.push(`lists blockers that are not open in blockedBy of ${name}: ${JSON.stringify(named)}`);
    }
    const shown = objects(issue.jobs);
    if (shown.length > 1)
      out.jobs.push(`gives ${name} ${shown.length} finished jobs under jobs, expected at most one: ${quote(shown)}`);
    if (issue.jobsError !== undefined) {
      out.notReached.push(`${name}: its jobs were not compared with the records, as they were not read: ${quote(issue.jobsError)}`);
      continue;
    }

    const got = [reads.before, reads.after].map((r) => recordsOf(r, repo));
    const unread = got.find((r) => typeof r === 'string');
    if (unread !== undefined) {
      if (same(repo.split('/')[0], owner))
        out.notReached.push(`${name}: it was not compared with the Worker records: ${unread}`);
      else out.left.push(name);
      continue;
    }
    const [before, after] = (got as WorkerRecord[][]).map((records) =>
      records.filter((r) => same(r.repo, repo) && r.issue === issue.number),
    ) as [WorkerRecord[], WorkerRecord[]];
    const unchanged = isDeepStrictEqual(before.map(jobKey).sort(), after.map(jobKey).sort());
    const judge = (into: string[], what: string, disagrees: (records: WorkerRecord[]) => string | undefined) => {
      const problem = disagrees(before);
      if (problem === undefined || disagrees(after) === undefined) return;
      if (unchanged) into.push(problem);
      else out.notReached.push(`${name}: ${what} not judged, as its Worker records changed while the view was read`);
    };

    if (shown.length <= 1)
      judge(out.jobs, 'its finished job was', (records) => {
        // Records that ended in the same second cannot be told apart by their order.
        const accepted = newestRecords(records);
        const newest = () =>
          `the newest Worker record is ${quote(recordText(accepted[0]))}, with successful route jobs left out`;
        const job = shown[0];
        if (!job)
          return accepted.length ? `gives ${name} no finished job, but ${newest()}` : undefined;
        if (accepted.some((r) => jobKey(r) === jobKey(job))) return undefined;
        const given = `gives ${name} the finished job ${quote(recordText(job))}`;
        if (!accepted.length)
          return `${given}, but no Worker record counts as the newest finished job, with successful route jobs left out`;
        return `${given}, but ${newest()}`;
      });

    if (delivered(item) || !Array.isArray(entries)) continue;
    const entry = matched.get(item);
    judge(out.repeated, 'its repeated count was', (records) => {
      const done = records.filter((r) => r.stage === 'deliver' && r.result === 'success');
      if (done.length < 2)
        return entry && `has a summary.repeated entry for ${name}, which has ${done.length} successful Deliver record(s)`;
      if (!entry) return `has no summary.repeated entry for ${name}, which has ${done.length} successful Deliver records`;
      const wrong: string[] = [];
      if (entry.delivers !== done.length)
        wrong.push(`delivers ${quote(entry.delivers)}, but its records give ${done.length}`);
      const last = [...done].sort((a, b) => second(b.endedAt) - second(a.endedAt))[0] as WorkerRecord;
      // An absent or unreadable time parses to NaN, which equals nothing.
      if (second(entry.lastDeliverEndedAt) !== second(last.endedAt))
        wrong.push(`lastDeliverEndedAt ${quote(entry.lastDeliverEndedAt)}, but the newest such record ended at ${last.endedAt}`);
      return wrong.length ? `has a summary.repeated entry ${name} with ${wrong.join(' and ')}` : undefined;
    });
  }
  return out;
}

/** A job or record as a failure quotes it. */
const recordText = (j: { stage?: unknown; result?: unknown; endedAt?: unknown } | undefined) =>
  j && { stage: j.stage, result: j.result, endedAt: j.endedAt };
