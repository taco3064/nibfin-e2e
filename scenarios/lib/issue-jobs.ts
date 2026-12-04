// A fixture Issue's Nibfin jobs, from the interfaces nibfin-host and its Worker offer publicly
// (Proposal R8.14): the jobs and job records of `gh nibfin status --json`, the Job containers in
// Podman's event log, and the host log a job id names.
import { tail } from './check.ts';
import { containerHistory } from './containers.ts';
import type { JobContainer } from './containers.ts';
import { whoami } from './github.ts';
import { errorLine, readHostStatus, workerOfOwner } from './host-status.ts';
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

/**
 * Every job of every Issue of `owner` that nibfin-host or the Worker knows, oldest first. A record
 * gets the id of the job of the same repository, Issue and stage whose time overlaps it most, each
 * used once; one Issue never has two jobs at once (Proposal R4.25), so an overlap is the same job.
 * A job nibfin-host still lists after its record was written counts once, as `done`. Records that
 * could not be read throw, so they are never taken for none.
 */
export function issueJobs(status: HostStatus, history: JobContainer[], owner: string): IssueJob[] {
  const w = workerFor(status, owner);
  if (!w.records)
    throw new Error(
      `the job records of the Nibfin Worker ${w.url} could not be read: ${w.statusError ? errorLine(w.statusError) : 'status reports none and no error'}`,
    );
  const listed = status.nibfinHost?.jobs ?? [];
  const candidates: Candidate[] = [];
  for (const c of history)
    if (c.job !== undefined)
      candidates.push({ ...c, id: c.job, from: c.startedAt ?? -Infinity, to: c.endedAt ?? Infinity });
  for (const j of listed)
    if (!candidates.some((c) => c.id === j.id)) candidates.push({ ...j, from: Date.parse(j.startedAt), to: Infinity });

  const records = w.records.filter((r): r is WorkerRecord & { issue: number } => r.issue !== undefined);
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

  const out: IssueJob[] = records.map((r) => {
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
  for (const j of listed) {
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
  return out.sort((a, b) => Date.parse(a.startedAt ?? '') - Date.parse(b.startedAt ?? ''));
}

/** One read of the jobs, with the count of queued jobs (of the whole Worker; status does not say whose they are). */
export interface JobsRead {
  jobs: IssueJob[];
  queued?: number;
  /** Why `queued` is absent. */
  queueError?: string;
}

/**
 * Reads the status and then the containers of `repos` (all of one owner) since `since` (epoch
 * milliseconds). In this order the container of every job the status lists is already in the event log.
 */
export async function readIssueJobs(
  host: Pick<RunnerHost, 'exec' | 'ghNibfin'>,
  repos: string[],
  since: number,
): Promise<JobsRead> {
  const status = await readHostStatus(host.ghNibfin);
  const owner = String(repos[0]).split('/')[0] as string;
  const history: JobContainer[] = [];
  for (const repo of repos) history.push(...(await containerHistory(host.exec, repo, since)));
  const jobs = issueJobs(status, history, owner);
  const w = workerFor(status, owner);
  if (w.queue) return { jobs, queued: w.queue.queued };
  return {
    jobs,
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
 * The host log of a job of the test owner's nibfin-host (Proposal R4.59): the host's own step lines,
 * then the Job container's output. The log is kept 7 days. The text holds agent output, so a caller
 * that stores or quotes it removes secrets first.
 */
export async function readHostLog(host: Pick<RunnerHost, 'exec' | 'github'>, jobId: string): Promise<string> {
  if (!UUID.test(jobId)) throw new Error(`the job id ${JSON.stringify(jobId.slice(0, 80))} is not a UUID, so its host log is not read`);
  const argv = ['podman', 'exec', hostContainer((await whoami(host.github)).id), 'nibfin', 'host', 'log', jobId];
  const r = await tryExec(host.exec, argv);
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}`);
  return r.stdout;
}
