// The safeguard for work dashboard-updates' quiet-sandbox check left out because it cannot run on
// this station now (a job held for another, offline host, or for a deleted Issue, and jobs queued
// behind them). The Worker takes held work back after its offline limit and may hand it to this
// station (Proposal R4.23, R4.56), where it would be a Job no fixture owns. The Worker does not print
// how long is left, so instead this finds a local start of such a job afterwards, from the container
// log, nibfin-host's jobs and the Worker's list.
import { redact } from '../lib/check.ts';
import { containerHistory } from '../lib/containers.ts';
import type { JobContainer } from '../lib/containers.ts';
import { jobListProblem, readHostStatusOutput } from '../lib/host-status.ts';
import type { HostJob, HostStatus } from '../lib/host-status.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { deletedJobEntry, jobLine, LEFT_OUT, ownerEntry } from '../management/automatic-idle.ts';
import type { LeftoverJob } from '../management/automatic-idle.ts';
import type { ListedJob } from '../management/status-job-checks.ts';

/** The work the quiet check left out, and what was already known of this station then. */
export interface LeftoverWatch {
  /** The sandboxes' owner, whose Worker lists the jobs. */
  owner: string;
  /** Epoch milliseconds from which a local start counts: the read that ended the wait, less a minute for clock differences. */
  since: number;
  /** Each job left out, with why. */
  jobs: LeftoverJob[];
  /** The jobs nibfin-host already held for deleted Issues at that read; they are not starts. */
  held: HostJob[];
  /** Hides the repositories that are not the sandboxes, since the text can reach a public run log. */
  mask: (text: string) => string;
}

const given = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

interface Subject {
  repo: string;
  issue?: number;
  sha?: string;
}

const subjectOf = (j: ListedJob): Subject => ({ repo: j.repo, issue: j.issue, sha: given(j.raw.sha) });

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether two subjects are one Issue, or one commit, or both a Repository's verification line. */
const same = (a: Subject, b: Subject): boolean =>
  sameRepo(a.repo, b.repo) && a.issue === b.issue && (a.issue !== undefined || a.sha === b.sha);

/**
 * Every local trace of a started watched job, as text: a container started since `watch.since`, a job
 * nibfin-host lists that it did not already hold, or a Worker item running on this machine's host that
 * is not the entry of a deleted-Issue job already held. Empty when none shows.
 */
export function leftoverStarts(
  watch: LeftoverWatch,
  containers: JobContainer[],
  read: { stdout: string; status: HostStatus },
): string[] {
  const { status } = read;
  const local = status.nibfinHost?.name;
  const heldIds = new Set(watch.held.map((h) => h.id));
  const entry = ownerEntry(read, watch.owner);
  const out: string[] = [];
  for (const { job, why } of watch.jobs) {
    const subject = subjectOf(job);
    const traces: string[] = [];
    for (const c of containers)
      if (
        c.repo !== undefined &&
        c.startedAt !== undefined &&
        c.startedAt >= watch.since &&
        same(subject, { repo: c.repo, issue: c.issue, sha: subject.sha })
      )
        traces.push(`Job container ${c.container.slice(0, 12)} started on this station`);
    for (const h of status.nibfinHost?.jobs ?? [])
      if (!heldIds.has(h.id) && h.stage === job.stage && same(subject, { repo: h.repo, issue: h.issue, sha: subject.sha }))
        traces.push(`nibfin-host holds the ${h.stage} job ${h.id} (${h.state})`);
    for (const item of entry?.jobs ?? [])
      if (item.raw.state === 'running' && local !== undefined && item.host === local && same(subject, subjectOf(item)) && !deletedJobEntry(item, local, watch.held))
        traces.push(`the Worker lists a ${item.stage} job of it running on this station`);
    if (traces.length) out.push(`${jobLine(job)} (${LEFT_OUT[why]}): ${[...new Set(traces)].join(', ')}`);
  }
  return out;
}

/**
 * Reads the local sources and says which left-out jobs started on this station, or which source
 * could not be read, so that a start is never taken as not having happened; undefined when none
 * started. Reads nothing when the quiet check left no job out.
 */
export async function leftoverStarted(
  host: Pick<RunnerHost, 'exec' | 'ghNibfin'>,
  watch: LeftoverWatch,
): Promise<string | undefined> {
  if (!watch.jobs.length) return undefined;
  const unread: string[] = [];
  const containers: JobContainer[] = [];
  const repos = new Map(watch.jobs.map(({ job }) => [job.repo.toLowerCase(), job.repo]));
  for (const repo of repos.values())
    try {
      containers.push(...(await containerHistory(host.exec, repo, watch.since)));
    } catch (e) {
      unread.push(`the Job containers of ${repo} could not be read: ${(e as Error).message}`);
    }
  let read: Awaited<ReturnType<typeof readHostStatusOutput>> | undefined;
  try {
    read = await readHostStatusOutput(host.ghNibfin);
    const problem = jobListProblem(read.status);
    if (problem !== undefined) {
      unread.push(`nibfin-host's jobs could not be read: ${String(problem)}`);
      read = undefined;
    }
  } catch (e) {
    unread.push(`gh nibfin status could not be read: ${(e as Error).message}`);
  }
  let started: string[] = [];
  try {
    if (read) started = leftoverStarts(watch, containers, read);
  } catch (e) {
    unread.push(`the Worker's list could not be judged: ${(e as Error).message}`);
  }
  if (!started.length && !unread.length) return undefined;
  const parts = [
    ...(started.length ? [`started on this station: ${started.join('; ')}`] : []),
    ...(unread.length ? [`could not confirm that the other left-out work did not start: ${unread.join('; ')}`] : []),
  ];
  return watch.mask(redact(parts.join('; ')));
}
