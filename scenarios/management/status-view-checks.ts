// What status-views judges of one `gh nibfin status` read, as pure functions over what was read.
import { isDeepStrictEqual } from 'node:util';
import { tail } from '../lib/check.ts';
import type { Check } from '../lib/check.ts';
import { busyTotal, downProblem, errorLine, jobListProblem, listsRepo, sameUrl, slotTotal, workerAt, workerRecords } from '../lib/host-status.ts';
import type { HostStatus, StatusError, WorkerRecord, WorkerStatus } from '../lib/host-status.ts';
import { workerFor } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import type { HostSettings } from '../lib/runner-env.ts';

const lower = (s: unknown) => String(s).toLowerCase();
const same = (a: unknown, b: string) => lower(a) === b.toLowerCase();

// --- Names of other repositories -------------------------------------------------------------

/**
 * Which repositories a reason or a log line may name. Reasons can reach public Issues, and the
 * Worker also knows the owner's private repositories. All names are in lower case.
 */
export interface RepoNames {
  /** The sandboxes' owner. */
  owner: string;
  /** The sandboxes and the repositories GitHub lists as public. */
  nameable: Set<string>;
  /** Every `owner/name` a `repo` field of a JSON output held so far, which is how other owners' names are known. */
  seen: Set<string>;
}

export const HIDDEN_REPO = '<owner>/another-repository';

/** Runs `on` for every string in a JSON value and returns the value with the results in their place. */
function mapStrings(v: unknown, on: (text: string, key: string) => string, key = ''): unknown {
  if (typeof v === 'string') return on(v, key);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, on, key));
  if (typeof v !== 'object' || v === null) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, on, k)]));
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// An owner starts after anything its name cannot hold, or after an escape that ends in a letter or
// digit (`%3A` of a URL, `\n` and `<` of JSON text). A container image reference is no repository.
const OWNER_START = String.raw`(?:(?<![a-z0-9-])|(?<=%[0-9a-f]{2}|\\[nrtbf]|\\u[0-9a-f]{4}))(?<!ghcr\.io/)`;

/**
 * Replaces the names of other repositories in `text` with `<owner>/another-repository`: those of the
 * sandboxes' owner that are not nameable, and those of other owners a JSON output listed. Names are
 * compared whole and without case. Everything else stays, so the cause can still be read (Proposal R1.14).
 */
export function hideRepos(text: string, names: RepoNames): string {
  const owner = names.owner.toLowerCase();
  const owners = [...new Set([owner, ...[...names.seen].map((r) => r.split('/')[0] as string)])];
  const pattern = new RegExp(`${OWNER_START}(${owners.map(literal).join('|')})(?:/|%2F)([a-z0-9._-]+)`, 'gi');
  return text.replace(pattern, (whole, by: string, name: string) => {
    // A name that ends a sentence, or names a clone URL, carries a suffix that is not part of it.
    const plain = name.replace(/\.+$/, '');
    if (!plain) return whole;
    const is = (set: Set<string>) =>
      [name, plain, plain.replace(/\.git$/i, '')].some((n) => set.has(`${by}/${n}`.toLowerCase()));
    const hide = !is(names.nameable) && (same(by, owner) || is(names.seen));
    return hide ? HIDDEN_REPO + name.slice(plain.length) : whole;
  });
}

/**
 * `hideRepos` over a command's output. The names of a JSON output are collected first, and its
 * strings are replaced one by one, so it stays the same JSON with the nameable entries unchanged.
 */
export function hideOutput<T extends { stdout: string; stderr: string }>(r: T, names: RepoNames): T {
  let stdout: string;
  try {
    const v: unknown = JSON.parse(r.stdout);
    mapStrings(v, (text, key) => {
      // The repository view gives its own as `github.com/owner/name`. With the host kept, `github.com`
      // would count as an owner, and `hideRepos` would take `github.com/owner` for a whole name.
      if (key === 'repo' && text.includes('/')) names.seen.add(text.toLowerCase().split('/').slice(-2).join('/'));
      return text;
    });
    stdout = JSON.stringify(mapStrings(v, (text) => hideRepos(text, names)));
  } catch {
    stdout = hideRepos(r.stdout, names);
  }
  return { ...r, stdout, stderr: hideRepos(r.stderr, names) };
}

/** Repositories as a reason lists them: the nameable ones by name, the others only counted. */
export function listRepos(repos: string[], names: RepoNames): string {
  const shown = repos.filter((r) => names.nameable.has(r.toLowerCase()));
  const others = repos.length - shown.length;
  return [...shown, ...(others ? [`${others} other(s)`] : [])].join(', ') || 'none';
}

// --- What was read ---------------------------------------------------------------------------

/** A read's value, or why it failed; a failed read fails the comparison that needs it. */
export type Read<T> = { value: T } | { error: string };

interface ViewIssue {
  number: number;
  blockedBy?: { repo: string; number: number; state: string }[] | null;
  jobs?: { stage: string; state: string; result?: string; host?: string; startedAt: string; endedAt?: string }[];
  jobsError?: StatusError;
}

interface CommonView {
  host?: {
    host?: { running: boolean };
    providers?: { provider: string; loggedIn: boolean; error?: StatusError }[] | null;
  };
  /** What the reader should do next, when this machine has no nibfin-host. */
  nibfin?: { note?: unknown };
  nibfinRepos?: { repo: string; permission: string | null }[] | null;
  nibfinReposError?: StatusError;
}

export interface PersonView extends CommonView {
  repos?: { repo: string; permission: string | null; issues: ViewIssue[] | null }[] | null;
}

export interface RepoView extends CommonView {
  issues?: ViewIssue[] | null;
  permission?: string | null;
  registered?: boolean;
  registeredError?: StatusError;
  registration?: { repo: string; worker?: string };
  lastJob?: WorkerRecord;
  lastJobError?: StatusError;
}

/** One view: its JSON as this scenario types it and as the shared reader does, both from one output. */
export interface View<T extends CommonView = CommonView> {
  /** The command that printed it, for reasons. */
  command: string;
  data: T;
  status: HostStatus;
}

/** The Worker nibfin-host is set to, as this view lists it. */
const ownWorker = (v: View): WorkerStatus | undefined => workerAt(v.status, v.status.nibfinHost?.worker);

const because = (e: StatusError | undefined) => (e ? ` (${errorLine(e)})` : '');

// --- R5.42 -----------------------------------------------------------------------------------

/** The sandboxes' jobs one status shows, as text by key: the finished ones and those that run or are held. */
export interface SandboxJobs {
  finished: Map<string, string>;
  active: Map<string, string>;
}

/** Reads the sandboxes' jobs from one status; a list that could not be read in full throws, never counts as none. */
export function sandboxJobs(status: HostStatus, sandboxes: string[]): SandboxJobs {
  const problem = jobListProblem(status);
  if (problem !== undefined)
    throw new Error(`gh nibfin status --json: host.nibfinHost.jobs could not be read in full: ${problem}`);
  const owner = String(sandboxes[0]).split('/')[0] as string;
  const mine = (j: { repo: string }) => sandboxes.some((s) => same(j.repo, s));
  const finished = new Map<string, string>();
  for (const r of workerRecords(status, workerFor(status, owner)).filter(mine)) {
    const of = r.issue === undefined ? `@${r.sha?.slice(0, 7) ?? 'a commit'}` : `#${r.issue}`;
    finished.set(
      [r.repo, r.issue ?? r.sha, r.stage, r.startedAt].join(' ').toLowerCase(),
      `${r.stage} of ${r.repo}${of} (started ${r.startedAt}, ended ${r.endedAt}, ${r.result})`,
    );
  }
  const active = new Map<string, string>();
  for (const j of (status.nibfinHost?.jobs ?? []).filter(mine)) {
    const of = j.issue === undefined ? ' for a commit' : `#${j.issue}`;
    active.set(j.id, `${j.stage} of ${j.repo}${of} (job ${j.id}, ${j.state}${j.code ? ` with ${j.code}` : ''}, started ${j.startedAt})`);
  }
  return { finished, active };
}

/**
 * The sandbox jobs that may have written during the window: every one that runs or is held in a
 * later status, and every one with a record the baseline had not. It leans toward overlap, because
 * an overlap only leads to another measurement or a reported failure, never to a pass.
 */
export function overlappingJobs(baseline: SandboxJobs, later: SandboxJobs[]): string[] {
  const out = new Map<string, string>();
  for (const s of later) {
    for (const [key, text] of s.finished) if (!baseline.finished.has(key)) out.set(key, text);
    for (const [key, text] of s.active) out.set(key, text);
  }
  return [...out.values()];
}

/** The paths of the fields that differ between two reads of a settings file, never their values. */
export function changedFields(before: unknown, after: unknown, at = ''): string[] {
  if (isDeepStrictEqual(before, after)) return [];
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(before) || !isObject(after)) return [at || 'the whole file'];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .flatMap((k) => changedFields(before[k], after[k], at ? `${at}.${k}` : k));
}

// --- R5.43 -----------------------------------------------------------------------------------

/** The part of nibfin-host's own `status.json` that nothing else on the host shows. */
export interface HostFeed {
  link: { state: string; since?: string };
  /** Busy slots by provider. */
  busy: Record<string, number>;
}

/** Parses what `nibfin host status` printed; a missing or malformed field throws naming it. */
export function parseHostFeed(stdout: string): HostFeed {
  const bad = (field: string) => new Error(`nibfin host status printed no valid ${field}`);
  let v: { worker?: { state?: unknown; since?: unknown } | null; slots?: Record<string, { busy?: unknown } | null> | null } | null;
  try {
    v = JSON.parse(stdout) as typeof v;
  } catch {
    throw bad('JSON');
  }
  const { state, since } = v?.worker ?? {};
  if (typeof state !== 'string') throw bad('worker.state');
  if (since !== undefined && typeof since !== 'string') throw bad('worker.since');
  if (typeof v?.slots !== 'object' || v.slots === null) throw bad('slots');
  const busy: Record<string, number> = {};
  for (const [provider, s] of Object.entries(v.slots)) {
    if (typeof s?.busy !== 'number') throw bad(`slots.${provider}.busy`);
    busy[provider] = s.busy;
  }
  return { link: since === undefined ? { state } : { state, since }, busy };
}

/** What the host itself shows of nibfin-host, beside `status`. */
export interface HostReads {
  /** The station's concurrent jobs the `nibfin` step added. */
  count: number;
  settings: Read<HostSettings | undefined>;
  /** The user service's state, and the command that gave it. */
  service: Read<string>;
  serviceCommand: string;
  /** `nibfin host status` right before and right after the status calls. */
  feeds: Read<HostFeed>[];
  feedCommand: string;
}

/** R5.43 in one JSON view: the host, nibfin-host, its station (concurrent jobs and busy jobs), the logins and the Worker's connection and queue. */
export function judgeHost(c: Check, v: View, host: HostReads): void {
  const fail = (problem: string) => c.fail('R5.43', `${v.command}: ${problem}`);
  const unread = (problem: string) => c.unjudged('R5.43', `${v.command}: ${problem}`);
  const that = (ok: boolean, problem: string) => c.that(ok, 'R5.43', `${v.command}: ${problem}`);
  const { status } = v;
  const h = status.nibfinHost;
  const errors = [status.error, status.hostError].filter((e) => e !== undefined).map(errorLine);
  that(
    status.path === 'worker' && status.source === 'host' && status.host === 'present',
    `nibfin.path, source and host are ${status.path}, ${status.source ?? 'missing'} and ${status.host}, expected worker, host and present${errors.length ? ` (${errors.join(', ')})` : ''}`,
  );
  that(v.data.host?.host?.running === true, `host.host.running is ${String(v.data.host?.host?.running)}, expected true`);
  const login = (v.data.host?.providers ?? []).find((p) => p.provider === 'claude');
  that(
    login?.loggedIn === true,
    `host.providers shows claude ${login ? `not logged in${because(login.error)}` : 'not at all'}, expected logged in`,
  );
  const down = downProblem(status);
  that(down === undefined, `host.nibfinHost does not show a connected nibfin-host: ${down}`);
  if (!h) return;
  that(h.error === undefined, `host.nibfinHost.error is ${h.error ? errorLine(h.error) : ''}`);

  const total = h.slots.reduce((n, s) => n + s.total, 0);
  that(total === host.count, `host.nibfinHost.slots gives the station ${total} concurrent jobs, expected the ${host.count} that station add was given`);
  if ('error' in host.settings) unread(`host.nibfinHost was not compared with settings.json: ${host.settings.error}`);
  else if (!host.settings.value) unread('host.nibfinHost was not compared with settings.json: the file does not exist');
  else {
    const set = host.settings.value;
    for (const field of ['name', 'worker', 'image'] as const) {
      const equal = field === 'worker' && h.worker !== undefined ? sameUrl(h.worker, String(set.worker)) : h[field] === set[field];
      that(
        equal && h[field] !== undefined,
        `host.nibfinHost.${field} is ${h[field] ?? 'missing'}, but settings.json has ${String(set[field])}`,
      );
    }
    const providers = (set.providers ?? {}) as Record<string, { slots?: unknown } | null>;
    for (const p of new Set([...Object.keys(providers), ...h.slots.map((s) => s.provider)])) {
      const entry = providers[p];
      const want = entry ? (entry.slots ?? set.slots ?? 0) : 0;
      const got = h.slots.find((s) => s.provider === p)?.total ?? 0;
      that(got === want, `host.nibfinHost.slots gives ${p} ${got} concurrent jobs, but settings.json has ${String(want)}`);
    }
  }

  if ('error' in host.service) unread(`host.nibfinHost.service was not compared with the host: ${host.service.error}`);
  else
    that(
      h.service === host.service.value,
      `host.nibfinHost.service is ${h.service ?? 'missing'}, but ${host.serviceCommand} printed ${host.service.value}`,
    );

  const feeds: HostFeed[] = [];
  for (const f of host.feeds) {
    if ('error' in f) unread(`host.nibfinHost.link and busy jobs were not compared with the host: ${f.error}`);
    else feeds.push(f.value);
  }
  if (feeds.length === host.feeds.length) {
    const linkText = (l: { state: string; since?: string } | undefined) => (l ? `${l.state} since ${l.since ?? 'no time'}` : 'missing');
    that(
      feeds.some((f) => f.link.state === h.link?.state && f.link.since === h.link.since),
      `host.nibfinHost.link is ${linkText(h.link)}, but ${host.feedCommand} printed ${feeds.map((f) => linkText(f.link)).join(' before and ')} after the status calls`,
    );
    // A job can start between the two reads, so either of them may have the view's count.
    for (const p of new Set([...feeds.flatMap((f) => Object.keys(f.busy)), ...h.slots.map((s) => s.provider)])) {
      const got = h.slots.find((s) => s.provider === p)?.busy ?? 0;
      that(
        feeds.some((f) => (f.busy[p] ?? 0) === got),
        `host.nibfinHost.slots shows ${got} busy ${p} jobs, but ${host.feedCommand} printed ${feeds.map((f) => f.busy[p] ?? 0).join(' before and ')} after the status calls`,
      );
    }
  }

  const w = ownWorker(v);
  if (!w) {
    fail(`nibfin.workers does not list ${h.worker ?? 'a Worker'}, the one in host.nibfinHost.worker; it lists ${status.workers.map((x) => x.url).join(', ') || 'none'}`);
    return;
  }
  that(w.queueError === undefined && w.queue !== undefined, `nibfin.workers[].queue of ${w.url} is ${w.queue ? 'given with an error' : 'missing'}${because(w.queueError)}`);
  const me = w.hosts?.find((x) => x.name === h.name);
  that(
    me?.online === true && w.statusError === undefined,
    `nibfin.workers[].hosts of ${w.url} shows ${h.name ?? 'this host'} ${me ? (me.online ? 'online' : 'offline') : 'not at all'}${because(w.statusError)}, expected online without an error`,
  );
}

/** R5.43 in the text output of a view; `status` is the JSON read beside it, whose fixed values the text must show. */
export function judgeHostText(c: Check, command: string, text: string, status: HostStatus): void {
  const that = (ok: boolean, problem: string) => c.that(ok, 'R5.43', `${command}: the text output ${problem}`);
  const h = status.nibfinHost;
  if (!h) return;
  const lines = text.split(/\r?\n/);
  const name = h.name;
  that(
    name !== undefined && lines.some((l) => /nibfin-host/i.test(l) && l.includes(name)),
    `has no nibfin-host line with the host's name ${name ?? '(missing in the JSON too)'}`,
  );
  const jobs = slotTotal(status);
  const busy = busyTotal(h);
  if (jobs > 0) {
    const expected = `expected ${jobs} concurrent jobs, ${busy} busy as in the JSON`;
    const station = lines.find((l) => /^\s*station:/i.test(l));
    if (station === undefined) that(false, `has no station line; ${expected}`);
    else
      that(
        new RegExp(`(?<!\\d)${jobs} concurrent jobs?(?!\\w)`, 'i').test(station) && new RegExp(`(?<!\\d)${busy} busy(?!\\w)`, 'i').test(station),
        `has the station line "${station.trim()}", ${expected}`,
      );
  }
  const url = h.worker?.replace(/\/$/, '');
  // A Worker's own lines end where the next Worker's begin.
  const starts = (l: string) => /\bWorker\s+https?:/i.test(l);
  const queued = lines.some((l, i) => {
    if (url === undefined || !starts(l) || !l.includes(url)) return false;
    const next = lines.findIndex((x, j) => j > i && starts(x));
    return lines.slice(i, next < 0 ? undefined : next).some((x) => /\bqueue:/i.test(x));
  });
  that(queued, `has no queue: line under Worker ${url ?? '(missing in the JSON too)'}`);
}

// --- R5.44 -----------------------------------------------------------------------------------

/** The fixture Issue, its blockers and its finished job, whose exit code comes from its container. */
export interface IssueWant {
  repo: string;
  number: number;
  blockers: { repo: string; number: number; state: string }[];
  job: IssueJob;
}

/** R5.44 for the fixture Issue in one JSON view: its blockers, and its finished job as the Worker recorded it. */
export function judgeIssue(c: Check, v: View, issues: ViewIssue[] | null | undefined, want: IssueWant): void {
  const { job } = want;
  const at = `${v.command}: ${want.repo}#${want.number}`;
  const that = (ok: boolean, problem: string) => c.that(ok, 'R5.44', `${at} ${problem}`);
  const issue = issues?.find((i) => i.number === want.number);
  if (!that(issue !== undefined, 'is not listed') || !issue) return;
  const blockers = issue.blockedBy ?? [];
  that(
    want.blockers.every((b) => blockers.some((x) => same(x.repo, b.repo) && x.number === b.number && same(x.state, b.state))),
    `has blockedBy ${JSON.stringify(blockers.map((b) => `${b.repo}#${b.number} ${b.state}`))}, expected ${want.blockers.map((b) => `${b.repo}#${b.number} ${b.state}`).join(' and ')}`,
  );
  that(issue.jobsError === undefined, `has jobsError${because(issue.jobsError)}`);

  const w = ownWorker(v);
  const isJob = (x: { stage: string; startedAt: string }) => x.stage === job.stage && x.startedAt === job.startedAt;
  let record: WorkerRecord | undefined;
  try {
    if (!w) throw new Error("nibfin.workers does not list nibfin-host's Worker");
    record = workerRecords(v.status, w).find((r) => same(r.repo, want.repo) && r.issue === want.number && isJob(r));
  } catch (error) {
    c.unjudged('R5.44', `${at} has no record to compare its jobs with: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const text = (x: { stage: string; host?: string; startedAt: string; endedAt?: string; result?: string } | undefined) =>
    x ? `${x.stage} on ${x.host ?? 'no host'}, started ${x.startedAt}, ended ${x.endedAt ?? 'never'}, ${x.result ?? 'no result'}` : 'missing';
  const jobs = issue.jobs ?? [];
  const shown = jobs.find((j) => j.state === 'done' && isJob(j));
  that(
    record !== undefined && shown !== undefined && text(shown) === text(record),
    `has in jobs the finished ${job.stage} job started ${job.startedAt ?? 'at an unknown time'} as ${text(shown)}, and nibfin.workers[].records has it as ${text(record)}; jobs has ${jobs.map((j) => `${j.stage} ${j.state}`).join(', ') || 'none'}`,
  );
  if (shown)
    that(
      (shown.result === 'success') === (job.exitCode === 0),
      `has in jobs the result ${shown.result ?? 'none'} for ${job.stage} job ${job.id ?? ''}, but its container exited ${job.exitCode ?? 'without a known code'} in Podman's event log`,
    );
}

/** The Issue number a line of text status starts. Blocker and job lines belong to the Issue above them, whatever number they name. */
const issueOf = (l: string) => (/\bblocked by\b|\bjob\b/i.test(l) ? undefined : /#(\d+)\b/.exec(l)?.[1]);

/** The Issue numbers of the Issue lines among these lines of text status. */
export const textIssueNumbers = (lines: string[]): number[] =>
  lines.flatMap((l) => {
    const n = issueOf(l);
    return n === undefined ? [] : [Number(n)];
  });

/**
 * The header of `repo`'s own Issue section in the person text view, with the lines under it up to the
 * next line indented no deeper than the header. `gh nibfin status` prints that header as a line of the
 * repository's name alone, so a `registered:`, `diagnostic`, `job`, nibfin-host or Worker line that
 * only mentions the repository is never taken for it. Undefined without a header line, which is not
 * the same as a header with nothing under it.
 */
export function findRepoSection(text: string, repo: string): { header: string; lines: string[] } | undefined {
  const lines = text.split(/\r?\n/);
  // The whole line is the name, which may follow `github.com/`; surrounding whitespace does not count.
  const alone = new RegExp(`^(?:github\\.com/)?${literal(repo)}$`, 'i');
  const header = lines.findIndex((l) => alone.test(l.trim()));
  if (header < 0) return undefined;
  const indent = (l: string) => l.length - l.trimStart().length;
  const depth = indent(lines[header] as string);
  const rest = lines.slice(header + 1);
  const end = rest.findIndex((l) => l.trim() !== '' && indent(l) <= depth);
  return { header: lines[header] as string, lines: end < 0 ? rest : rest.slice(0, end) };
}

/**
 * The lines the person text view lists under `repo`. Without its header line there are none, so
 * another repository's Issue of the same number is never taken for it.
 */
export const repoSection = (text: string, repo: string): string[] => findRepoSection(text, repo)?.lines ?? [];

/**
 * R5.44 in text output: a job line of the stage between the Issue's line and the next Issue's, among
 * `lines`, which must have other repositories' names hidden because a failure quotes them. When the
 * Issue has no line there, nothing is recorded and the numbers that are listed are returned, because
 * what an absent Issue means depends on how the view was built.
 */
export function judgeIssueText(c: Check, command: string, lines: string[], want: IssueWant): { missing: number[] } | undefined {
  const at = lines.flatMap((l, i) => (issueOf(l) === String(want.number) ? [i] : []));
  if (!at.length) return { missing: textIssueNumbers(lines) };
  const under = at.map((i) => {
    const next = lines.findIndex((x, j) => j > i && issueOf(x) !== undefined);
    return lines.slice(i + 1, next < 0 ? undefined : next);
  });
  const stage = new RegExp(`\\b${literal(want.job.stage)}\\b`);
  if (under.flat().some((x) => /\bjob\b/i.test(x) && stage.test(x))) return undefined;
  const shown = under
    .flat()
    .map((x) => x.trim())
    .filter(Boolean)
    .join(' | ');
  const quoted = shown ? `the lines under it are: ${tail({ stdout: shown, stderr: '' })}` : 'there are no lines under it';
  c.fail('R5.44', `${command}: #${want.number} is listed, but no line under it is a job line of the ${want.job.stage} stage; ${quoted}`);
  return undefined;
}

// --- R5.46 -----------------------------------------------------------------------------------

/** What `GET /repos/{owner}/{repo}` gives the same login: its permission, or that the repository is not there. */
export type Access = { permission: string } | 'gone';

const LEVELS = [['admin', 'ADMIN'], ['maintain', 'MAINTAIN'], ['push', 'WRITE'], ['triage', 'TRIAGE'], ['pull', 'READ']] as const;

/** The highest permission of a REST `permissions` object, as status names it. */
export const permissionOf = (p: Record<string, boolean> | undefined): string =>
  LEVELS.find(([key]) => p?.[key] === true)?.[1] ?? 'none';

/** The repositories this view's Worker has registered, or why they are not known. */
export function registeredRepos(v: View): Read<string[]> {
  const w = ownWorker(v);
  if (!w) return { error: `${v.command}: nibfin.workers does not list nibfin-host's Worker` };
  if (w.reposError) return { error: `${v.command}: nibfin.workers[].reposError of ${w.url} is ${errorLine(w.reposError)}` };
  return { value: w.repos };
}

/**
 * R5.46 in one JSON view: the list has only registered repositories, both sandboxes, and every
 * nameable registered one with the permission GitHub reports. Others are never requested from
 * GitHub, so whether one of those is missing is not judged.
 */
export function judgeRepos(c: Check, v: View, sandboxes: string[], names: RepoNames, access: Map<string, Read<Access>>): void {
  const that = (ok: boolean, problem: string) => c.that(ok, 'R5.46', `${v.command}: ${problem}`);
  const listed = v.data.nibfinRepos ?? [];
  that(v.data.nibfinReposError === undefined, `nibfinReposError is${because(v.data.nibfinReposError)}`);
  for (const s of sandboxes)
    that(listed.some((r) => same(r.repo, s)), `nibfinRepos does not list ${s}; it lists ${listRepos(listed.map((r) => r.repo), names)}`);

  const registered = registeredRepos(v);
  if ('error' in registered) {
    c.unjudged('R5.46', `nibfinRepos was not compared with the registrations: ${registered.error}`);
    return;
  }
  const extra = listed.map((r) => r.repo).filter((r) => !registered.value.some((x) => same(x, r)));
  that(!extra.length, `nibfinRepos lists ${listRepos(extra, names)}, which nibfin.workers[].repos does not have`);
  for (const repo of registered.value.filter((r) => names.nameable.has(r.toLowerCase()))) {
    const call = `GitHub GET /repos/${repo}`;
    const got = access.get(repo.toLowerCase()) ?? { error: `${call} was not read` };
    if ('error' in got) {
      c.unjudged('R5.46', `${v.command}: nibfinRepos was not compared with GitHub for ${repo}: ${got.error}`);
      continue;
    }
    if (got.value === 'gone') {
      // A public repository can have gone since it was listed; a sandbox cannot.
      that(!sandboxes.some((s) => same(repo, s)), `${call} answers 404 for a registered sandbox`);
      continue;
    }
    const entry = listed.find((r) => same(r.repo, repo));
    that(
      entry !== undefined && same(entry.permission, got.value.permission),
      `nibfinRepos ${entry ? `gives ${repo} the permission ${String(entry.permission)}` : `does not list the registered ${repo}`}, but ${call} gives this login ${got.value.permission}`,
    );
  }
}

// --- R5.49 -----------------------------------------------------------------------------------

const recordText = (r: WorkerRecord | undefined) =>
  r
    ? `${r.stage} of ${r.repo}${r.issue === undefined ? `@${r.sha ?? 'no commit'}` : `#${r.issue}`} on ${r.host}, started ${r.startedAt}, ended ${r.endedAt}, ${r.result}`
    : 'missing';

/** R5.49 in the repository view: the open Issues, the registration and the Repository's latest job. */
export function judgeRepoView(c: Check, v: View<RepoView>, repo: string, open: number[], job: IssueJob): void {
  const that = (ok: boolean, problem: string) => c.that(ok, 'R5.49', `${v.command}: ${problem}`);
  const listed = (v.data.issues ?? []).map((i) => i.number);
  for (const n of open) that(listed.includes(n), `issues does not list open Issue #${n}`);
  const { registered, registration, registeredError, lastJob, lastJobError } = v.data;
  that(
    registered === true && registeredError === undefined,
    `registered is ${String(registered)}${because(registeredError)}, expected true without registeredError`,
  );
  const url = v.status.nibfinHost?.worker;
  that(
    registration?.worker !== undefined && sameUrl(registration.worker, url),
    `registration.worker is ${registration?.worker ?? 'missing'}, expected ${url ?? 'the one'} of host.nibfinHost.worker`,
  );
  that(lastJobError === undefined, `lastJobError is${because(lastJobError)}`);
  const w = ownWorker(v);
  let records: WorkerRecord[];
  try {
    if (!w) throw new Error("nibfin.workers does not list nibfin-host's Worker");
    records = workerRecords(v.status, w).filter((r) => same(r.repo, repo));
  } catch (error) {
    c.unjudged('R5.49', `${v.command}: lastJob was not compared with the Worker's records: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const newest = Math.max(...records.map((r) => Date.parse(r.endedAt)));
  const latest = records.filter((r) => Date.parse(r.endedAt) === newest);
  that(
    lastJob !== undefined && latest.some((r) => recordText(r) === recordText(lastJob)),
    `lastJob is ${recordText(lastJob)}, but the newest of nibfin.workers[].records is ${latest.map(recordText).join(' or ') || 'missing'}`,
  );
  that(
    lastJob === undefined || Date.parse(lastJob.endedAt) >= Date.parse(job.endedAt ?? ''),
    `lastJob ended ${lastJob?.endedAt ?? 'never'}, before the ${job.stage} job of #${job.issue} that ended ${job.endedAt ?? 'at an unknown time'}`,
  );
}

// --- R5.50 -----------------------------------------------------------------------------------

/** A public repository as `GET /users/{owner}/repos` lists it. */
export interface PublicRepo {
  full_name: string;
  open_issues_count: number;
}

/** The public repository whose view shows one that is not registered: the one with the fewest open Issues, then by name. */
export function unregisteredRepo(listed: PublicRepo[], registered: string[], sandboxes: string[]): string | undefined {
  const taken = [...registered, ...sandboxes];
  return listed
    .filter((r) => !taken.some((x) => same(x, r.full_name)))
    .sort((a, b) => a.open_issues_count - b.open_issues_count || (a.full_name < b.full_name ? -1 : 1))[0]?.full_name;
}

/** R5.50, registered means adopted: a sandbox has no Nibfin file, yet it is registered and in the list. */
export function judgeAdopted(c: Check, v: View, repo: string, names: RepoNames): void {
  const w = ownWorker(v);
  const listed = (v.data.nibfinRepos ?? []).map((r) => r.repo);
  const registered = w !== undefined && listsRepo(w, repo);
  c.that(
    registered && listed.some((r) => same(r, repo)),
    'R5.50',
    `${v.command}: ${repo} has no Nibfin workflow file and is ${registered ? '' : 'not '}in nibfin.workers[].repos${because(w?.reposError)}; nibfinRepos lists ${listRepos(listed, names)}, expected it in both`,
  );
}

/** R5.50, not registered means not adopted: the view of a Repository the Worker does not list. */
export function judgeUnregistered(c: Check, repo: string, own: { command: string; data: RepoView }, views: View[]): void {
  const { registered, registration, registeredError } = own.data;
  c.that(
    registered === false && registration === undefined && registeredError === undefined,
    'R5.50',
    `${own.command}: registered is ${String(registered)}${because(registeredError)} and registration is ${registration ? 'given' : 'absent'}, expected false without registration and registeredError, as nibfin.workers[].repos does not list ${repo}`,
  );
  for (const v of [own, ...views])
    c.that(
      !(v.data.nibfinRepos ?? []).some((r) => same(r.repo, repo)),
      'R5.50',
      `${v.command}: nibfinRepos lists ${repo}, which nibfin.workers[].repos does not have`,
    );
}
