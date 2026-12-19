import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import { MINUTE_MS } from '../../src/host/github.ts';
import { readHostState, readTask, userRuntimeDir } from '../../src/host/hoststate.ts';
import type { HostRun } from '../../src/host/hoststate.ts';
import { describeLimit, readCoreLimit, waitForCoreLimit } from '../../src/host/ratelimit.ts';
import type { CoreLimit } from '../../src/host/ratelimit.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, tail } from '../lib/check.ts';
import { parseRemaining } from '../lib/gh.ts';
import { nibfinFacts, whoami } from '../lib/github.ts';
import type { StartTaskRecord, TaskSeen } from '../lib/github.ts';
import { describeHold, finishHold, readHoldJob, removeHold, startHold } from '../lib/hold.ts';
import type { Hold, HoldJob } from '../lib/hold.ts';
import { unitFile } from '../lib/host-image.ts';
import { parseEvent } from '../lib/containers.ts';
import { hostText, readHostStatus, slotTotal } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { readSettings, restoreOwnerSlots, slotsToClaude } from '../lib/runner-env.ts';
import type { HostSettings } from '../lib/runner-env.ts';
import { hostContainer, hostUnit, runnerHostOf, waitForIdleRunners, withRunnerHistory } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { startsMachine } from '../lib/start-task.ts';
import { tryExec } from '../lib/vm.ts';
import { sleep } from '../lib/wait.ts';
import { hostRun, newTasks, wslconfigChanges } from './runner-add-setup.ts';

/**
 * How long the hold's Job runs. It must still run when the command waits for it, so it spans the
 * command's restart of nibfin-host and the reads before it.
 */
const HOLD_SECONDS = 300;

/** How often the status is read while the command runs; the interval the hold's own waits use. */
const DURING_MS = 5000;

/** Each task's actions and trigger kinds; a failed read is kept on that task and the others are still read. */
async function seen(run: HostRun, tasks: string[]): Promise<TaskSeen[]> {
  const out: TaskSeen[] = [];
  for (const name of tasks) {
    try {
      const d = await readTask(run, name);
      out.push({ name, actions: d.actions, triggers: d.triggers });
    } catch (error) {
      out.push({ name, error: message(error) });
    }
  }
  return out;
}

/** The task runs `podman machine start`, by the same match as the R5.12 and R5.13 scenarios. */
const isStart = (t: TaskSeen) => !!t.actions && t.actions.some(startsMachine);

export type StartTasks = { tasks: string[] } | { missing: 'unrecorded' | 'gone' | 'none' };

/**
 * The start tasks whose removal R5.16 checks: the one recorded right after station add when
 * it is still `present`, first, then every other start task new since before station add
 * (`fresh`), since the last removal must remove each of them. When there is none, it names
 * why: the recorded task is `gone`, the record found none (`unrecorded`), or there is no
 * usable record (`none`: no record, or only its read error).
 */
export function startTasksToCheck(o: { record?: StartTaskRecord; present: string[]; fresh: TaskSeen[] }): StartTasks {
  const tasks: string[] = [];
  const recorded = o.record?.task?.name;
  if (recorded !== undefined && o.present.includes(recorded)) tasks.push(recorded);
  for (const t of o.fresh) if (isStart(t) && !tasks.includes(t.name)) tasks.push(t.name);
  if (tasks.length) return { tasks };
  if (recorded !== undefined) return { missing: 'gone' };
  if (o.record && o.record.error === undefined) return { missing: 'unrecorded' };
  return { missing: 'none' };
}

/** A task for a reason: its name and actions (`execute arguments`), or its read error. */
export function describeTask(t: TaskSeen): string {
  if (t.error !== undefined) return `${t.name} (read error: ${t.error})`;
  const actions = (t.actions ?? []).map((a) => `${a.execute} ${a.arguments}`.trim());
  return `${t.name} (actions: ${actions.join('; ') || 'none'})`;
}

const describeAll = (ts: TaskSeen[]) => ts.map(describeTask).join(', ') || 'none';

/**
 * The R5.16 reason when no start task can be checked: which case it is and what was seen,
 * right after station add (the record) and when runner-remove started (`fresh`, and the
 * podman-named tasks that existed before station add, `older`).
 */
export function noStartTaskReason(o: {
  record?: StartTaskRecord;
  missing: 'unrecorded' | 'gone' | 'none';
  fresh: TaskSeen[];
  older: TaskSeen[];
}): string {
  const parts: string[] = [];
  const r = o.record;
  if (o.missing === 'gone' && r?.task)
    parts.push(
      `the recorded task ${describeTask(r.task)} was gone when runner-remove started; an earlier station removal may have removed it — file a new request to decide whether that is allowed (R5.16)`,
    );
  else if (o.missing === 'unrecorded')
    parts.push(`the record right after station add found no such task (new tasks then: ${describeAll(r?.tasks ?? [])})`);
  else
    parts.push(
      r?.error !== undefined
        ? `the record right after station add could not read the scheduled tasks: ${r.error}`
        : 'the nibfin provisioning step left no record of the tasks right after station add',
    );
  for (const t of o.older.filter(isStart))
    parts.push(`a start task ${describeTask(t)} is present but existed before station add, so it was not recorded or not new`);
  parts.push(`new since before station add at runner-remove start: ${describeAll(o.fresh)}`);
  return `station add's scheduled task that runs podman machine start cannot be checked for removal: ${parts.join('; ')}`;
}

/** Checks the command's own read-back of the remaining jobs, added up over all providers (Proposal R5.32). */
export function checkRemaining(c: Check, stdout: string, expected: number, what: string): void {
  const r = parseRemaining(stdout);
  if ('error' in r) {
    c.unjudged('R5.32', `${what}: the remaining-count read-back is ${r.error}`);
    return;
  }
  const left = Object.entries(r.counts);
  c.that(
    left.reduce((n, [, count]) => n + count, 0) === expected,
    'R5.32',
    `${what} reads back remaining: ${left.map(([p, n]) => `${p} ${n}`).join(', ') || 'no provider'}, expected ${expected} in all`,
  );
}

/** A `station remove` that exited non-zero, with the core limit read right after it (or that read's error). */
export interface RemoveFailure {
  result: ExecResult;
  limit?: CoreLimit;
  limitError?: string;
  /** How many times the command ran; 2 after the one rerun. */
  tries: number;
}

/**
 * One `station remove` command: `ok` when it exited 0 (`retried` keeps the rate-limited
 * first try when only the rerun passed), `rateLimited` when it failed under a GitHub rate
 * limit (its output names one, or the core limit read right after shows none left), and
 * `failed` otherwise.
 */
export type RemoveResult =
  | { ok: ExecResult; retried?: RemoveFailure }
  | { rateLimited: RemoveFailure }
  | { failed: RemoveFailure };

export interface RemoveDeps {
  /** `limitWaited`: the caller already waited for the core limit, so the command does not wait again. */
  ghNibfin(args: string[], opts?: { limitWaited?: boolean }): Promise<ExecResult>;
  readLimit(): Promise<CoreLimit>;
  /** Waits for the core reset when little is left; reports how long it waited. */
  waitForLimit(): Promise<{ waitedMs: number }>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

async function classify(deps: RemoveDeps, result: ExecResult, tries: number): Promise<RemoveResult> {
  if (result.code === 0) return { ok: result };
  const f: RemoveFailure = { result, tries };
  try {
    f.limit = await deps.readLimit();
  } catch (error) {
    f.limitError = message(error);
  }
  const limited = /rate limit/i.test(`${result.stdout}\n${result.stderr}`) || f.limit?.remaining === 0;
  return limited ? { rateLimited: f } : { failed: f };
}

/**
 * Runs one `station remove` and classifies it. With `rerun`, a rate-limited try is run once
 * more after waiting: for the core reset when little is left, otherwise one minute, since
 * the limit hit was then a secondary one. Only a command that is safe to repeat after a
 * partial removal may set `rerun`. `limitWaited` applies to the first try only: the caller
 * waited for the limit right before it; a rerun waits through `waitForLimit` and runs normally.
 */
export async function removeStep(
  deps: RemoveDeps,
  args: string[],
  rerun: boolean,
  opts: { limitWaited?: boolean } = {},
): Promise<RemoveResult> {
  const first = await classify(deps, await deps.ghNibfin(args, opts.limitWaited ? { limitWaited: true } : undefined), 1);
  if (!rerun || !('rateLimited' in first)) return first;
  deps.log(`gh nibfin ${args.join(' ')} failed under a GitHub rate limit; waiting for the limit, then running it once more`);
  if ((await deps.waitForLimit()).waitedMs === 0) await deps.sleep(MINUTE_MS);
  const second = await classify(deps, await deps.ghNibfin(args), 2);
  return 'ok' in second ? { ok: second.ok, retried: first.rateLimited } : second;
}

const limitText = (f: RemoveFailure) =>
  f.limit ? describeLimit(f.limit) : `the limit could not be read (${f.limitError ?? 'no read'})`;

/**
 * The one not-reached entry for the checks that depend on a failed `station remove`: the
 * command's own failure, the limit read right after it, and the checks left out.
 */
export function notReachedEntry(command: string, r: Exclude<RemoveResult, { ok: ExecResult }>, left: string[]): string {
  const f = 'rateLimited' in r ? r.rateLimited : r.failed;
  const tries = f.tries > 1 ? ` (on its rerun after a rate-limited try)` : '';
  const why =
    'rateLimited' in r
      ? `failed under a GitHub rate limit${tries}, exiting ${f.result.code}: ${tail(f.result, 400)}`
      : `failed${tries} while the limit had room, exiting ${f.result.code} (the R5.31 failure)`;
  return `${command} ${why}; limit read after it: ${limitText(f)}; so these checks were not reached: ${left.join(', ')}`;
}

/** One read of the hold's job, or that read's error. */
export type HoldRead = HoldJob | { error: string };

const describeHoldRead = (r: HoldRead) =>
  'error' in r
    ? `could not be read (${r.error})`
    : `${r.status}${r.conclusion === null ? '' : ` with ${r.conclusion}`} (started_at ${r.startedAt ?? 'none'}, completed_at ${r.completedAt ?? 'none'})`;

const inProgress = (r: HoldRead | undefined) => r !== undefined && !('error' in r) && r.status === 'in_progress';

/** The result of a Job that ended in any other way than by finishing its work; undefined for every other read. */
const stoppedWith = (r: HoldRead): string | undefined =>
  !('error' in r) && r.status === 'completed' && r.conclusion !== 'success' ? (r.conclusion ?? 'no result') : undefined;

/**
 * Whether the removal of the last provider waited for the busy Job (Proposal R5.32). `before` has the
 * hold's job right before each try of the command, and `after` right after the last one. The Job
 * must have been running when the command that removed the last provider started; otherwise there
 * was nothing to wait for, and that is never a pass.
 */
export function judgeBusyLast(o: {
  hold: Pick<Hold, 'repo' | 'issue' | 'jobId' | 'host'>;
  before: HoldRead[];
  after: HoldRead;
  command: string;
}): { finished: true } | { problem: string } | { entry: string } {
  const { after, command } = o;
  const hold = describeHold(o.hold);
  const entry = (why: string) => ({ entry: `${hold} ${why}; so this check was not reached: the busy Job finishes before its provider is removed (R5.32)` });
  if (!inProgress(o.before[0])) return entry(`was not running right before ${command}: ${o.before[0] ? describeHoldRead(o.before[0]) : 'it was not read'}`);
  const stopped = stoppedWith(after);
  if (stopped !== undefined)
    return { problem: `${command} stopped the busy Job instead of waiting for it: ${hold} ended with ${stopped}, expected success` };
  if (inProgress(after)) return { problem: `${command} returned without waiting for the busy Job: ${hold} is still ${describeHoldRead(after)}` };
  if ('error' in after) return entry(`could not be read right after ${command} (${after.error})`);
  const last = o.before.at(-1) as HoldRead;
  if (!inProgress(last)) return entry(`ended before the rerun of ${command} that removed the provider: ${describeHoldRead(last)}`);
  return { finished: true };
}

/** `gh nibfin status --json` as read right before the removal, or that read's error. */
export type StatusRead = { status: HostStatus } | { error: string };

/** nibfin-host's `settings.json` as read right before the removal (`undefined`: no such file), or that read's error. */
export type SettingsRead = { settings: HostSettings | undefined } | { error: string };

/** The jobs per provider that `settings.json` gives, or undefined when it has no providers object. */
export function settingsSlots(s: HostSettings): Record<string, number> | undefined {
  const p = s.providers;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return undefined;
  return Object.fromEntries(
    Object.entries(p).map(([name, v]) => {
      const slots = (v as { slots?: unknown } | null)?.slots;
      // An entry of the station form has no count of its own: every provider shares the station's.
      return [name, typeof slots === 'number' ? slots : typeof s.slots === 'number' ? s.slots : 0];
    }),
  );
}

const settingsText = (r: SettingsRead): string => {
  if ('error' in r) return `settings.json could not be read (${r.error})`;
  if (r.settings === undefined) return 'settings.json does not exist';
  const slots = settingsSlots(r.settings);
  return slots === undefined
    ? 'settings.json has no providers object'
    : `settings.json jobs ${
      Object.entries(slots)
        .map(([p, n]) => `${p} ${n}`)
        .join(', ') || 'none'
    }`;
};

const statusText = (r: StatusRead): string => ('error' in r ? `the status before the command could not be read (${r.error})` : hostText(r.status));

/** What the Podman event log says of nibfin-host's container stopping, or why that could not be read. */
export type HostStop = { at: string; exitCode: number } | { none: true } | { error: string };

/** The last `died` event of nibfin-host's container since `sinceIso`. */
export async function hostStopOf(exec: (argv: string[]) => Promise<ExecResult>, container: string, sinceIso: string): Promise<HostStop> {
  const argv = ['podman', 'events', '--format', 'json', '--stream=false', '--since', sinceIso, '--filter', 'type=container', '--filter', `container=${container}`];
  try {
    const r = await exec(argv);
    if (r.code !== 0) return { error: `${argv.join(' ')} exited ${r.code}: ${tail(r, 300)}` };
    let last: { at: string; exitCode: number } | undefined;
    for (const line of r.stdout.split('\n')) {
      const e = parseEvent(line);
      if (e?.kind !== 'died') continue;
      last = { at: e.at === undefined ? 'an unreadable time' : new Date(e.at).toISOString(), exitCode: e.exitCode ?? 0 };
    }
    return last ?? { none: true };
  } catch (error) {
    return { error: message(error) };
  }
}

const stopText = (s: HostStop, container: string, sinceIso: string): string =>
  'error' in s
    ? `when nibfin-host's container ${container} stopped could not be read (${s.error})`
    : 'none' in s
      ? `nibfin-host's container ${container} has no died event since ${sinceIso}`
      : `nibfin-host's container ${container} died at ${s.at} with exit code ${s.exitCode}`;

/**
 * The R5.32 finding for a last removal that ended the busy Job or did not wait for it, with the facts:
 * the command's output, the status and settings read before it, the Job's end and the container's stop.
 */
export function busyLastReport(o: {
  problem: string;
  output: string;
  statusBefore: StatusRead;
  settingsBefore: SettingsRead;
  jobEnd: HoldRead;
  stop: HostStop;
  container: string;
  sinceIso: string;
}): { rule: 'R5.32'; text: string } {
  const facts =
    `command output: ${o.output || 'none'}; before the command: ${statusText(o.statusBefore)}; ${settingsText(o.settingsBefore)}; ` +
    `the hold job's end: ${describeHoldRead(o.jobEnd)}; ${stopText(o.stop, o.container, o.sinceIso)}`;
  return { rule: 'R5.32', text: `${o.problem}; ${facts}` };
}

/** One read of the station while `station remove` ran: the host's status and the hold's job. */
export interface DuringRead {
  status: StatusRead;
  job: HoldRead;
}

/** The running jobs nibfin-host reports: the station's shared count, or the sum over the providers of an older gh-nibfin. */
const busyJobs = (status: HostStatus): number =>
  status.nibfinHost?.shared?.busy ?? (status.nibfinHost?.slots ?? []).reduce((n, s) => n + s.busy, 0);

/**
 * Whether a read shows no idle capacity while the hold's job still runs: nibfin-host is readable and
 * active, its job count is not above its busy jobs, and the hold's job is `in_progress`. That is
 * what a station whose idle concurrent jobs were taken off at once reports (Proposal R5.32).
 */
export function noIdleCapacity(r: DuringRead): boolean {
  if ('error' in r.status) return false;
  const h = r.status.status.nibfinHost;
  if (!h || h.installed !== true || h.service !== 'active') return false;
  return slotTotal(r.status.status) <= busyJobs(r.status.status) && inProgress(r.job);
}

const describeDuring = (r: DuringRead): string => {
  const hold = describeHoldRead(r.job);
  if ('error' in r.status) return `a status read failed (${r.status.error}) while the hold job was ${hold}`;
  const h = r.status.status.nibfinHost;
  return `${h ? `${h.service ?? 'unknown'} with ${slotTotal(r.status.status)} concurrent job(s), ${busyJobs(r.status.status)} busy` : 'no nibfin-host'} while the hold job was ${hold}`;
};

/**
 * Whether the idle concurrent jobs went first (Proposal R5.32): while the command ran, one read must
 * show the station without idle capacity and the hold's job still running. `before` is the hold's job
 * right before the command; without it running there was nothing busy to keep, which is never a
 * pass. Reads that all showed idle capacity while the job ran are a failure; no readable status
 * is only not reached. A job that ended badly is reported by `judgeBusyLast`.
 */
export function judgeIdleFirst(o: {
  hold: Pick<Hold, 'repo' | 'issue' | 'jobId' | 'host'>;
  before: HoldRead | undefined;
  reads: DuringRead[];
  command: string;
}): { idleFirst: true } | { problem: string } | { entry: string } {
  const hold = describeHold(o.hold);
  const entry = (why: string) => ({ entry: `${why}; so this check was not reached: the idle concurrent jobs go first while the busy one keeps its Job (R5.32)` });
  if (!inProgress(o.before))
    return entry(`${hold} was not running right before ${o.command}: ${o.before ? describeHoldRead(o.before) : 'it was not read'}`);
  if (o.reads.some(noIdleCapacity)) return { idleFirst: true };
  const readable = o.reads.filter((r) => !('error' in r.status));
  if (!readable.length)
    return entry(`no status read succeeded while ${o.command} ran (${o.reads.length} tried${o.reads[0] ? `; the first: ${describeDuring(o.reads[0])}` : ''})`);
  const idle = readable.filter((r) => inProgress(r.job));
  if (!idle.length) return entry(`${hold} was not seen running in any status read taken while ${o.command} ran: ${describeDuring(readable[0] as DuringRead)}`);
  const shown = idle.length > 3 ? [...idle.slice(0, 2), idle.at(-1) as DuringRead] : idle;
  return {
    problem:
      `while ${o.command} ran and ${hold} was still running, status never showed the idle concurrent jobs gone ` +
      `(${idle.length} read(s) showed idle capacity: ${shown.map(describeDuring).join(' | ')}), expected a job count not above the busy jobs`,
  };
}

/** One read of `gh nibfin station list --json`, or that read's error. */
export type StationRead = { hosts: { userId: number; name: string }[] } | { error: string };

/** Reads the owner's stations: `{worker, hosts: [{userId, name, …}]}`. */
export async function readStationList(run: (args: string[]) => Promise<ExecResult>): Promise<StationRead> {
  try {
    const r = await run(['station', 'list', '--json']);
    if (r.code !== 0) return { error: `gh nibfin station list --json exited ${r.code}: ${tail(r, 300)}` };
    const v = JSON.parse(r.stdout) as { hosts?: unknown };
    if (v.hosts === null) return { hosts: [] };
    if (!Array.isArray(v.hosts)) return { error: `gh nibfin station list --json has no hosts list: ${tail(r, 200)}` };
    const hosts: { userId: number; name: string }[] = [];
    for (const h of v.hosts as { userId?: unknown; name?: unknown }[]) {
      if (typeof h?.userId !== 'number' || typeof h.name !== 'string') return { error: `gh nibfin station list --json has a host without userId and name: ${tail(r, 200)}` };
      hosts.push({ userId: h.userId, name: h.name });
    }
    return { hosts };
  } catch (error) {
    return { error: message(error) };
  }
}

const isListed = (r: { hosts: { userId: number; name: string }[] }, id: number, name: string) =>
  r.hosts.some((h) => h.userId === id && h.name === name);

/**
 * Whether the Worker no longer lists this station after the removal (Proposal R5.32, R6.33): a host key
 * revocation deletes the host record. The station must have been listed before, without which its
 * absence proves nothing.
 */
export function judgeRevoked(o: {
  id: number;
  name: string;
  before: StationRead;
  after: StationRead;
}): { revoked: true } | { problem: string } | { entry: string } {
  const key = `${o.id}:${o.name}`;
  const entry = (why: string) => ({ entry: `${why}; so this check was not reached: station list no longer has the station ${key} (R5.32, R6.33)` });
  if ('error' in o.before) return entry(`before the removal, ${o.before.error}`);
  if (!isListed(o.before, o.id, o.name))
    return entry(`before the removal station list did not list the station ${key} (it listed ${o.before.hosts.map((h) => `${h.userId}:${h.name}`).join(', ') || 'none'})`);
  if ('error' in o.after) return entry(`after the removal, ${o.after.error}`);
  if (isListed(o.after, o.id, o.name)) return { problem: `station list still has the station ${key} after the removal, expected its host key revoked and the host gone` };
  return { revoked: true };
}

/** Whether the output confirms the revocation of this host's key: `[confirmed] revoke host key <name>: …`. */
export const confirmsRevocation = (output: string, name: string): boolean =>
  output.split(/\r?\n/).some((l) => `${l.trim()}:`.startsWith(`[confirmed] revoke host key ${name}:`));

/** Whether `nibfin.slice` (the R6.2 limit) was there: its file exists or the slice is active; or why that could not be read. */
export type SliceRead = { present: boolean } | { error: string };

/** The other stations on the host, as their quadlet unit names, or why they could not be listed. */
export type OtherStations = { units: string[] } | { error: string };

const SLICE_FILE = 'nibfin.slice';

/** The slice's file in the user's systemd directory, where gh-nibfin writes it. */
export const sliceFile = (env: Env): string =>
  join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.config'), 'systemd', 'user', SLICE_FILE);

/** Reads whether the slice file exists or the slice is active, as gh-nibfin sees it left. */
export async function readSlice(host: Pick<RunnerHost, 'exec' | 'env'>): Promise<SliceRead> {
  const file = sliceFile(host.env);
  const exists = await tryExec(host.exec, ['test', '-e', file]);
  if (exists.code !== 0 && exists.code !== 1) return { error: `test -e ${file} exited ${exists.code}: ${tail(exists, 200)}` };
  const runtime = userRuntimeDir(host.env);
  const active = await tryExec(host.exec, ['systemctl', '--user', 'is-active', SLICE_FILE], runtime === undefined ? undefined : { env: { XDG_RUNTIME_DIR: runtime } });
  const state = active.stdout.trim();
  if (active.code !== 0 && !['inactive', 'failed', 'unknown', 'activating', 'deactivating'].includes(state))
    return { error: `systemctl --user is-active ${SLICE_FILE} exited ${active.code}: ${tail(active, 200)}` };
  return { present: exists.code === 0 || active.code === 0 };
}

/** The quadlet units of nibfin-host stations on this host other than this scenario's own. */
export async function readOtherStations(host: Pick<RunnerHost, 'exec' | 'env'>, id: number): Promise<OtherStations> {
  const dir = dirname(unitFile(host.env, id));
  const r = await tryExec(host.exec, ['ls', '-1', dir]);
  if (r.code !== 0) return /No such file/i.test(r.stderr) ? { units: [] } : { error: `ls -1 ${dir} exited ${r.code}: ${tail(r, 200)}` };
  const own = `${hostContainer(id)}.container`;
  return {
    units: r.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => /^nibfin-host-.*\.container$/.test(s) && s !== own),
  };
}

/**
 * Whether the removal of the last provider took the R6.2 limit away when no other station is on the
 * host (Proposal R5.16). The check is not exercised when another station keeps the limit, or when
 * the station had no slice before; those and an unread fact are not-reached entries.
 */
export function judgeSlice(o: {
  before: SliceRead;
  others: OtherStations;
  after: SliceRead;
}): { removed: true } | { problem: string } | { entry: string } {
  const entry = (why: string) => ({ entry: `R5.16's removal of ${SLICE_FILE} was not exercised: ${why}` });
  if ('error' in o.before) return entry(`${SLICE_FILE} could not be read before the removal (${o.before.error})`);
  if ('error' in o.others) return entry(`the other stations on the host could not be listed (${o.others.error})`);
  if (o.others.units.length)
    return entry(`another station is on the host (${o.others.units.join(', ')}), which keeps ${SLICE_FILE} when the last provider is removed`);
  if (!o.before.present) return entry(`the station had no ${SLICE_FILE} before the removal`);
  if ('error' in o.after) return entry(`${SLICE_FILE} could not be read after the removal (${o.after.error})`);
  if (o.after.present) return { problem: `the last provider's removal left ${SLICE_FILE} (its file exists or the slice is active), with no other station on the host` };
  return { removed: true };
}

/**
 * Destructive: removes the station's last provider (so nibfin-host and its host key) and the login
 * volume, then restores the Owner's station, so it runs last.
 *
 * `scripted` is chosen only through the station's settings (Proposal R8.26), so the harness first
 * moves the station to `claude` in `settings.json` without a restart. The running nibfin-host keeps
 * the provider it loaded; `station remove claude` restarts it without providers, which takes the idle
 * concurrent jobs off at once while the hold's Job runs on, then waits for every running job
 * (whatever its provider) before it stops nibfin-host and revokes the host key. The scenario reads
 * the status while the command runs, to see the idle jobs go first, and judges the rest afterwards.
 */
export const runnerRemove: Scenario = {
  id: 'runner-remove',
  rules: ['R5.31', 'R5.32', 'R5.16', 'R6.23', 'R6.33'],
  platforms: ['linux', 'windows'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const gh = ctx.github;
    const { execution } = ctx.sandbox;
    const facts = nibfinFacts(ctx);
    const run = hostRun(ctx);

    // The host after station add, read before anything is removed. R5.16 on Windows is the scheduled
    // task removed and .wslconfig kept; on Linux it is the R6.2 limit, read below.
    const windows = ctx.target.platform === 'windows';
    const setup = windows ? await readHostState(run, ctx.target.platform) : undefined;
    const before = facts.hostBefore.platform === 'windows' ? facts.hostBefore : undefined;
    const fresh = setup?.platform === 'windows' && before ? await seen(run, newTasks(before, setup)) : [];
    const found = startTasksToCheck({
      record: facts.startTask,
      present: setup?.platform === 'windows' ? setup.tasks : [],
      fresh,
    });
    // Diagnosis only, when nothing can be checked: start tasks that existed before station add.
    // Filtered by name, since reading every scheduled task's detail is one host call per task.
    const older =
      'missing' in found && setup?.platform === 'windows' && before
        ? await seen(
            run,
            before.tasks.filter((t) => /podman/i.test(t) && setup.tasks.includes(t)),
          )
        : [];

    const notReached: string[] = [];
    let retriedNote = '';
    const deps: RemoveDeps = {
      ghNibfin: (args, opts) => ctx.ghNibfin(args, opts),
      readLimit: () => readCoreLimit(gh),
      waitForLimit: () => waitForCoreLimit(gh, { log: ctx.log, what: 'running gh nibfin station remove again' }),
      sleep,
      log: ctx.log,
    };
    const host = runnerHostOf(ctx);
    const { id } = await whoami(gh);
    await withRunnerHistory(gh, () => waitForIdleRunners(host));
    // The only limit wait for the removal happens here, before the hold's Job starts: a wait between
    // the Job's start and the removal could outlast the Job and leave nothing busy (R5.32). 1000
    // calls, twice the per-command default, leave room for the hold's Issue and its status reads
    // (one each 5 s for up to 10 min) plus the removal, which then runs without waiting again.
    await waitForCoreLimit(gh, {
      log: ctx.log,
      what: 'the busy hold Job and gh nibfin station remove',
      minRemaining: 1000,
    });
    // R5.16 on Linux: the R6.2 limit and the other stations, read before anything is removed.
    const sliceBefore = windows ? undefined : await readSlice(host);
    const others = windows ? undefined : await readOtherStations(host, id);

    let hold: Hold;
    try {
      hold = await startHold({ ...host, secrets: () => ctx.secretValues() }, execution, HOLD_SECONDS);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      // Without a busy job no removal runs, so no rule is judged.
      return precondition(`no busy hold Job, so no station remove was run: ${message(error)}`);
    }
    let summary: string;
    try {
      summary = await removeAll();
    } finally {
      await removeHold(host, hold);
      // The Owner's station is back on scripted for the scenarios and teardown after this one.
      if (!ctx.signal.aborted) {
        try {
          await restoreOwnerSlots(host, facts.runnerCount);
        } catch (error) {
          c.fail('run state', message(error).replace(/^run state: /, ''));
        }
      }
    }
    const extra = windows
      ? ', removed the podman machine start scheduled task and kept .wslconfig unchanged'
      : notReached.some((n) => n.startsWith("R5.16's removal"))
        ? ''
        : `, removed ${SLICE_FILE}`;
    return outcomeOf(c, notReached, summary ? `${summary}${extra}${retriedNote}; the Owner's station is restored on scripted` : '');

    async function removeAll(): Promise<string> {
      const readJob = async (): Promise<HoldRead> => {
        try {
          return await readHoldJob(host, hold);
        } catch (error) {
          return { error: message(error) };
        }
      };
      const readStatus = async (): Promise<StatusRead> => {
        try {
          return { status: await readHostStatus(host.ghNibfin) };
        } catch (error) {
          return { error: message(error) };
        }
      };
      const cmd = 'station remove claude --delete-login --yes';
      // The scenario's station runs on scripted; the command takes only claude, so move it there first.
      await slotsToClaude(host);
      const statusBefore = await readStatus();
      const settingsBefore: SettingsRead = await readSettings(host, id).then(
        (settings) => ({ settings }),
        (error: unknown) => ({ error: message(error) }),
      );
      const name = ('status' in statusBefore ? statusBefore.status.nibfinHost?.name : undefined) ?? hold.host;
      const listBefore = await readStationList(ctx.ghNibfin);

      // Safe to run again after a partial removal, so a rate-limited try is rerun once. The hold is
      // read right before each try: during the wait for the limit its Job may end by itself. While the
      // command runs, the status is read every 5 s until it shows no idle capacity with the hold running.
      const jobsBefore: HoldRead[] = [];
      const reads: DuringRead[] = [];
      let ended = false;
      const startedAt = Date.now();
      const command = removeStep(
        {
          ...deps,
          ghNibfin: async (args, opts) => {
            jobsBefore.push(await readJob());
            return deps.ghNibfin(args, opts);
          },
        },
        ['station', 'remove', 'claude', '--delete-login', '--yes'],
        true,
        { limitWaited: true },
      ).finally(() => {
        ended = true;
      });
      const watching = (async () => {
        while (!ended) {
          const read: DuringRead = { status: await readStatus(), job: await readJob() };
          reads.push(read);
          if (noIdleCapacity(read)) return;
          await sleep(DURING_MS);
        }
      })();
      const all = await command;
      await watching;
      if (!('ok' in all)) {
        if ('failed' in all) c.fail('R5.31', `gh nibfin ${cmd} exited ${all.failed.result.code}: ${tail(all.failed.result)}`);
        // Nothing below runs: every remaining check needs the removal to have succeeded.
        notReached.push(
          notReachedEntry(`gh nibfin ${cmd}`, all, [
            'the idle concurrent jobs removed first (R5.32)',
            'its read-back of 0 remaining concurrent jobs and the busy Job finished first (R5.32)',
            'no concurrent job left (R5.31)',
            'nibfin-host stopped (R5.32) and its host key revoked (R5.32, R6.33)',
            'the login volume deleted (R6.23)',
            windows ? 'the start task removed and .wslconfig kept (R5.16)' : `${SLICE_FILE} removed (R5.16)`,
          ]),
        );
        return '';
      }
      if (all.retried) retriedNote = `; gh nibfin ${cmd} passed on its rerun after one rate-limited try`;
      // The last removal may stop the podman machine, and the reads below need it.
      if (windows) await ctx.exec(['podman', 'machine', 'start']);
      const jobEnd = await readJob();
      const idleFirst = judgeIdleFirst({ hold, before: jobsBefore[0], reads, command: cmd });
      if ('problem' in idleFirst) c.fail('R5.32', idleFirst.problem);
      if ('entry' in idleFirst) notReached.push(idleFirst.entry);
      const busy = judgeBusyLast({ hold, before: jobsBefore, after: jobEnd, command: cmd });
      if ('problem' in busy) {
        // A minute earlier, so a small difference between the host's clock and Podman's loses no event.
        const sinceIso = new Date(startedAt - MINUTE_MS).toISOString();
        const container = hostContainer(id, host.profile);
        const stop = await hostStopOf(ctx.exec, container, sinceIso);
        const output = [
          all.retried ? `first try, rate-limited: ${tail(all.retried.result, 800)}` : '',
          `${all.retried ? 'rerun' : 'try'}: ${tail(all.ok, 800)}`,
        ]
          .filter(Boolean)
          .join(' || ')
          .replace(/\s*\r?\n\s*/g, ' | ');
        const report = busyLastReport({ problem: busy.problem, output, statusBefore, settingsBefore, jobEnd, stop, container, sinceIso });
        c.fail(report.rule, report.text);
      }
      if ('entry' in busy) notReached.push(busy.entry);
      checkRemaining(c, all.ok.stdout, 0, `gh nibfin ${cmd}`);

      await c.part('R5.31', async () => {
        const status = await readHostStatus(host.ghNibfin);
        const h = status.nibfinHost;
        c.that(
          h !== undefined && h.installed !== null && slotTotal(status) === 0,
          'R5.31',
          `after gh nibfin ${cmd}, status must report nibfin-host with 0 concurrent jobs; it reports ${slotTotal(status)}; ${hostText(status)}`,
          h === undefined || h.installed === null,
        );
        c.that(h?.service !== 'active', 'R5.32', `after the last provider was removed, ${hostUnit(id)} is ${h?.service}, expected it stopped; ${hostText(status)}`);
      });
      await c.part('R5.32', async () => {
        const argv = ['podman', 'container', 'exists', hostContainer(id)];
        const r = await tryExec(host.exec, argv);
        // Podman exits 1 for no such container, and with another code when it cannot tell.
        if (r.code !== 1)
          c.that(false, 'R5.32', r.code === 0 ? `after the last provider was removed, the container ${hostContainer(id)} still exists` : `${argv.join(' ')} exited ${r.code}: ${tail(r, 300)}`, r.code !== 0);
      });
      // A rate-limited first try may have revoked the key already, and the rerun then has nothing to confirm.
      const output = [all.retried?.result, all.ok].map((r) => (r ? `${r.stdout}\n${r.stderr}` : '')).join('\n');
      c.that(
        confirmsRevocation(output, name),
        'R6.33',
        `gh nibfin ${cmd} printed no line "[confirmed] revoke host key ${name}": ${tail(all.ok)}`,
      );
      const revoked = judgeRevoked({ id, name, before: listBefore, after: await readStationList(ctx.ghNibfin) });
      if ('problem' in revoked) c.fail('R6.33', revoked.problem);
      if ('entry' in revoked) notReached.push(revoked.entry);

      const vols = await ctx.exec(['podman', 'volume', 'ls', '--format', '{{.Name}}']);
      c.that(
        vols.code === 0 &&
          !vols.stdout
            .split('\n')
            .map((s) => s.trim())
            .includes('nibfin-home-claude'),
        'R6.23',
        `the login volume nibfin-home-claude ${vols.code === 0 ? 'still exists' : `cannot be listed (${tail(vols, 200)})`} after --delete-login`,
        vols.code !== 0,
      );

      if (windows) {
        const now = await readHostState(run, ctx.target.platform);
        if (setup?.platform !== 'windows' || now.platform !== 'windows')
          c.unjudged('R5.16', 'the Windows host state could not be read to check the last removal');
        else {
          if ('tasks' in found) {
            const still = found.tasks.filter((t) => now.tasks.includes(t));
            c.that(!still.length, 'R5.16', `the last provider's removal left the scheduled task ${still.join(', ')}`);
          } else c.unjudged('R5.16', noStartTaskReason({ record: facts.startTask, missing: found.missing, fresh, older }));
          const w = wslconfigChanges(setup.wslconfig, now.wslconfig);
          c.that(
            !w.changed.length,
            'R5.16',
            `the last provider's removal changed or removed .wslconfig keys (kept unchanged since station add): ${w.changed.join(', ')}`,
          );
          c.that(
            !w.added.length,
            'R5.16',
            `the last provider's removal added .wslconfig keys (kept unchanged since station add): ${w.added.join(', ')}`,
          );
        }
      } else {
        const slice = judgeSlice({ before: sliceBefore as SliceRead, others: others as OtherStations, after: await readSlice(host) });
        if ('problem' in slice) c.fail('R5.16', slice.problem);
        if ('entry' in slice) notReached.push(slice.entry);
      }
      // Already a failure above; waited for only so that no Job is left running.
      if (inProgress(jobEnd)) await c.part('R5.32', async () => void (await finishHold(host, hold)));
      return `station remove claude took the idle concurrent jobs off at once while the hold Job ran, waited for it, read back 0, stopped nibfin-host, revoked its host key (${name} is no longer in station list) and deleted the login volume`;
    }
  },
};
