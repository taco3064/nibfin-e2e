// A fixture Issue's Nibfin jobs, from the interfaces nibfin-host and its Worker offer publicly
// (Proposal R8.14): the jobs and job records of `gh nibfin status --json`, the Job containers in
// Podman's event log, and the host log a job id names.
import { tail } from './check.ts';
import { containerHistory } from './containers.ts';
import type { JobContainer } from './containers.ts';
import { whoami } from './github.ts';
import { errorLine, jobListProblem, readHostStatusOutput, workerOfOwner, workerRecords } from './host-status.ts';
import type { HostStatus, WorkerRecord, WorkerStatus } from './host-status.ts';
import { hostContainer } from './runners.ts';
import type { RunnerHost } from './runners.ts';
import { tryExec } from './vm.ts';

/** One job of an Issue. A field no source gave is absent; nothing is filled in for it. */
export interface IssueJob {
  repo: string;
  issue: number;
  stage: string;
  /** `held`: nibfin-host keeps the job and `code` says why; `done`: the Worker has its record. */
  state: 'running' | 'held' | 'done';
  /** The Nibfin job id. Records carry none, so a finished job has one only while Podman still knows its container. */
  id?: string;
  provider?: string;
  host?: string;
  startedAt?: string;
  endedAt?: string;
  /** The record's result: `success` or a cause code. */
  result?: string;
  /** The container's exit code, only from its `died` event. */
  exitCode?: number;
  code?: string;
}

/** What can give a record its job id: a container of the event log or a job nibfin-host still lists. */
interface Candidate {
  id: string;
  repo?: string;
  issue?: number;
  stage?: string;
  provider?: string;
  from: number;
  to: number;
  exitCode?: number;
}

/** How long a record and a candidate ran at the same time; negative when they did not meet. */
const overlap = (r: WorkerRecord, c: Candidate) =>
  Math.min(Date.parse(r.endedAt), c.to) - Math.max(Date.parse(r.startedAt), c.from);

/** The Worker of `owner`, whose records and queue the readers use. */
export function workerFor(status: HostStatus, owner: string): WorkerStatus {
  const w = workerOfOwner(status, owner);
  if (w) return w;
  const why = status.error ?? status.hostError;
  throw new Error(`gh nibfin status --json lists no Nibfin Worker of ${owner}${why ? `: ${errorLine(why)}` : ''}`);
}

const byStart = (a: IssueJob, b: IssueJob) => Date.parse(a.startedAt ?? '') - Date.parse(b.startedAt ?? '');

/**
 * The finished jobs of every Issue that the Worker of `owner` has a record of, oldest first. A record
 * gets the id of the job of the same repository, Issue and stage whose time overlaps it most, each
 * used once; one Issue never has two jobs at once (Proposal R4.25), so an overlap is the same job.
 * Records that could not be read throw, so they are never taken for none. The list of nibfin-host's
 * jobs may be unreadable: it can only add an id Podman's event log does not give.
 */
export function finishedJobs(status: HostStatus, history: JobContainer[], owner: string): IssueJob[] {
  const w = workerFor(status, owner);
  const known = workerRecords(status, w);
  const listed = status.nibfinHost?.jobs ?? [];
  const candidates: Candidate[] = [];
  for (const c of history)
    if (c.job !== undefined)
      candidates.push({ ...c, id: c.job, from: c.startedAt ?? -Infinity, to: c.endedAt ?? Infinity });
  for (const j of listed)
    if (!candidates.some((c) => c.id === j.id)) candidates.push({ ...j, from: Date.parse(j.startedAt), to: Infinity });

  const records = known.filter((r): r is WorkerRecord & { issue: number } => r.issue !== undefined);
  const pairs = records
    .flatMap((r) =>
      candidates
        .filter((c) => c.repo === r.repo && c.issue === r.issue && c.stage === r.stage)
        .map((c) => ({ r, c, ms: overlap(r, c) })),
    )
    .filter((p) => p.ms >= 0)
    .sort((a, b) => b.ms - a.ms);
  const of = new Map<WorkerRecord, Candidate>();
  const used = new Set<string>();
  for (const { r, c } of pairs) {
    if (of.has(r) || used.has(c.id)) continue;
    of.set(r, c);
    used.add(c.id);
  }

  const out = records.map((r): IssueJob => {
    const c = of.get(r);
    return {
      repo: r.repo,
      issue: r.issue,
      stage: r.stage,
      state: 'done',
      host: r.host,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      result: r.result,
      ...(c ? { id: c.id } : {}),
      ...(c?.provider !== undefined ? { provider: c.provider } : {}),
      ...(c?.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    };
  });
  return out.sort(byStart);
}

/**
 * Every job of every Issue that nibfin-host or the Worker of `owner` knows, oldest first: the
 * `finishedJobs`, and those nibfin-host runs or holds. A job it still lists after its record was
 * written counts once, as `done`. Records or a job list that could not be read in full throw, so
 * they are never taken for none.
 */
export function issueJobs(status: HostStatus, history: JobContainer[], owner: string): IssueJob[] {
  const out = finishedJobs(status, history, owner);
  const problem = jobListProblem(status);
  if (problem !== undefined)
    throw new Error(`the running and held jobs of nibfin-host ${status.nibfinHost?.name ?? 'without a name'} could not be read from gh nibfin status --json: ${problem}`);
  const used = new Set(out.map((j) => j.id));
  for (const j of status.nibfinHost?.jobs ?? []) {
    if (j.issue === undefined || used.has(j.id)) continue;
    const c = history.find((x) => x.job === j.id);
    out.push({
      repo: j.repo,
      issue: j.issue,
      stage: j.stage,
      state: j.state === 'held' ? 'held' : 'running',
      id: j.id,
      startedAt: j.startedAt,
      ...(j.provider !== undefined ? { provider: j.provider } : {}),
      ...(status.nibfinHost?.name !== undefined ? { host: status.nibfinHost.name } : {}),
      ...(c?.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
      ...(j.code !== undefined ? { code: j.code } : {}),
    });
  }
  return out.sort(byStart);
}

/**
 * The status read behind a jobs read: the output as printed, which also holds the Worker's list of
 * queued and running jobs, its parsed form and the owner of the Worker used. The output can name
 * private repositories, so it is never logged or quoted unmasked.
 */
export interface WorkerRead {
  stdout: string;
  status: HostStatus;
  owner: string;
}

/**
 * One read of the jobs, with the Worker's count of queued jobs. The count covers every Issue; only
 * the Worker's job list in `worker` says whose jobs are queued.
 */
export interface JobsRead {
  jobs: IssueJob[];
  worker: WorkerRead;
  queued?: number;
  /** Why `queued` is absent. */
  queueError?: string;
}

/**
 * Reads the status and then the containers of `repos` (all of one owner) since `since` (epoch
 * milliseconds). In this order the container of every job the status lists is already in the event log.
 * The records come from the Worker of `workerOwner`: a collaborator's Worker serves repositories of
 * another account (Proposal R5.58), so there it is not the repositories' owner, which is the default.
 */
async function readSources(
  host: Pick<RunnerHost, 'exec' | 'ghNibfin'>,
  repos: string[],
  since: number,
  workerOwner?: string,
) {
  const { stdout, status } = await readHostStatusOutput(host.ghNibfin);
  const owner = workerOwner ?? (String(repos[0]).split('/')[0] as string);
  const history: JobContainer[] = [];
  for (const repo of repos) history.push(...(await containerHistory(host.exec, repo, since)));
  return { stdout, status, owner, history };
}

/**
 * Reads the `finishedJobs` only, which needs no answer of nibfin-host about its running jobs: it may
 * be restarting. `workerOwner` as in `readSources`.
 */
export async function readFinishedJobs(
  host: Pick<RunnerHost, 'exec' | 'ghNibfin'>,
  repos: string[],
  since: number,
  workerOwner?: string,
): Promise<IssueJob[]> {
  const { status, owner, history } = await readSources(host, repos, since, workerOwner);
  return finishedJobs(status, history, owner);
}

/**
 * Reads the `issueJobs` of `repos` and the Worker's queue; throws when the jobs could not be read in
 * full. `workerOwner` as in `readSources`.
 */
export async function readIssueJobs(
  host: Pick<RunnerHost, 'exec' | 'ghNibfin'>,
  repos: string[],
  since: number,
  workerOwner?: string,
): Promise<JobsRead> {
  const { stdout, status, owner, history } = await readSources(host, repos, since, workerOwner);
  const jobs = issueJobs(status, history, owner);
  const w = workerFor(status, owner);
  const worker = { stdout, status, owner };
  if (w.queue) return { jobs, worker, queued: w.queue.queued };
  return {
    jobs,
    worker,
    queueError: `the queue of the Nibfin Worker ${w.url} could not be read: ${w.queueError ? errorLine(w.queueError) : 'status reports none and no error'}`,
  };
}

/** A job as messages name it: stage, id, state, times and result, each only when known. */
export function describeJob(j: IssueJob): string {
  const outcome = [j.result, j.exitCode === undefined ? undefined : `exit code ${j.exitCode}`].filter(Boolean).join(', ');
  return `${j.stage} job ${j.id ?? '(id not known)'} of ${j.repo}#${j.issue}: ${j.state}${j.code ? ` with ${j.code}` : ''}${j.host ? ` on ${j.host}` : ''}, started ${j.startedAt ?? 'at an unknown time'}${j.endedAt ? `, ended ${j.endedAt}` : ''}${outcome ? ` (${outcome})` : ''}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The host log of a job of the nibfin-host of the account `host` belongs to (Proposal R4.59): the host's own step lines,
 * then the Job container's output. The log is kept 7 days. The text holds agent output, so a caller
 * that stores or quotes it removes secrets first.
 */
export async function readHostLog(host: Pick<RunnerHost, 'exec' | 'github' | 'profile'>, jobId: string): Promise<string> {
  if (!UUID.test(jobId)) throw new Error(`the job id ${JSON.stringify(jobId.slice(0, 80))} is not a UUID, so its host log is not read`);
  const name = hostContainer((await whoami(host.github)).id, host.profile);
  const argv = ['podman', 'exec', name, 'nibfin', 'host', 'log', jobId];
  const r = await tryExec(host.exec, argv);
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}`);
  return r.stdout;
}
