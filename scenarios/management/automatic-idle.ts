// The work the owner's Worker still has: which of it runner-add-setup leaves out before it runs
// `station add --jobs auto`, and how it is named when it keeps that command from running, or keeps
// the sandboxes from being quiet for dashboard-updates (Proposal R5.43, R1.14).
import { redact } from '../lib/check.ts';
import { errorLine, workerOfOwner } from '../lib/host-status.ts';
import type { HostJob, HostStatus } from '../lib/host-status.ts';
import { jobListOf } from './status-job-checks.ts';
import type { ListedJob } from './status-job-checks.ts';

const given = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** One listed job; a `verify` job can have neither an Issue nor a commit, and only a running one has a host. */
export function jobLine(j: ListedJob): string {
  const sha = given(j.raw.sha);
  const subject = j.issue !== undefined ? `${j.repo}#${j.issue}` : sha === undefined ? j.repo : `${j.repo} at commit ${sha}`;
  return [
    [given(j.raw.state), j.stage, 'job of', subject].filter(Boolean).join(' '),
    ...(j.host === undefined ? [] : [`on ${j.host}`]),
    ...(j.reason === undefined ? [] : [j.reason]),
  ].join(', ');
}

/**
 * Why `status` may list no Worker of the owner: an entry it could not tie to an owner carries the
 * error, such as unreadable connection keys or installations that could not be listed. The jobs of
 * such an entry are not named, because they can be another installation's.
 */
function ownerlessErrors(status: HostStatus): string[] {
  return status.workers
    .filter((w) => w.owner === undefined)
    .flatMap((w) => {
      const errors = [w.queueError, w.statusError, w.reposError].filter((e) => e !== undefined).map(errorLine);
      return errors.length ? [`the Worker entry ${w.url} names no owner and reports ${[...new Set(errors)].join(', ')}`] : [];
    });
}

/**
 * The parsed entry of the Worker of `owner` with the job list of the entry as printed, and the number
 * of its items that name no Repository and stage; undefined when status lists none.
 */
export function ownerEntry(read: { stdout: string; status: HostStatus }, owner: string) {
  const worker = workerOfOwner(read.status, owner);
  if (!worker) return undefined;
  // The parsed Workers keep the printed order; one shared Worker is listed once for each installation.
  const printed = (JSON.parse(read.stdout) as { nibfin: { workers: Record<string, unknown>[] } }).nibfin.workers;
  const raw = printed[read.status.workers.indexOf(worker)] as Record<string, unknown>;
  const list = jobListOf(raw);
  const unnamed = Array.isArray(raw.jobs) ? raw.jobs.length - list.jobs.length : 0;
  return { worker, unnamed, ...list };
}

/**
 * The counts of queued and running jobs of the Worker of `owner` in one `status --json` read, and
 * each job it lists. A list that is missing or incomplete is said to be so, never shown as no jobs.
 */
export function workerWork(read: { stdout: string; status: HostStatus }, owner: string): string {
  const entry = ownerEntry(read, owner);
  if (!entry)
    return redact([`status lists no Worker of ${owner}, so its jobs are not known`, ...ownerlessErrors(read.status)].join('; '));
  const { worker, unnamed, jobs, list, notList, jobsError } = entry;
  const { queue, queueError, statusError } = worker;
  const total = queue ? queue.queued + queue.running : undefined;
  const parts = [
    queue
      ? `the Worker of ${owner} counts ${queue.queued} queued and ${queue.running} running job(s)`
      : `the counts of the Worker of ${owner} are not known: ${queueError ? errorLine(queueError) : 'status prints no queue and no queueError'}`,
  ];
  if (statusError) parts.push(`status reports ${errorLine(statusError)}`);
  if (notList !== undefined) parts.push(`status gives no job list: its jobs field is not a list but of type ${notList}`);
  else if (list === 'absent') parts.push('status gives no job list (no jobs field)');
  else parts.push(`listed: ${jobs.map(jobLine).join('; ') || 'no job'}`);
  if (unnamed > 0) parts.push(`${unnamed} item(s) of the job list name no Repository and stage`);
  if (jobsError !== undefined) parts.push(`status left entries out of the list: ${jobsError}`);
  if (list !== 'absent' && total !== undefined && jobs.length < total)
    parts.push(`the list names ${jobs.length} of the ${total} counted job(s)`);
  return redact(parts.join('; '));
}

const isCode = (v: unknown, code: string): boolean => typeof v === 'string' && v.toUpperCase() === code;

/** Whether two jobs are of one Issue, or of one commit, or both of a Repository's verification line. */
const sameSubject = (a: ListedJob, b: ListedJob): boolean =>
  a.repo.toLowerCase() === b.repo.toLowerCase() && a.issue === b.issue && (a.issue !== undefined || given(a.raw.sha) === given(b.raw.sha));

/**
 * The name of this machine's host and every job the Worker of `owner` counts, or undefined whenever
 * the list is not known to name each counted job, so that a missing list is never taken as no jobs.
 * Undefined too when the Worker counts none.
 */
function countedList(read: { stdout: string; status: HostStatus }, owner: string): { local: string; jobs: ListedJob[] } | undefined {
  const local = read.status.nibfinHost?.name;
  const entry = ownerEntry(read, owner);
  if (local === undefined || !entry?.worker.queue) return undefined;
  const { unnamed, jobs, list, jobsError } = entry;
  const total = entry.worker.queue.queued + entry.worker.queue.running;
  // A `jobs` value that is not a list reads as `absent`.
  if (list === 'absent' || jobsError !== undefined || unnamed > 0 || total === 0 || jobs.length !== total) return undefined;
  return { local, jobs };
}

/** Whether a job is running for a host other than this machine's (`local`) that is offline. */
const heldElsewhere = (j: ListedJob, local: string): boolean =>
  j.raw.state === 'running' && j.host !== undefined && j.host !== local && j.raw.online === false && isCode(j.raw.waiting, 'HOST_OFFLINE');

/** Whether a job is queued behind one of `ahead` that has the same subject. */
const queuedBehind = (j: ListedJob, ahead: ListedJob[]): boolean =>
  j.raw.state === 'queued' && isCode(j.raw.waiting, 'EARLIER_JOB') && ahead.some((h) => sameSubject(h, j));

/**
 * Whether a listed job is the Worker's entry for a job this machine's host (`local`) holds for a
 * deleted Issue (`deleted`). The Worker keeps it as running until the host reports it done.
 */
export const deletedJobEntry = (j: ListedJob, local: string | undefined, deleted: HostJob[]): boolean =>
  j.raw.state === 'running' &&
  local !== undefined &&
  j.host === local &&
  deleted.some((d) => d.repo.toLowerCase() === j.repo.toLowerCase() && d.issue === j.issue && d.stage === j.stage);

/**
 * The jobs of the Worker of `owner` when none of the work it counts can be expected to end during a
 * wait: each job is running for a host other than this machine's nibfin-host that is offline, or is
 * queued behind such a job of the same subject. The Worker keeps that work until its offline limit
 * (Proposal R4.23). Undefined for any other work, and whenever the list is not known to name every
 * counted job. Listed jobs that `uncounted` matches are left out of the judgement and of the result,
 * after the list was checked against the counts.
 */
export function heldForOfflineHosts(
  read: { stdout: string; status: HostStatus },
  owner: string,
  uncounted: (job: ListedJob) => boolean = () => false,
): ListedJob[] | undefined {
  const all = countedList(read, owner);
  if (!all) return undefined;
  const counted = all.jobs.filter((j) => !uncounted(j));
  const held = counted.filter((j) => heldElsewhere(j, all.local));
  return held.length && counted.every((j) => held.includes(j) || queuedBehind(j, held)) ? counted : undefined;
}

/** A job that cannot run on this station: its host is offline, or its Issue is deleted. */
export interface LeftoverJob {
  job: ListedJob;
  why: 'offline' | 'deleted';
}

/**
 * Every job of the Worker of `owner`, with why it is left out, when none of the work it counts can
 * run on this station: each job is running for another, offline host, or is the entry of a job this
 * station holds for a deleted Issue (`deleted`), or is queued behind one of those. Undefined when
 * any counted job is something else, and whenever the list is not known to name every counted job.
 */
export function leftoverWork(
  read: { stdout: string; status: HostStatus },
  owner: string,
  deleted: HostJob[],
): LeftoverJob[] | undefined {
  const all = countedList(read, owner);
  if (!all) return undefined;
  const offline = all.jobs.filter((j) => heldElsewhere(j, all.local));
  const gone = all.jobs.filter((j) => deletedJobEntry(j, all.local, deleted));
  const left: LeftoverJob[] = [];
  for (const job of all.jobs) {
    if (offline.includes(job) || queuedBehind(job, offline)) left.push({ job, why: 'offline' });
    else if (gone.includes(job) || queuedBehind(job, gone)) left.push({ job, why: 'deleted' });
    else return undefined;
  }
  return left;
}

/** Why the wait ends on the jobs `heldForOfflineHosts` returned: each job, how long the Worker keeps it, and what to do. */
export function heldWork(jobs: ListedJob[], owner: string): string {
  return redact(
    `the Worker of ${owner} has only work held for an offline host: ${jobs.map(jobLine).join('; ')}; ` +
      'the Worker keeps work held for an offline host until the offline limit (R4.23; offlineRequeueMinutes, default 60 minutes, R7.14), ' +
      'and a queued job of the same Issue, commit or verification line waits behind it, so waiting here cannot end it; ' +
      'run again once that host reconnects or the Worker has taken the work back',
  );
}
