// The work the owner's Worker still has, as runner-add-setup names it when that work keeps it from
// running `station add --jobs auto` (Proposal R5.43, R1.14).
import { redact } from '../lib/check.ts';
import { errorLine, workerOfOwner } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { jobListOf } from './status-job-checks.ts';
import type { ListedJob } from './status-job-checks.ts';

const given = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** One listed job; a `verify` job can have neither an Issue nor a commit, and only a running one has a host. */
function jobLine(j: ListedJob): string {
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
 * The counts of queued and running jobs of the Worker of `owner` in one `status --json` read, and
 * each job it lists. A list that is missing or incomplete is said to be so, never shown as no jobs.
 */
export function workerWork(read: { stdout: string; status: HostStatus }, owner: string): string {
  const worker = workerOfOwner(read.status, owner);
  if (!worker)
    return redact([`status lists no Worker of ${owner}, so its jobs are not known`, ...ownerlessErrors(read.status)].join('; '));
  // The parsed Workers keep the printed order; one shared Worker is listed once for each installation.
  const printed = (JSON.parse(read.stdout) as { nibfin: { workers: Record<string, unknown>[] } }).nibfin.workers;
  const raw = printed[read.status.workers.indexOf(worker)] as Record<string, unknown>;
  const { jobs, list, notList, jobsError } = jobListOf(raw);
  const { queue, queueError, statusError } = worker;
  const unnamed = Array.isArray(raw.jobs) ? raw.jobs.length - jobs.length : 0;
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
