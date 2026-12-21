// The Worker part of dashboard-updates' quiet-sandbox check, judged from one `gh nibfin status --json`
// read: whether the Worker of the sandboxes' owner still has work, and how that work is named.
import { errorLine, workerOfOwner } from '../lib/host-status.ts';
import type { HostJob, HostStatus } from '../lib/host-status.ts';
import { heldForOfflineHosts, heldWork, ownerEntry, workerWork } from '../management/automatic-idle.ts';
import type { ListedJob } from '../management/status-job-checks.ts';
import { hideOutput, hideRepos } from '../management/status-view-checks.ts';
import type { RepoNames } from '../management/status-view-checks.ts';

/**
 * The Worker's remaining work, with `held` set when waiting cannot end it, or why its queue could not
 * be read; undefined when it has no work.
 */
export type QuietWorker = { remaining: string; held: boolean } | { unread: string } | undefined;

/**
 * Judges the Worker's queued and running jobs on every host. The Worker keeps a job until its host
 * reports it done, so a job nibfin-host holds for a deleted Issue (`deleted`) stays listed as running
 * on this machine; that entry is not counted. A job list that is missing or shorter than the counts
 * is never taken as no jobs.
 */
export function quietWorker(
  read: { stdout: string; status: HostStatus },
  sandboxes: { execution: string; peer: string },
  deleted: HostJob[],
): QuietWorker {
  const owner = sandboxes.execution.split('/')[0] as string;
  // The text can reach a public run log, so of the repositories only the sandboxes are named. The
  // read is judged unmasked, because masked names of different repositories can be equal.
  const names: RepoNames = {
    owner,
    nameable: new Set([sandboxes.execution, sandboxes.peer].map((r) => r.toLowerCase())),
    seen: new Set(),
  };
  hideOutput({ stdout: read.stdout, stderr: '' }, names);
  const masked = (text: string) => hideRepos(text, names);

  const { status } = read;
  if (!workerOfOwner(status, owner)) {
    const error = status.error ?? status.hostError;
    return { unread: masked(error ? errorLine(error) : `status lists no Nibfin Worker of ${owner}`) };
  }
  const entry = ownerEntry(read, owner);
  if (!entry?.worker.queue) return { unread: masked(workerWork(read, owner)) };

  const local = status.nibfinHost?.name;
  const uncounted = (j: ListedJob) =>
    j.raw.state === 'running' &&
    local !== undefined &&
    j.host === local &&
    deleted.some((d) => d.repo.toLowerCase() === j.repo.toLowerCase() && d.issue === j.issue && d.stage === j.stage);
  const { queued, running } = entry.worker.queue;
  const items = entry.jobs.length + entry.unnamed;
  if (Math.max(queued + running, items) <= entry.jobs.filter(uncounted).length) return undefined;

  const held = heldForOfflineHosts(read, owner, uncounted);
  return { remaining: masked(held ? heldWork(held, owner) : workerWork(read, owner)), held: held !== undefined };
}
