import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni, readHostState, readTask, userRuntimeDir } from '../../src/host/hoststate.ts';
import type { HostRun, LinuxHostState, WindowsHostState } from '../../src/host/hoststate.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, redact, tail } from '../lib/check.ts';
import { parseHelp } from '../lib/gh.ts';
import { nibfinFacts, whoami } from '../lib/github.ts';
import {
  commandOutput,
  downProblem,
  errorLine,
  hostText,
  logDeletedIssueJobs,
  parseHostStatus,
  readHostStatus,
  sameUrl,
  slotTotal,
  stationProviders,
  withoutDeletedIssueJobs,
  workerAt,
  workerOfOwner,
} from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { readHostPorts } from '../lib/listeners.ts';
import { requireProvider, writeStationProvider } from '../lib/runner-env.ts';
import { hostUnit, latestProviderRestart, restartHost, runnerHostOf } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { startTask } from '../lib/start-task.ts';
import { DEADLINE, remoteReads, remoteWait } from '../lib/waits.ts';
import { jobLine, leftoverWork, workerWork } from './automatic-idle.ts';
import type { LeftoverJob } from './automatic-idle.ts';
import { hideOutput, hideRepos } from './status-view-checks.ts';
import type { RepoNames } from './status-view-checks.ts';

export const hostRun =
  (ctx: RunContext): HostRun =>
    (argv, env) =>
      ctx.exec(argv, { env });

/** User units enabled now that were not enabled before station add. */
export function newEnabledUnits(before: LinuxHostState, now: LinuxHostState): string[] {
  const had = new Set(before.units.filter((u) => u.state === 'enabled').map((u) => u.name));
  return now.units.filter((u) => u.state === 'enabled' && !had.has(u.name)).map((u) => u.name);
}

export const newTasks = (before: WindowsHostState, now: WindowsHostState) =>
  now.tasks.filter((t) => !before.tasks.includes(t));

/** `.wslconfig` changes: keys whose value changed or vanished, and keys that appeared. */
export function wslconfigChanges(
  before: string | null,
  now: string | null,
): { changed: string[]; added: string[]; now: Record<string, Record<string, string>> } {
  const a = parseIni(before);
  const b = parseIni(now);
  const changed: string[] = [];
  const added: string[] = [];
  for (const [s, keys] of Object.entries(a))
    for (const [k, v] of Object.entries(keys)) if (b[s]?.[k] !== v) changed.push(`[${s}] ${k}`);
  for (const [s, keys] of Object.entries(b))
    for (const k of Object.keys(keys)) if (a[s]?.[k] === undefined) added.push(`[${s}] ${k}`);
  return { changed, added, now: b };
}

/**
 * How the Worker that nibfin-host names lists this host, as status read it with the host's own
 * key: `online` is undefined when the host is not listed or the list could not be read. `text`
 * names the Worker, the host and every host listed, or why there is no list.
 */
export function workerListing(status: HostStatus): { online?: boolean; text: string } {
  const h = status.nibfinHost;
  const w = workerAt(status, h?.worker);
  if (!w)
    return {
      text: `status lists no Worker at ${h?.worker ?? 'an address nibfin-host does not name'} (Workers listed: ${status.workers.map((x) => x.url).join(', ') || 'none'})`,
    };
  if (w.statusError || !w.hosts)
    return { text: `the hosts of the Worker ${w.url} could not be read: ${w.statusError ? errorLine(w.statusError) : 'status reports none and no error'}` };
  const online = w.hosts.find((x) => x.name === h?.name)?.online;
  const how = online === undefined ? 'does not list' : online ? 'lists as online' : 'lists as offline';
  const hosts = w.hosts.map((x) => `${x.name} (${x.online ? 'online' : 'offline'})`).join(', ') || 'none';
  return { online, text: `the Worker ${w.url} ${how} the host ${h?.name ?? 'without a name'}; its hosts: ${hosts}` };
}

/**
 * Re-reads status every 10 s until nibfin-host is connected and its Worker lists it online, since
 * the harness restarted it before (its switch to the scripted provider). Returns the last status
 * and, when the bound passed first, what was still missing. A failed status command throws at once.
 */
export async function waitConnected(host: RunnerHost): Promise<{ status: HostStatus; problem?: string }> {
  const start = host.now();
  let last: HostStatus | undefined;
  let failed = false;
  try {
    const status = await remoteWait(host, 'nibfin-host to be connected', DEADLINE.runnerOnline, 10_000, async () => {
      failed = true;
      last = await readHostStatus(host.ghNibfin);
      failed = false;
      return downProblem(last) === undefined && workerListing(last).online ? last : undefined;
    });
    return { status };
  } catch (error) {
    if (host.signal.aborted || failed || !last) throw error;
    const r = latestProviderRestart(host.facts);
    const restart = r
      ? `the ${r.step} step last restarted nibfin-host (to ${r.restart.provider}) at ${r.restart.restartedAt} and it was connected at ${r.restart.settledAt}`
      : 'no harness restart of nibfin-host was recorded before this check';
    const down = downProblem(last);
    return {
      status: last,
      problem: `nibfin-host is not connected to its Worker after ${Math.round((host.now() - start) / 1000)} s${down === undefined ? '' : `: ${down}`}; ${hostText(last)}; ${workerListing(last).text}; ${restart}`,
    };
  }
}

/** The value of the last `<key>:` line `station add` printed as its read-back, as text. */
export const printedValue = (stdout: string, key: string): string | undefined =>
  [...stdout.matchAll(new RegExp(`^[ \\t]*${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, 'gm'))].at(-1)?.[1];

/** What of the station a refused or failed `station add` must leave as it was: its job count, automatic flag and providers. */
export const stationShape = (status: HostStatus): string =>
  JSON.stringify({ jobs: slotTotal(status), auto: status.nibfinHost?.jobsAuto === true, providers: stationProviders(status).sort() });

const GIB = 1024 ** 3;
/** The kernel rounds a cgroup's memory.max down to a page. */
const PAGE_KB = 4;

/** The memory budget `gh nibfin status --json` reports (`host.memory`) and the station's verification positions. */
export interface Budget {
  totalKB: number;
  /** `slice`, `dedicated`, `machine` or `none`. */
  kind: string;
  limitKB: number;
  slice?: string;
  /** `host.nibfinHost.verification.total`, when nibfin-host reports it. */
  verification?: number;
}

function field(o: unknown, key: string, at: string): Record<string, unknown> {
  const v = (o as Record<string, unknown> | undefined)?.[key];
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new Error(`gh nibfin status --json: ${at}.${key} is missing or not an object`);
  return v as Record<string, unknown>;
}

function count(o: Record<string, unknown>, key: string, at: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`gh nibfin status --json: ${at}.${key} is missing or not a count`);
  return v;
}

/** Reads the memory budget part of `gh nibfin status --json`; a field it needs that is missing or malformed throws naming it. */
export function parseBudget(stdout: string): Budget {
  const host = field(JSON.parse(stdout), 'host', '');
  const memory = field(host, 'memory', 'host');
  const budget = field(memory, 'budget', 'host.memory');
  const kind = budget.kind;
  if (typeof kind !== 'string') throw new Error('gh nibfin status --json: host.memory.budget.kind is missing or not a string');
  const slice = budget.slice;
  if (slice !== undefined && typeof slice !== 'string') throw new Error('gh nibfin status --json: host.memory.budget.slice is not a string');
  const verification = (host.nibfinHost as Record<string, unknown> | undefined)?.verification;
  return {
    totalKB: count(memory, 'totalKB', 'host.memory'),
    kind,
    limitKB: count(budget, 'limitKB', 'host.memory.budget'),
    slice,
    verification:
      verification === undefined || verification === null
        ? undefined
        : count(verification as Record<string, unknown>, 'total', 'host.nibfinHost.verification'),
  };
}

/** One read of `status --json`: the printed JSON, its shared parse and the local memory budget. */
async function readLocal(host: RunnerHost): Promise<{ stdout: string; status: HostStatus; budget: Budget }> {
  const r = await host.ghNibfin(['status', '--json']);
  if (r.code !== 0) throw new Error(`gh nibfin status --json exited ${r.code}: ${commandOutput(r)}`);
  return { stdout: r.stdout, status: parseHostStatus(r.stdout), budget: parseBudget(r.stdout) };
}

/** Proposal R6.2: the default limit is the machine's memory less a reserve of max(4 GiB, 25%), in KiB. */
export function defaultLimitKB(totalKB: number): number {
  const total = totalKB * 1024;
  return Math.floor((total - Math.max(4 * GIB, Math.floor(total / 4))) / 1024);
}

/** Whether two limits in KiB are the same up to the page the kernel rounds down to. */
export const sameLimit = (a: number, b: number): boolean => Math.abs(a - b) <= PAGE_KB;

/** Proposal R5.79: the automatic job count, floor(limit / 2 GiB) less the verification positions, from 1 to 64. */
export const autoJobs = (limitKB: number, verification: number): number =>
  Math.min(64, Math.max(1, Math.floor((limitKB * 1024) / (2 * GIB)) - verification));

/** The counts that agree with R5.79 for a limit read as `limitKB`: the limit itself or one page more (the kernel rounded it down). */
export const autoJobsAccepted = (limitKB: number, verification: number): number[] => [
  ...new Set([autoJobs(limitKB, verification), autoJobs(limitKB + PAGE_KB, verification)]),
];

const notServing = (status: HostStatus) => `nibfin-host is not serving; ${hostText(status)}`;

/** Why the automatic run cannot be made however long the check waits (no limit to compute from, or no nibfin-host), or undefined. */
function waitingCannotHelp(status: HostStatus, budget: Budget): string | undefined {
  if (budget.kind !== 'slice' && budget.kind !== 'dedicated')
    return `the memory budget is ${budget.kind} (limit ${budget.limitKB} KiB), so the host has no limit this check can compute the count from`;
  const h = status.nibfinHost;
  // Without an entry but with a host error, status could not read the host, which can pass.
  if (h?.installed === false || (!h && !status.hostError)) return notServing(status);
  return undefined;
}

/** Why the budget or this machine's station keeps the automatic run from being made now, or undefined when only the Worker could. */
function stationNotReached(status: HostStatus, budget: Budget): string | undefined {
  const never = waitingCannotHelp(status, budget);
  if (never !== undefined) return never;
  const h = status.nibfinHost;
  if (!h || downProblem(status) !== undefined) return notServing(status);
  if (h.error) return `nibfin-host reports ${errorLine(h.error)}`;
  if (h.jobs.length || (h.shared?.busy ?? 0) > 0) return `the station is not idle; ${hostText(status)}`;
  return undefined;
}

/** Why the automatic run is not made now (it needs an idle station and Worker and a limit to compute from), or undefined when it can be. */
export function automaticNotReached(status: HostStatus, budget: Budget, owner: string): string | undefined {
  const station = stationNotReached(status, budget);
  if (station !== undefined) return station;
  const w = workerOfOwner(status, owner);
  if (!w?.queue) return `the queue of the Worker of ${owner} is not known${w?.queueError ? `: ${errorLine(w.queueError)}` : ''}`;
  if (w.queue.queued > 0 || w.queue.running > 0)
    return `the Worker ${w.url} has ${w.queue.queued} queued and ${w.queue.running} running job(s)`;
  return undefined;
}

/** `systemctl --user` of the host user, with the user manager's runtime directory the shell may not set. */
async function systemctlUser(ctx: RunContext, args: string[]): Promise<string> {
  const runtime = userRuntimeDir();
  const argv = ['systemctl', '--user', ...args];
  const r = await ctx.exec(argv, runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } });
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r, 300) || 'no output'}`);
  return r.stdout;
}

/**
 * Proposal R5.15: the service runs now and starts at login. Podman's generator makes the unit from
 * a Quadlet file and applies its `[Install]` section itself, so its file state is `generated`, never
 * `enabled`, and what starts it is that `default.target` wants it.
 */
async function checkUnit(c: Check, ctx: RunContext, unit: string): Promise<void> {
  const show = await systemctlUser(ctx, ['show', '-p', 'ActiveState', '-p', 'UnitFileState', '-p', 'WantedBy', unit]);
  const prop = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(show)?.[1]?.trim() ?? '';
  for (const [name, want] of [['ActiveState', 'active'], ['UnitFileState', 'generated']] as const)
    c.that(prop(name) === want, 'R5.15', `${unit} has ${name}=${prop(name) || '(empty)'}, expected ${want}`);
  const wanted = (text: string) => text.split(/\s+/).includes('default.target');
  if (wanted(prop('WantedBy'))) return;
  // systemd may not report the reverse dependency; the unit's own text then says it.
  const installed = [...(await systemctlUser(ctx, ['cat', unit])).matchAll(/^WantedBy=(.*)$/gm)].map((m) => m[1] ?? '');
  c.that(
    installed.some(wanted),
    'R5.15',
    `${unit} does not start at login: systemctl --user show has WantedBy=${prop('WantedBy') || '(empty)'} and systemctl --user cat has WantedBy=${installed.join(' ') || '(none)'}, expected default.target`,
  );
}

/** Proposal R6.33: nibfin-host opens no inbound port. Returns the entry for a check that could not be reached. */
async function checkPorts(c: Check, host: RunnerHost, userId: number): Promise<string | undefined> {
  const ports = await readHostPorts(host, userId);
  c.that(!ports.published.length, 'R6.33', `the container ${ports.container} publishes ${ports.published.join(', ')}; nibfin-host must open no inbound port`);
  if (!ports.listening)
    return `whether nibfin-host listens on a port (R6.33): the container ${ports.container} has network mode ${ports.networkMode}, so its listening sockets cannot be told from the host's`;
  c.that(
    !ports.listening.length,
    'R6.33',
    `the container ${ports.container} (network mode ${ports.networkMode}) listens on ${ports.listening.join(', ')}; nibfin-host must only connect out`,
  );
  return undefined;
}

/** Finds a program on the host PATH (argv-only `which`). */
async function which(ctx: RunContext, program: string): Promise<string> {
  const r = await ctx.exec(['which', program]);
  const p = r.stdout.trim().split('\n')[0];
  if (r.code !== 0 || !p) throw new Error(`${program} is not on the host PATH`);
  return p;
}

/** Proposal R5.26's range and R5.103's exclusion: refused before anything is read or written, so the station stays as it was. */
async function checkRefusals(c: Check, ctx: RunContext, host: RunnerHost): Promise<void> {
  const before = stationShape(await readHostStatus(host.ghNibfin));
  for (const jobs of ['0', '65']) {
    const r = await ctx.ghNibfin(['station', 'add', 'claude', '--jobs', jobs, '--yes']);
    const out = `${r.stdout}\n${r.stderr}`;
    c.that(
      r.code !== 0 && /invalid_argument/.test(out) && /jobs/i.test(out),
      'R5.26',
      `station add claude --jobs ${jobs} --yes must be refused as invalid_argument naming --jobs (1 to 64 or auto); it exited ${r.code}: ${tail(r, 300)}`,
    );
  }
  const both = await ctx.ghNibfin(['station', 'add', 'claude', '--memory', '4G', '--dedicated', '--yes']);
  c.that(
    both.code !== 0,
    'R5.103',
    `station add claude --memory 4G --dedicated --yes exited 0; --memory and --dedicated exclude each other: ${tail(both, 300)}`,
  );
  const after = stationShape(await readHostStatus(host.ghNibfin));
  c.that(after === before, 'R5.26', `a refused station add changed the station from ${before} to ${after}`);
}

/** Proposal R5.28 on Linux: nibfin.slice carries the R6.2 default limit. Returns the entry for a check that could not be reached. */
async function checkSlice(c: Check, ctx: RunContext, host: RunnerHost): Promise<{ note?: string; limit?: string }> {
  const { budget } = await readLocal(host);
  if (budget.kind !== 'slice')
    return { note: `the Linux resource limit (R5.28): status reports the memory budget as ${budget.kind} (limit ${budget.limitKB} KiB), not a nibfin.slice, so the user slice's limit cannot be judged` };
  c.that(budget.slice === 'nibfin.slice', 'R5.28', `the budget names the slice ${budget.slice ?? '(none)'}, expected nibfin.slice`);
  const want = defaultLimitKB(budget.totalKB);
  c.that(
    sameLimit(budget.limitKB, want),
    'R5.28',
    `the limit status reports is ${budget.limitKB} KiB, expected the host's ${budget.totalKB} KiB less max(4 GiB, 25%) = ${want} KiB (Proposal R6.2)`,
  );
  const show = await systemctlUser(ctx, ['show', 'nibfin.slice', '-p', 'MemoryMax']);
  const bytes = /^MemoryMax=(\d+)$/m.exec(show)?.[1];
  c.that(
    bytes !== undefined && sameLimit(Math.floor(Number(bytes) / 1024), budget.limitKB),
    'R5.28',
    `systemctl --user show nibfin.slice has MemoryMax=${bytes ?? (show.trim() || '(empty)')}, expected the limit status reports, ${budget.limitKB} KiB`,
    bytes === undefined,
  );
  return { limit: `${budget.limitKB} KiB` };
}

const LEFT_OUT: Record<LeftoverJob['why'], string> = {
  offline: 'its host is offline, so it cannot run on this station',
  deleted: 'GitHub answers 410 (deleted) for its Issue',
};

/**
 * Re-reads status every 10 s, for a bounded time, until the automatic run can be made: work left by
 * what ran before, on the station or in the owner's Worker, ends by itself. Returns undefined then,
 * and otherwise why the run is not made, with every job that remains when the time ran out. Work
 * that cannot run on this station is not waited for: a job held for a deleted sandbox Issue, and in
 * the Worker also a job of another, offline host, and a job queued behind either. It is only left
 * out of the judgement; nothing is removed or changed.
 */
async function waitForAutomatic(host: RunnerHost, owner: string): Promise<string | undefined> {
  const { execution, peer } = host.sandbox;
  // The reason and the log line list jobs and can be public, so only the sandboxes are named.
  const names: RepoNames = {
    owner: execution.split('/')[0] as string,
    nameable: new Set([execution, peer].map((r) => r.toLowerCase())),
    seen: new Set(),
  };
  const masked = (text: string) => redact(hideRepos(text, names));
  let printed = '';
  const hidden: RunnerHost = {
    ...host,
    ghNibfin: async (args) => {
      const r = await host.ghNibfin(args);
      printed = r.stdout;
      return hideOutput(r, names);
    },
  };
  const start = host.now();
  let logged = false;
  const reads = await remoteReads(
    hidden,
    DEADLINE.quiesce,
    10_000,
    async (): Promise<{ final: boolean; why?: string }> => {
      // Parsed from the masked output first, so a command or parse error names no other repository.
      const now = await readLocal(hidden);
      // Judged on the output as printed, because masked names of different repositories can be equal.
      const judged = { stdout: printed, status: parseHostStatus(printed) };
      const { status: counted, deleted, unconfirmed } = await withoutDeletedIssueJobs(host.github, host.sandbox, judged.status, host.signal);
      const notReached = automaticNotReached(counted, now.budget, owner);
      const stationReady = stationNotReached(counted, now.budget) === undefined;
      const left = notReached !== undefined && stationReady ? leftoverWork(judged, owner, deleted) : undefined;
      if (notReached === undefined || left) {
        logDeletedIssueJobs((m) => host.log(masked(m)), deleted);
        if (left)
          host.log(masked(`not counted for the automatic job count: ${left.map((l) => `${jobLine(l.job)} (${LEFT_OUT[l.why]})`).join('; ')}`));
        return { final: true };
      }
      // A message about the station quotes it as reported, with the held jobs that were left out.
      const why = stationReady ? masked(notReached) : (stationNotReached(now.status, now.budget) as string);
      if (waitingCannotHelp(now.status, now.budget) !== undefined) return { final: true, why };
      const station = hostText(now.status);
      const held = [why, workerWork(now, owner), ...[...unconfirmed.values()].map(masked), ...(why.includes(station) ? [] : [station])].join('; ');
      if (!logged)
        host.log(`the automatic job count (R5.79) waits up to ${DEADLINE.quiesce / 1000} s for an idle station and Worker: ${held}`);
      logged = true;
      return { final: false, why: held };
    },
    (read) => read.final,
  );
  const last = reads.at(-1) as (typeof reads)[number];
  const { final, why } = last.value;
  if (why === undefined || final) return why;
  return `still not idle after ${Math.round((last.at - start) / 1000)} s: ${why}`;
}

/** What the R5.79 part leaves to the run: the summary text, and the problem of putting the station back, if any. */
interface Automatic {
  summary?: string;
  /** Set when putting the station back failed; the restore ran whenever the automatic `station add` was issued. */
  restore?: string;
  failure?: unknown;
}

/**
 * Proposal R5.79 on Linux: `station add claude --jobs auto` computes the job count from the limit
 * status reports. It runs only when the station and the Worker have no work that can still run, which
 * it waits for (Proposal R8.27: the command gives the station `claude` beside `scripted`), and the
 * station is put back to the provisioning count on `scripted` before this returns, whatever the run
 * did.
 */
async function checkAutomatic(
  c: Check,
  ctx: RunContext,
  host: RunnerHost,
  login: string,
  n: number,
  dir: string | undefined,
  notReached: string[],
): Promise<Automatic> {
  if (dir === undefined) {
    notReached.push('the automatic job count (R5.79): no directory outside any Repository was recorded to run station add in');
    return {};
  }
  const why = await waitForAutomatic(host, login);
  if (why !== undefined) {
    notReached.push(`the automatic job count (R5.79): ${why}; station add --jobs auto was not run`);
    return {};
  }
  const out: Automatic = {};
  try {
    const r = await ctx.ghNibfin(['station', 'add', 'claude', '--jobs', 'auto', '--yes'], { cwd: dir });
    if (c.that(r.code === 0, 'R5.79', `station add claude --jobs auto --yes exited ${r.code}: ${tail(r, 300)}`)) {
      c.that(
        printedValue(r.stdout, 'jobsAuto') === 'true',
        'R5.79',
        `station add claude --jobs auto printed jobsAuto: ${printedValue(r.stdout, 'jobsAuto') ?? '(no line)'}, expected true`,
      );
      const { problem } = await waitConnected(host);
      if (problem !== undefined) c.fail('R5.79', problem);
      const now = await readLocal(host);
      const h = now.status.nibfinHost;
      c.that(
        h?.jobsAuto === true,
        'R5.79',
        `status reports the station's job count as ${h?.jobsAuto === true ? 'automatic' : 'fixed'} after --jobs auto; ${hostText(now.status)}`,
      );
      const printed = printedValue(r.stdout, 'verificationSlots');
      const v = now.budget.verification ?? (printed !== undefined && /^\d+$/.test(printed) ? Number(printed) : undefined);
      if (v === undefined)
        c.unjudged(
          'R5.79',
          'neither status (host.nibfinHost.verification.total) nor station add (verificationSlots:) names the verification positions, so the automatic count cannot be computed',
        );
      else {
        const want = autoJobsAccepted(now.budget.limitKB, v);
        const got = slotTotal(now.status);
        c.that(
          want.includes(got),
          'R5.79',
          `the automatic station has ${got} concurrent jobs; expected ${want.join(' or ')} = floor(${now.budget.limitKB} KiB / 2 GiB) - ${v} verification, from 1 to 64`,
        );
        out.summary = `--jobs auto gave ${got} concurrent jobs (limit ${now.budget.limitKB} KiB, ${v} verification)`;
      }
    }
  } catch (e) {
    out.failure = e;
  }
  const problems: string[] = [];
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      problems.push(`${what}: ${message(e).replace(/^run state: /, '')}`);
    }
  };
  // The count and the provider are put back first and the waits come after, so an abort leaves them issued.
  await step(`station add claude --jobs ${n} --yes`, async () => {
    const r = await ctx.ghNibfin(['station', 'add', 'claude', '--jobs', String(n), '--yes'], { cwd: dir });
    if (r.code !== 0) throw new Error(`exited ${r.code}: ${tail(r, 300)}`);
  });
  await step('writing the scripted provider', () => writeStationProvider(host, 'scripted', n));
  await step('restarting nibfin-host', async () => void (await restartHost(host)));
  await step('reading the station back', async () => {
    await requireProvider(host, 'scripted', n);
    const { status, problem } = await waitConnected(host);
    if (problem !== undefined) throw new Error(problem);
    if (status.nibfinHost?.jobsAuto === true || slotTotal(status) !== n)
      throw new Error(
        `the station has ${slotTotal(status)} concurrent jobs (${status.nibfinHost?.jobsAuto === true ? 'automatic' : 'fixed'}), expected ${n} fixed; ${hostText(status)}`,
      );
  });
  if (problems.length) out.restore = problems.join('; ');
  return out;
}

export const runnerAddSetup: Scenario = {
  id: 'runner-add-setup',
  rules: ['R5.25', 'R5.26', 'R5.27', 'R5.28', 'R5.29', 'R5.79', 'R5.103', 'R5.13', 'R5.15', 'R6.33'],
  platforms: ['linux', 'windows'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const facts = nibfinFacts(ctx);
    const notReached: string[] = [];
    // How many concurrent jobs the nibfin step asked for.
    const n = facts.runnerCount;
    const { peer } = ctx.sandbox;

    const order = facts.commands.map((x) => x.args.slice(0, 2).join(' '));
    c.that(
      order[0] === 'station add' &&
        order[1] === 'init --yes' &&
        order[2] === `init -R` &&
        facts.commands.slice(0, 3).every((x) => x.code === 0),
      'R5.25',
      `expected station add, then init, then init -R ${peer}, each exiting 0; saw ${facts.commands.map((x) => `${x.args.join(' ')} → ${x.code}`).join(', ')}`,
    );

    const me = await whoami(ctx.github);
    const unit = hostUnit(me.id);
    const host = runnerHostOf(ctx);
    const { status, problem } = await waitConnected(host);
    const h = status.nibfinHost;
    if (problem !== undefined) c.fail('R5.29', problem);

    const add = facts.commands[0];
    const printedJobs = printedValue(add?.stdout ?? '', 'jobs');
    const printedAuto = printedValue(add?.stdout ?? '', 'jobsAuto');
    c.that(
      printedJobs === String(n) && printedAuto === 'false',
      'R5.26',
      `station add claude --jobs ${n} printed ${printedJobs === undefined ? `no jobs: line (${tail(add ?? { stdout: '', stderr: '' }, 300) || 'no output'})` : `jobs: ${printedJobs}, jobsAuto: ${printedAuto ?? '(no line)'}`}, expected jobs: ${n} and jobsAuto: false`,
    );
    c.that(
      slotTotal(status) === n && h?.jobsAuto !== true,
      'R5.26',
      `status reports ${slotTotal(status)} concurrent jobs${h?.jobsAuto === true ? ' (automatic)' : ''} after station add claude --jobs ${n}, expected ${n} fixed; ${hostText(status)}`,
    );

    c.that(h?.installed === true && h.service === 'active', 'R5.29', `nibfin-host must be installed with an active service after station add; ${hostText(status)}`);
    if (facts.hostBefore.platform === 'linux') {
      const had = facts.hostBefore.units.find((u) => u.name === unit);
      c.that(!had, 'R5.29', `the host already had ${unit} (${had?.state}) before station add, so station add did not install it`, true);
    }
    c.that(
      add?.code === 0 && facts.runnerAddDir !== undefined,
      'R5.29',
      `station add exited ${add?.code ?? 'without a recorded code'} in ${facts.runnerAddDir ?? 'a directory that was not recorded'}; it must register the host from a directory outside any Repository`,
      add?.code === undefined || facts.runnerAddDir === undefined,
    );
    c.that(
      sameUrl(STAGING_WORKER_URL, h?.worker),
      'R5.29',
      `nibfin-host uses the Worker ${h?.worker ?? '(none named)'}, but the owner profile's Worker is ${STAGING_WORKER_URL}`,
    );

    await c.part('R6.33', async () => {
      const entry = await checkPorts(c, host, me.id);
      if (entry !== undefined) notReached.push(entry);
    });

    await c.part('R5.103', async () => {
      const help = await ctx.ghNibfin(['station', 'add', '--help']);
      const flags = parseHelp(help.stdout).flags.map((f) => f.name);
      const missing = ['jobs', 'memory', 'dedicated', 'verification-jobs', 'code'].filter((f) => !flags.includes(f));
      c.that(
        help.code === 0 && !missing.length,
        'R5.103',
        `station add --help lacks ${missing.map((f) => `--${f}`).join(', ') || 'nothing'} (exit ${help.code}; ${tail(help, 200)})`,
      );
    });
    await c.part('R5.26', () => checkRefusals(c, ctx, host));

    const run = hostRun(ctx);
    const now = await readHostState(run, ctx.target.platform);
    let slice: string | undefined;
    let auto: Automatic = {};
    let automaticError: unknown;
    if (now.platform === 'linux' && facts.hostBefore.platform === 'linux') {
      const before = facts.hostBefore;
      await c.part('R5.15', () => checkUnit(c, ctx, unit));
      c.that(now.linger === 'yes', 'R5.15', `Linger is "${now.linger}" for the host user, expected yes`);
      const sysAdded = now.systemFiles.filter((f) => !before.systemFiles.includes(f));
      const sysGone = before.systemFiles.filter((f) => !now.systemFiles.includes(f));
      c.that(
        !sysAdded.length && !sysGone.length,
        'R5.28',
        `/etc/systemd/system changed: added ${sysAdded.join(', ') || 'nothing'}, removed ${sysGone.join(', ') || 'nothing'}`,
      );
      await c.part('R5.28', async () => {
        const r = await checkSlice(c, ctx, host);
        slice = r.limit;
        if (r.note !== undefined) notReached.push(r.note);
      });

      await c.part('R5.27', async () => {
        // A PATH with gh (and git, which gh may need to find the repository) but no Podman.
        const bin = ctx.workPath('no-podman-bin');
        rmSync(bin, { recursive: true, force: true });
        mkdirSync(bin, { recursive: true });
        for (const p of ['gh', 'git']) symlinkSync(await which(ctx, p), join(bin, p));
        const stationBefore = stationShape(await readHostStatus(host.ghNibfin));
        // No --jobs: nothing else of the station would change (Proposal R5.26).
        const r = await ctx.ghNibfin(['station', 'add', 'claude', '--yes'], { env: { PATH: bin } });
        c.that(r.code !== 0, 'R5.27', `station add without Podman on PATH exited 0 (${tail(r, 300)})`);
        c.that(
          /podman/i.test(r.stdout + r.stderr),
          'R5.27',
          `station add without Podman does not name Podman: ${tail(r, 300)}`,
        );
        const after = await readHostStatus(host.ghNibfin);
        c.that(
          stationShape(after) === stationBefore,
          'R5.27',
          `station add without Podman changed the station from ${stationBefore} to ${stationShape(after)}; ${hostText(after)}`,
        );
      });

      // The last part: everything above judged the station as provisioning left it.
      try {
        auto = await checkAutomatic(c, ctx, host, me.login, n, facts.runnerAddDir, notReached);
      } catch (e) {
        automaticError = e;
      }
    }
    if (now.platform === 'windows' && facts.hostBefore.platform === 'windows') {
      const before = facts.hostBefore;
      await c.part('R5.27', async () => {
        const r = await ctx.exec(['podman', 'machine', 'inspect']);
        const state = r.code === 0 ? (JSON.parse(r.stdout) as { State?: string }[])[0]?.State : undefined;
        c.that(
          state === 'running',
          'R5.27',
          `podman machine is ${state ?? `not readable (${tail(r, 200)})`} after station add, expected running`,
          state === undefined,
        );
      });
      const w = wslconfigChanges(before.wslconfig, now.wslconfig);
      c.that(
        w.now.wsl2?.vmidletimeout === '-1',
        'R5.13',
        `.wslconfig [wsl2] vmIdleTimeout is ${w.now.wsl2?.vmidletimeout ?? 'absent'}, expected -1`,
      );
      const changedOther = w.changed.filter((k) => k !== '[wsl2] vmidletimeout');
      c.that(
        !changedOther.length,
        'R5.13',
        `.wslconfig settings that existed before station add changed: ${changedOther.join(', ')}`,
      );
      const addedOther = w.added.filter((k) => k !== '[wsl2] vmidletimeout');
      c.that(!addedOther.length, 'R5.28', `station add wrote other .wslconfig settings: ${addedOther.join(', ')}`);

      const tasks = newTasks(before, now);
      const details = await Promise.all(tasks.map(async (t) => ({ t, d: await readTask(run, t) })));
      const starter = startTask(details);
      if (
        c.that(
          !!starter,
          'R5.13',
          `no new scheduled task runs podman machine start (new tasks: ${tasks.join(', ') || 'none'})`,
        ) &&
        starter
      ) {
        const logon = starter.d.triggers.includes('MSFT_TaskLogonTrigger');
        const other = starter.d.triggers.some((t) => t !== 'MSFT_TaskLogonTrigger');
        c.that(
          logon && other,
          'R5.13',
          `task ${starter.t} triggers are ${starter.d.triggers.join(', ') || 'none'}; expected a logon trigger and one for resume from sleep`,
        );
      }
    }
    const failure = auto.failure ?? automaticError;
    if (failure !== undefined) {
      if (auto.restore === undefined) throw failure;
      throw new Error(`run state: restoring the station failed: ${auto.restore}; the scenario had also failed: ${message(failure)}`, { cause: failure });
    }
    const outcome = outcomeOf(
      c,
      notReached,
      `station add in ${facts.runnerAddDir} installed nibfin-host ${h?.name}, which is connected to the account's Worker ${h?.worker} with ${n} fixed concurrent jobs and no published or listening port${auto.summary ? `; ${auto.summary}` : ''}${slice ? `; nibfin.slice limits memory to ${slice}` : ''}; always-on setup applied on ${ctx.target.platform}`,
    );
    if (auto.restore === undefined) return outcome;
    const problem2 = `run state: restoring the station after the automatic count failed: ${auto.restore}`;
    return { status: 'failed', reason: outcome.status === 'failed' ? `${problem2}; the scenario had also failed: ${outcome.reason}` : problem2 };
  },
};
