import { throwIfAborted } from '../../src/abort.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { message, redact } from './check.ts';
import type { Check } from './check.ts';
import { LIGHT_STAGES } from './containers.ts';
import type { HostSettings } from './runner-env.ts';

/** An error object of `gh nibfin status --json`. */
export interface StatusError {
  code: string;
  message: string;
}

/**
 * One provider's entry: `total` from nibfin-host's settings file, `busy` from the running nibfin-host.
 * A station has one entry per provider, each with the station's whole job count as `total`
 * (see `NibfinHost.shared`), so the totals of several providers must not be added up.
 */
export interface HostSlots {
  provider: string;
  total: number;
  busy: number;
}

/**
 * A job nibfin-host runs or holds; a held job carries the `code` that holds it and, from a gh-nibfin
 * that prints it, the `reason` in words.
 */
export interface HostJob {
  id: string;
  repo: string;
  issue?: number;
  stage: string;
  provider?: string;
  state: string;
  code?: string;
  reason?: string;
  startedAt: string;
}

/** The gh user's nibfin-host on this machine (`host.nibfinHost`). */
export interface NibfinHost {
  /** Whether this machine has nibfin-host settings for the user, which stay after the last slot is removed; null when it could not be read. */
  installed: boolean | null;
  service?: string;
  image?: string;
  worker?: string;
  name?: string;
  link?: { state: string; since?: string };
  /** The station's concurrent jobs, which all its providers share; absent from an older gh-nibfin. */
  shared?: { total: number; busy: number };
  /** Whether the station's job count is computed (`--jobs auto`) instead of fixed. */
  jobsAuto?: boolean;
  slots: HostSlots[];
  jobs: HostJob[];
  error?: StatusError;
}

/** One finished job the Worker keeps for 24 hours (Proposal R4.58). It names no job id, provider or commit. */
export interface WorkerRecord {
  repo: string;
  /** Absent for a job of a commit, which names `sha` instead. */
  issue?: number;
  sha?: string;
  stage: string;
  host: string;
  startedAt: string;
  endedAt: string;
  result: string;
}

/** One Nibfin Worker status read (`nibfin.workers[]`). */
export interface WorkerStatus {
  url: string;
  owner?: string;
  /** The id of the App installation status printed for this Worker; undefined when absent or not a positive integer. */
  installation?: number;
  queue?: { queued: number; running: number; hostsOnline: number; hostsTotal: number };
  queueError?: StatusError;
  hosts?: { name: string; online: boolean }[];
  /**
   * As status printed them. It leaves the list out both when the Worker has none and when they were
   * not read; `workerRecords` tells the two apart.
   */
  records?: WorkerRecord[];
  statusError?: StatusError;
  /** The registered repositories, as `owner/name`. */
  repos: string[];
  reposError?: StatusError;
}

/** The part of `gh nibfin status --json` the harness reads. */
export interface HostStatus {
  /** Absent on the `earlier` path, where the account has no Nibfin Worker. */
  nibfinHost?: NibfinHost;
  path: string;
  source?: string;
  /** `present`, `absent` or `unknown`: whether this machine has nibfin-host for the user. */
  host: string;
  hostError?: StatusError;
  error?: StatusError;
  workers: WorkerStatus[];
}

type Json = Record<string, unknown>;

const bad = (field: string, want: string) =>
  new Error(`gh nibfin status --json: ${field} is missing or not ${want}`);

function object(v: unknown, field: string): Json {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad(field, 'an object');
  return v as Json;
}

function list<T>(v: unknown, field: string, item: (v: Json, field: string) => T): T[] {
  // Go prints an empty list as null in some places; the schema allows both.
  if (v === null) return [];
  if (!Array.isArray(v)) throw bad(field, 'a list');
  return v.map((x, i) => item(object(x, `${field}[${i}]`), `${field}[${i}]`));
}

function text(o: Json, key: string, at: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw bad(`${at}.${key}`, 'a string');
  return v;
}

function count(o: Json, key: string, at: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw bad(`${at}.${key}`, 'a count');
  return v;
}

/** An optional field: absent stays absent, a present one must have its type. */
const optional = <T>(o: Json, key: string, read: () => T): T | undefined => (o[key] === undefined ? undefined : read());

const optionalText = (o: Json, key: string, at: string) => optional(o, key, () => text(o, key, at));

const optionalError = (o: Json, key: string, at: string): StatusError | undefined =>
  optional(o, key, () => {
    const e = object(o[key], `${at}.${key}`);
    return { code: text(e, 'code', `${at}.${key}`), message: text(e, 'message', `${at}.${key}`) };
  });

function nibfinHostOf(v: unknown): NibfinHost {
  const at = 'host.nibfinHost';
  const h = object(v, at);
  if (h.installed !== null && typeof h.installed !== 'boolean') throw bad(`${at}.installed`, 'a boolean or null');
  return {
    installed: h.installed,
    service: optionalText(h, 'service', at),
    image: optionalText(h, 'image', at),
    worker: optionalText(h, 'worker', at),
    name: optionalText(h, 'name', at),
    link: optional(h, 'link', () => {
      const l = object(h.link, `${at}.link`);
      return { state: text(l, 'state', `${at}.link`), since: optionalText(l, 'since', `${at}.link`) };
    }),
    shared: optional(h, 'shared', () => {
      const f = `${at}.shared`;
      const s = object(h.shared, f);
      return { total: count(s, 'total', f), busy: count(s, 'busy', f) };
    }),
    jobsAuto: optional(h, 'jobsAuto', () => {
      if (typeof h.jobsAuto !== 'boolean') throw bad(`${at}.jobsAuto`, 'a boolean');
      return h.jobsAuto;
    }),
    slots: list(h.slots, `${at}.slots`, (s, f) => ({
      provider: text(s, 'provider', f),
      total: count(s, 'total', f),
      busy: count(s, 'busy', f),
    })),
    jobs: list(h.jobs, `${at}.jobs`, (j, f) => ({
      id: text(j, 'id', f),
      repo: text(j, 'repo', f),
      issue: optional(j, 'issue', () => count(j, 'issue', f)),
      stage: text(j, 'stage', f),
      provider: optionalText(j, 'provider', f),
      state: text(j, 'state', f),
      code: optionalText(j, 'code', f),
      reason: optionalText(j, 'reason', f),
      startedAt: text(j, 'startedAt', f),
    })),
    error: optionalError(h, 'error', at),
  };
}

function workerOf(w: Json, at: string): WorkerStatus {
  return {
    url: text(w, 'url', at),
    owner: optionalText(w, 'owner', at),
    installation:
      typeof w.installation === 'number' && Number.isSafeInteger(w.installation) && w.installation > 0
        ? w.installation
        : undefined,
    queue: optional(w, 'queue', () => {
      const f = `${at}.queue`;
      const q = object(w.queue, f);
      return {
        queued: count(q, 'queued', f),
        running: count(q, 'running', f),
        hostsOnline: count(q, 'hostsOnline', f),
        hostsTotal: count(q, 'hostsTotal', f),
      };
    }),
    queueError: optionalError(w, 'queueError', at),
    hosts: optional(w, 'hosts', () =>
      list(w.hosts, `${at}.hosts`, (h, f) => {
        if (typeof h.online !== 'boolean') throw bad(`${f}.online`, 'a boolean');
        return { name: text(h, 'name', f), online: h.online };
      }),
    ),
    records: optional(w, 'records', () =>
      list(w.records, `${at}.records`, (r, f) => ({
        repo: text(r, 'repo', f),
        issue: optional(r, 'issue', () => count(r, 'issue', f)),
        sha: optionalText(r, 'sha', f),
        stage: text(r, 'stage', f),
        host: text(r, 'host', f),
        startedAt: text(r, 'startedAt', f),
        endedAt: text(r, 'endedAt', f),
        result: text(r, 'result', f),
      })),
    ),
    statusError: optionalError(w, 'statusError', at),
    repos: list(w.repos, `${at}.repos`, (r, f) => text(r, 'repo', f)),
    reposError: optionalError(w, 'reposError', at),
  };
}

/** The JSON object a status command printed; `command` names it when it printed something else. */
function parseRoot(stdout: string, command: string): Json {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    throw new Error(`${command} did not print JSON: ${redact(stdout.trim().slice(-600)) || 'no output'}`);
  }
  return object(v, 'the output');
}

/** Parses the output of `gh nibfin status --json`; a field the harness reads that is missing or malformed throws naming it. */
export function parseHostStatus(stdout: string): HostStatus {
  const root = parseRoot(stdout, 'gh nibfin status --json');
  const host = object(root.host, 'host');
  const n = object(root.nibfin, 'nibfin');
  return {
    nibfinHost: optional(host, 'nibfinHost', () => nibfinHostOf(host.nibfinHost)),
    path: text(n, 'path', 'nibfin'),
    source: optionalText(n, 'source', 'nibfin'),
    host: text(n, 'host', 'nibfin'),
    hostError: optionalError(n, 'hostError', 'nibfin'),
    error: optionalError(n, 'error', 'nibfin'),
    workers: optional(n, 'workers', () => list(n.workers, 'nibfin.workers', workerOf)) ?? [],
  };
}

/** The end of both streams of a failed `gh nibfin` command, for its failure message (Proposal R1.14). */
export function commandOutput(r: ExecResult): string {
  const end = (s: string) => redact(s.trim().slice(-1000)) || 'no output';
  return `stderr: ${end(r.stderr)}; stdout: ${end(r.stdout)}`;
}

/**
 * Runs `gh nibfin status --json` through `run` once and returns the printed output with what it parses
 * to, for a caller that also reads what the parsed status does not hold, such as the Worker's job list.
 * A non-zero exit throws with the end of both streams.
 */
export async function readHostStatusOutput(
  run: (args: string[]) => Promise<ExecResult>,
): Promise<{ stdout: string; status: HostStatus }> {
  const r = await run(['status', '--json']);
  if (r.code !== 0) throw new Error(`gh nibfin status --json exited ${r.code}: ${commandOutput(r)}`);
  return { stdout: r.stdout, status: parseHostStatus(r.stdout) };
}

/** Runs `gh nibfin status --json` through `run` and parses it; a non-zero exit throws with the end of both streams. */
export async function readHostStatus(run: (args: string[]) => Promise<ExecResult>): Promise<HostStatus> {
  return (await readHostStatusOutput(run)).status;
}

/** What the repository view says of one Repository's registration (Proposal R5.49). */
export interface RegistrationStatus {
  /** Absent when status could not tell; never read that as not registered. */
  registered?: boolean;
  /** The URL of the Worker the Repository is registered with. */
  worker?: string;
  error?: StatusError;
}

/** Reads whether `repo` is registered, with `gh nibfin status -R <repo> --json`; a non-zero exit or a malformed field throws. */
export async function readRegistration(
  run: (args: string[]) => Promise<ExecResult>,
  repo: string,
): Promise<RegistrationStatus> {
  const command = `gh nibfin status -R ${repo} --json`;
  const r = await run(['status', '-R', repo, '--json']);
  if (r.code !== 0) throw new Error(`${command} exited ${r.code}: ${commandOutput(r)}`);
  const root = parseRoot(r.stdout, command);
  const at = `the view of ${repo}`;
  return {
    registered: optional(root, 'registered', () => {
      if (typeof root.registered !== 'boolean') throw bad(`${at}.registered`, 'a boolean');
      return root.registered;
    }),
    worker: optional(root, 'registration', () =>
      text(object(root.registration, `${at}.registration`), 'worker', `${at}.registration`),
    ),
    error: optionalError(root, 'registeredError', at),
  };
}

/** Whether two Worker URLs are the same, with or without a final slash. */
export const sameUrl = (a: string, b: string | undefined): boolean => a.replace(/\/$/, '') === b?.replace(/\/$/, '');

/** An error as text: `<code>: <message>`. */
export const errorLine = (e: StatusError) => redact(`${e.code}: ${e.message}`);

/** A job nibfin-host runs or holds, as messages name it. */
export const jobText = (j: HostJob) =>
  redact(
    `${j.stage} of ${j.repo}${j.issue ? `#${j.issue}` : ''} (job ${j.id}, ${j.provider ?? 'no provider'}, ${j.state}${j.code ? ` with ${j.code}` : ''}${j.reason ? `: ${j.reason}` : ''}, started ${j.startedAt})`,
  );

/** The nibfin-host part of a status in one line, as every station failure quotes it. */
export function hostText(status: HostStatus): string {
  const h = status.nibfinHost;
  const why = [h?.error, status.hostError, status.error].filter((e) => e !== undefined).map(errorLine);
  const errors = why.length ? `; errors: ${[...new Set(why)].join(', ')}` : '';
  if (!h || h.installed === false) return `nibfin-host is not installed (path ${status.path}, host ${status.host})${errors}`;
  if (h.installed === null) return `nibfin-host could not be read (host ${status.host})${errors}`;
  const link = h.link ? `${h.link.state}${h.link.since ? ` since ${h.link.since}` : ''}` : 'none';
  const slots = h.shared
    ? `concurrent jobs ${h.shared.total} (${h.shared.busy} busy) on ${stationProviders(status).join(', ') || 'no provider'}`
    : `slots ${h.slots.map((s) => `${s.provider} ${s.total} (${s.busy} busy)`).join(', ') || 'none'}`;
  return `nibfin-host ${h.name ?? 'without a name'}: service ${h.service || 'unknown'}, link ${link}, ${slots}, jobs ${h.jobs.map(jobText).join(', ') || 'none'}${errors}`;
}

/** The providers on this machine's station. */
export const stationProviders = (status: HostStatus): string[] =>
  (status.nibfinHost?.slots ?? []).filter((s) => s.total > 0).map((s) => s.provider);

/**
 * The station's concurrent jobs. An older gh-nibfin reports no shared count and splits the jobs
 * among the providers, so the count is then their sum.
 */
export const slotTotal = (status: HostStatus): number =>
  status.nibfinHost?.shared?.total ?? (status.nibfinHost?.slots ?? []).reduce((n, s) => n + s.total, 0);

/** How many of the station's concurrent jobs are taken. */
export const busyTotal = (h: NibfinHost): number => h.shared?.busy ?? h.slots.reduce((n, s) => n + s.busy, 0);

/** Whether this machine has nibfin-host settings for the user; an unreadable host counts as not known to be missing. */
export const isInstalled = (status: HostStatus): boolean =>
  status.nibfinHost !== undefined && status.nibfinHost.installed !== false;

/** Why nibfin-host does not serve its slots now: its service or its link to the Worker is down, or it could not be read. */
export function downProblem(status: HostStatus): string | undefined {
  const h = status.nibfinHost;
  if (!h || h.installed === false) return 'nibfin-host is not installed';
  if (h.installed === null) return 'nibfin-host could not be read';
  if (h.service !== 'active') return `its service is ${h.service || 'unknown'}`;
  if (h.link?.state !== 'connected') return `its link to the Worker is ${h.link?.state ?? 'not reported'}`;
  return undefined;
}

/**
 * Why this host's slots are not `count` idle ones, or undefined when they are. Jobs nibfin-host
 * reports in a form status cannot check are left out of its list and only counted in its error,
 * so any error means the slots are not known to be idle.
 */
export function idleProblem(status: HostStatus, count: number): string | undefined {
  const down = downProblem(status);
  if (down !== undefined) return down;
  const h = status.nibfinHost as NibfinHost;
  const problems: string[] = [];
  if (h.error) problems.push(`it reports ${errorLine(h.error)}`);
  const total = slotTotal(status);
  if (total !== count) problems.push(`it has ${total} slot(s), expected ${count}`);
  const busy = h.slots.filter((s) => s.busy > 0).map((s) => `${s.busy} of ${s.total} ${s.provider}`);
  if (busy.length || busyTotal(h) > 0) problems.push(`busy: ${busy.join(', ') || `${busyTotal(h)} of ${total}`}`);
  if (h.jobs.length) problems.push(`jobs: ${h.jobs.map(jobText).join(', ')}`);
  return problems.length ? problems.join('; ') : undefined;
}

/** Why the station does not run `count` concurrent jobs on `provider` alone, or undefined when it does. */
export function providerProblem(status: HostStatus, provider: string, count: number): string | undefined {
  const providers = stationProviders(status);
  const total = slotTotal(status);
  if (total === count && providers.every((p) => p === provider) && (count === 0 || providers.length > 0)) return undefined;
  const slots = (status.nibfinHost?.slots ?? []).filter((s) => s.total > 0);
  const have = slots.map((s) => `${s.total} ${s.provider}`).join(', ') || 'none';
  return `the Runner slots are ${have}, not ${count} ${provider}`;
}

/**
 * Why this machine may still run Nibfin work, or undefined when it cannot: it has no nibfin-host
 * or its podman machine is stopped, it has no slot and no job, or every slot it has is idle.
 */
export function restProblem(status: HostStatus): string | undefined {
  if (!isInstalled(status)) return undefined;
  const h = status.nibfinHost as NibfinHost;
  if (h.installed === null && h.error?.code === 'machine_stopped') return undefined;
  const total = slotTotal(status);
  if (h.installed && total === 0 && !h.jobs.length && !h.error) return undefined;
  return idleProblem(status, total);
}

/**
 * Whether a job nibfin-host lists takes one of the slots of `provider`, as nibfin-host counts
 * `busy`: every job of that provider outside the light stages, whatever its state, so a held one too.
 */
export const takesSlot = (job: Pick<HostJob, 'provider' | 'stage'>, provider: string): boolean =>
  job.provider === provider && !LIGHT_STAGES.includes(job.stage);

const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/** A status without the held jobs whose sandbox Issue GitHub confirms as deleted. */
export interface WithoutDeletedIssueJobs {
  /** A copy of the status that lacks the jobs in `deleted` and the busy places they take. */
  status: HostStatus;
  /** The jobs left out. */
  deleted: HostJob[];
  /** Each held job of a sandbox Issue that stays in `status`, with its text and why its Issue is not confirmed as deleted. */
  unconfirmed: Map<HostJob, string>;
}

/**
 * Leaves out the jobs nibfin-host holds for an Issue that no longer exists, and takes the place each
 * of them takes off the busy count of its provider and of the station; every other busy one stays. The Worker keeps a
 * job until a host reports it done, so a host can receive one whose Issue a sandbox reset deleted.
 * Only a 410 for the Issue confirms that; GitHub also answers 404 to a reader without access.
 * `github` must be the client of the account whose nibfin-host gave the status. A failed read keeps
 * the job with the reason, except after `signal` aborted, which rejects with the abort reason.
 * Messages must quote the original status, which is not changed.
 */
export async function withoutDeletedIssueJobs(
  github: GitHub,
  sandboxes: { execution: string; peer: string },
  status: HostStatus,
  signal?: AbortSignal,
): Promise<WithoutDeletedIssueJobs> {
  const deleted: HostJob[] = [];
  const unconfirmed = new Map<HostJob, string>();
  for (const job of status.nibfinHost?.jobs ?? []) {
    const repo = [sandboxes.execution, sandboxes.peer].find((s) => same(job.repo, s));
    if (job.state !== 'held' || job.issue === undefined || repo === undefined) continue;
    const path = `/repos/${repo}/issues/${job.issue}`;
    let why: string;
    try {
      const r = await github.rest<{ state?: string } | undefined>('GET', path, undefined, [404, 410]);
      if (r.status === 410) {
        deleted.push(job);
        continue;
      }
      why =
        r.status === 404
          ? `GitHub GET ${path} returned 404, which does not confirm a deletion`
          : `GitHub GET ${path} returned ${r.status}${r.status === 200 ? `, the Issue is ${r.data?.state ?? 'in an unknown state'}` : ''}`;
    } catch (error) {
      throwIfAborted(signal);
      why = message(error);
    }
    unconfirmed.set(job, `${jobText(job)}, its Issue is not confirmed as deleted: ${why}`);
  }
  if (!status.nibfinHost || !deleted.length) return { status, deleted, unconfirmed };
  const jobs = status.nibfinHost.jobs.filter((j) => !deleted.includes(j));
  const slots = status.nibfinHost.slots.map((s) => ({
    ...s,
    busy: Math.max(0, s.busy - deleted.filter((j) => takesSlot(j, s.provider)).length),
  }));
  const { shared } = status.nibfinHost;
  const taken = deleted.filter((j) => !LIGHT_STAGES.includes(j.stage)).length;
  const nibfinHost = { ...status.nibfinHost, slots, jobs, ...(shared ? { shared: { ...shared, busy: Math.max(0, shared.busy - taken) } } : {}) };
  return { status: { ...status, nibfinHost }, deleted, unconfirmed };
}

/** Logs the jobs a wait or check left out as `withoutDeletedIssueJobs` found them; without one it logs nothing. */
export function logDeletedIssueJobs(log: (message: string) => void, deleted: HostJob[]): void {
  if (deleted.length)
    log(`not counted, because GitHub answers 410 (deleted) for the Issue of each held job: ${deleted.map(jobText).join(', ')}`);
}

/** The Worker of `owner` that status listed. */
export const workerOfOwner = (status: HostStatus, owner: string): WorkerStatus | undefined =>
  status.workers.find((w) => same(w.owner, owner));

/** The Worker with this address that status listed; a trailing slash makes no difference. */
export const workerAt = (status: HostStatus, url: string | undefined): WorkerStatus | undefined =>
  status.workers.find((w) => sameUrl(w.url, url));

/**
 * The Worker's job records of the last 24 hours. Status reads them only through this machine's
 * nibfin-host (source `host`), says in `statusError` when that failed, and prints no list when the
 * Worker has none. So an absent list is empty only after a read that worked; otherwise this throws
 * with the reason.
 */
export function workerRecords(status: HostStatus, w: WorkerStatus): WorkerRecord[] {
  const unread = (why: string) => new Error(`the job records of the Nibfin Worker ${w.url} could not be read: ${why}`);
  if (w.statusError) throw unread(errorLine(w.statusError));
  if (status.source !== 'host')
    throw unread(`status read the Worker from source ${status.source ?? 'unknown'}, not through nibfin-host`);
  return w.records ?? [];
}

/**
 * Why the list of jobs nibfin-host runs or holds is not known to be complete, or undefined when it
 * is. Status prints an empty list when it could not ask nibfin-host or its service is not active,
 * and leaves out jobs it cannot check, so only an active service without an error gives the whole list.
 */
export function jobListProblem(status: HostStatus): string | undefined {
  const h = status.nibfinHost;
  const e = h?.error ?? status.hostError;
  if (e) return `it reports ${errorLine(e)}`;
  if (!h) return 'status reports no nibfin-host';
  if (h.installed === false) return 'nibfin-host is not installed';
  if (h.installed === null) return 'nibfin-host could not be read';
  if (h.service !== 'active') return `its service is ${h.service || 'unknown'}`;
  return undefined;
}

/** Whether the Worker lists the repository as registered; GitHub names ignore case. */
export const listsRepo = (w: WorkerStatus, repo: string): boolean => w.repos.some((r) => same(r, repo));

/** The Worker's counts of hosts and jobs as text; `of` follows the host counts and says what they cover. */
const queueText = (q: NonNullable<WorkerStatus['queue']>, of: string) =>
  `${q.hostsOnline} host(s) online of ${q.hostsTotal} registered${of}; jobs: ${q.queued} queued, ${q.running} running`;

/**
 * The hosts other than this one that the Worker of `owner` has online, as text with the Worker's
 * counts of hosts and jobs, or undefined when there are none. With this machine's own nibfin-host
 * status names each host, and the names alone decide: the counts then include this machine's host,
 * and counts that could not be read are only said to be so. Without one status only counts the
 * hosts, and each is another host. A list, or a count that decides, that could not be read throws,
 * so it is never taken for none.
 */
export function otherHostsOnline(status: HostStatus, owner: string): string | undefined {
  const w = workerOfOwner(status, owner);
  if (!w) throw new Error(`gh nibfin status --json lists no Nibfin Worker of ${owner}`);
  const unread = (what: string, e?: StatusError) =>
    new Error(`${what} of the Nibfin Worker ${w.url} could not be read: ${e ? errorLine(e) : 'status reports none and no error'}`);
  if (status.source === 'host') {
    const name = status.nibfinHost?.name;
    if (w.statusError || !w.hosts) throw unread('the hosts', w.statusError);
    if (!name) throw new Error("gh nibfin status --json reports no name for this machine's nibfin-host");
    const others = w.hosts.filter((h) => h.online && h.name !== name).map((h) => h.name);
    if (!others.length) return undefined;
    const counts =
      w.queueError || !w.queue
        ? `the queue could not be read: ${w.queueError ? errorLine(w.queueError) : 'status reports none and no error'}`
        : queueText(w.queue, ", this machine's included");
    return `host(s) ${others.join(', ')} online on ${w.url}; ${counts}`;
  }
  if (w.queueError || !w.queue) throw unread('the queue', w.queueError);
  return w.queue.hostsOnline ? queueText(w.queue, ` on ${w.url}`) : undefined;
}

/** The settings file as it was read: its content, undefined without a file, or why it could not be read. */
export type SettingsRead = { value: HostSettings | undefined } | { error: string };

/** The Worker URL in nibfin-host's settings, or why there is none to compare with. */
export function settingsWorker(settings: SettingsRead): { url: string } | { error: string } {
  if ('error' in settings) return { error: settings.error };
  if (!settings.value) return { error: 'the file does not exist' };
  const { worker } = settings.value;
  return typeof worker === 'string' && worker ? { url: worker } : { error: 'it names no worker' };
}

/**
 * Judges that one status read the Worker through this machine's nibfin-host (Proposal R5.90): the
 * source is the host, every listed Worker is the one in the settings file, and the owner's
 * installation is among them. The shared Worker is listed once for each installation.
 */
export function judgeHostSource(c: Check, command: string, status: HostStatus, settings: SettingsRead, owner: string): void {
  const fail = (problem: string) => c.fail('R5.90', `${command}: ${problem}`);
  const errors = [status.error, status.hostError].filter((e) => e !== undefined).map(errorLine);
  if (status.source !== 'host')
    fail(`nibfin.source is ${status.source ?? 'missing'}, expected host${errors.length ? ` (${errors.join(', ')})` : ''}`);
  const want = settingsWorker(settings);
  if ('error' in want) {
    c.unjudged('R5.90', `${command}: nibfin.workers was not compared with nibfin-host's settings.json: ${want.error}`);
    return;
  }
  const listed = status.workers.map((w) => w.url).join(', ') || 'none';
  if (status.workers.some((w) => !sameUrl(w.url, want.url)))
    fail(`nibfin.workers lists ${listed}, expected only ${want.url}, the worker in nibfin-host's settings.json`);
  if (!workerOfOwner(status, owner))
    fail(`nibfin.workers lists ${listed} and no installation of ${owner}`);
}

/** Judges that one status read the Workers' job records, which need the host key (Proposal R5.90). */
export function judgeRecordsRead(c: Check, command: string, status: HostStatus): void {
  for (const w of status.workers) {
    try {
      workerRecords(status, w);
    } catch (error) {
      c.unjudged('R5.90', `${command}: ${message(error)}`);
    }
  }
}

/**
 * The first line of a command's output that names Cloudflare or its wrangler tool, for the commands
 * that must not log in there. No output of gh-nibfin names either unless something went wrong.
 */
export const cloudflareLine = (text: string): string | undefined =>
  text.split(/\r?\n/).find((l) => /cloudflare|wrangler/i.test(l))?.trim();
