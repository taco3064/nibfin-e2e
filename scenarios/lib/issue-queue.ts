// What the Worker's list of queued and running jobs says about some Issues: their own work there,
// whether the list can rule such work out, and the text a wait's reason gives (Proposal R1.14).
// The Worker's counts cover every Issue, commit and Repository, so a wait about some Issues
// judges the listed jobs and uses the counts only to tell whether the list is whole.
import { jobLine, ownerEntry } from '../management/automatic-idle.ts';
import type { ListedJob } from '../management/status-job-checks.ts';
import { hideOutput, hideRepos } from '../management/status-view-checks.ts';
import type { RepoNames } from '../management/status-view-checks.ts';
import { redact } from './check.ts';
import type { IssueJob, JobsRead } from './issue-jobs.ts';
import type { IssueRef } from './observer.ts';

export interface IssueQueue {
  /**
   * The listed queued and running jobs of the Issues, on any host. A running one that the read's jobs
   * already show as running or held is left out, because the caller judges it from those.
   */
  own: ListedJob[];
  /** Why the list cannot rule out further work of the Issues; absent when it can. */
  unknown?: string;
  /** The Issues' listed jobs, what could not be read and the Worker's other work, for a reason. */
  text: string;
}

/** The names a reason may show: of the repositories, only the two sandboxes, as reasons can reach a public run log. */
export function sandboxNames(sandboxes: { execution: string; peer: string }): RepoNames {
  return {
    owner: sandboxes.execution.split('/')[0] as string,
    nameable: new Set([sandboxes.execution, sandboxes.peer].map((r) => r.toLowerCase())),
    seen: new Set(),
  };
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Whether a listed entry is the Worker's own copy of a job the read shows as running or held. The
 * Worker keeps a job that nibfin-host holds listed as running until the host reports it done.
 */
const alreadyShown = (entry: ListedJob, jobs: IssueJob[]): boolean =>
  entry.raw.state === 'running' &&
  jobs.some(
    (j) =>
      j.state !== 'done' &&
      sameRepo(j.repo, entry.repo) &&
      j.issue === entry.issue &&
      j.stage === entry.stage &&
      j.host === entry.host,
  );

/**
 * Judges the Worker's list in one jobs read for `issues`. The data is judged as read; only the texts
 * are masked, with `names` collecting the repository names of the read so a caller can mask its own.
 */
export function issueQueue(
  read: Pick<JobsRead, 'jobs' | 'queueError' | 'worker'>,
  issues: IssueRef[],
  names: RepoNames,
): IssueQueue {
  hideOutput({ stdout: read.worker.stdout, stderr: '' }, names);
  const masked = (text: string) => hideRepos(redact(text), names);

  const entry = ownerEntry(read.worker, read.worker.owner);
  const listed = entry?.jobs ?? [];
  const ofIssues = (j: ListedJob) => issues.some((i) => sameRepo(i.repo, j.repo) && i.n === j.issue);
  const own = listed.filter((j) => ofIssues(j) && !alreadyShown(j, read.jobs));
  const others = listed.filter((j) => !ofIssues(j));

  const queue = entry?.worker.queue;
  const problems: string[] = [];
  if (!entry || !queue) problems.push(read.queueError ?? "the Worker's queue was not read");
  else {
    const total = queue.queued + queue.running;
    const counted = `the Worker counts ${queue.queued} queued and ${queue.running} running job(s)`;
    if (total > 0 && entry.notList !== undefined)
      problems.push(`${counted}, but the jobs field of status is not a list but of type ${entry.notList}`);
    else if (total > 0 && entry.list === 'absent') problems.push(`${counted}, but status gives no job list`);
    else if (listed.length < total) problems.push(`the job list names ${listed.length} of the ${total} job(s), as ${counted}`);
    if (entry.unnamed > 0) problems.push(`${entry.unnamed} item(s) of the job list name no Repository and stage`);
    if (problems.length && entry.jobsError !== undefined) problems.push(`status left entries out of the list: ${entry.jobsError}`);
  }
  const unknown = problems.length ? masked(problems.join('; ')) : undefined;

  const lines = (jobs: ListedJob[]) => jobs.map(jobLine).join('; ') || 'none listed';
  const text = [
    masked(`the fixtures' queued or running jobs in the Worker, beyond those nibfin-host runs or holds: ${lines(own)}`),
    ...(unknown === undefined ? [] : [`could not be read: ${unknown}`]),
    masked(`the Worker's other work: ${lines(others)}`),
  ].join('; ');

  return { own, ...(unknown === undefined ? {} : { unknown }), text };
}
