import { untilAborted } from '../../src/abort.ts';
import { OWNER_PROFILE } from '../../src/host/config.ts';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import type { Platform, RunContext } from '../../src/types.ts';
import { runnerCount, whoami } from './github.ts';
import {
  downProblem,
  hostText,
  idleProblem,
  isInstalled,
  logDeletedIssueJobs,
  readHostStatus,
  slotTotal,
  withoutDeletedIssueJobs,
} from './host-status.ts';
import type { HostJob, HostStatus } from './host-status.ts';
import { readMachine, shQuote, vmExec } from './vm.ts';
import { DEADLINE, remoteWait } from './waits.ts';

/**
 * The Runner slot (`claude-<n>`, its directory and service name) of a registration.
 * gh-nibfin names registrations `<node>-<hostid>-u<User ID>-<slot>` (older releases used
 * `<node>-<hostid>-<slot>`), and it shortens or drops the node part to fit GitHub's length
 * limit, so only the slot suffix is read; both forms give the same slot.
 *
 * nibfin-host registers no GitHub runner, so this only serves the scenarios that still read
 * registrations; the Issues that rewrite those scenarios remove it.
 */
export function runnerSlot(registrationName: string): string | undefined {
  return /-(claude-[1-9][0-9]*)$/.exec(registrationName)?.[1];
}

/**
 * The names `claude-1` … `claude-<count>` for the concurrent jobs `station add claude --jobs <count>`
 * gives the station. nibfin-host only counts them, so the names are ordinals for messages.
 */
export function slotsOf(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `claude-${i + 1}`);
}

/**
 * How this host's nibfin-host differs from `count` served Runner slots. The slots are named by
 * their ordinals (see `slotsOf`).
 */
export interface SlotGaps {
  /** The slots nibfin-host's settings fall short of the count. */
  missing: string[];
  /** The slots it has while its service or its link to the Worker is down, with the host's name and why. */
  offline: { slot: string; name: string; status: string }[];
  /** The slots beyond the count. */
  extra: string[];
  /** The nibfin-host state the gaps were read from (`hostText`). */
  seen: string;
}

/**
 * The gaps between the status and `count` served slots, or undefined when nibfin-host has exactly
 * `count` slots in all, its service is active and it is connected to the Worker. Busy slots are
 * no gap.
 */
export function slotGaps(status: HostStatus, count: number): SlotGaps | undefined {
  const total = slotTotal(status);
  const down = downProblem(status);
  const missing = slotsOf(count).slice(total);
  const extra = slotsOf(total).slice(count);
  const offline = down === undefined ? [] : slotsOf(Math.min(total, count)).map((slot) => ({ slot, name: status.nibfinHost?.name ?? 'without a name', status: `not serving: ${down}` }));
  if (!missing.length && !offline.length && !extra.length && down === undefined) return undefined;
  return { missing, offline, extra, seen: hostText(status) };
}

/** A gap as text: `missing: …; offline: …[; extra: …]; read: …`. */
export function gapText(gaps: SlotGaps): string {
  const offline = gaps.offline.map((o) => `${o.slot} (nibfin-host ${o.name} is ${o.status})`).join(', ') || 'none';
  const extra = gaps.extra.length ? `; extra: ${gaps.extra.join(', ')}` : '';
  return `missing: ${gaps.missing.join(', ') || 'none'}; offline: ${offline}${extra}; read: ${gaps.seen}`;
}

/**
 * Access to the files of the OS user nibfin-host runs as, for a user whose home the harness's own
 * user cannot reach. Errors say what failed; the caller adds the path.
 */
export interface HostFiles {
  /** The file's text, or undefined only when it does not exist. */
  read(path: string): Promise<string | undefined>;
  /** Replaces the whole file (mode 0600) at once: at any moment it is the old or the new one. */
  replace(path: string, text: string): Promise<void>;
}

/**
 * What the Runner helpers below need from the host: a Kit has all of it, and so does a
 * scenario's RunContext through `runnerHostOf`. `exec` runs a command without any secret.
 */
export interface RunnerHost {
  exec: (argv: string[], options?: { env?: Record<string, string> }) => Promise<ExecResult>;
  /** `gh nibfin …` as the account nibfin-host belongs to, in its clone of the execution sandbox. */
  ghNibfin: (args: string[]) => Promise<ExecResult>;
  /** Set when nibfin-host belongs to another OS user (Linux only); otherwise the harness reads and writes its files directly. */
  files?: HostFiles;
  env: Env;
  /** The client of the account nibfin-host belongs to. */
  github: GitHub;
  sandbox: { execution: string; peer: string };
  platform: Platform;
  /**
   * Writes the gate's Claude login back into the login volume when it holds none; returns the
   * write's text, or undefined when a login was there. Absent on a host that cannot do it.
   */
  claudeLogin?: () => Promise<string | undefined>;
  /** The test profile whose set this nibfin-host belongs to (Proposal R8.30); the test owner's when absent. */
  profile?: string;
  facts(stepId: string): Record<string, unknown> | undefined;
  log(message: string): void;
  now(): number;
  /** Rejects with the abort reason once `signal` aborts. */
  sleep(ms: number): Promise<void>;
  signal: AbortSignal;
}

/** A scenario's RunContext as a RunnerHost; the environment is the host's without any secret. */
export function runnerHostOf(ctx: RunContext): RunnerHost {
  return {
    exec: (argv, options) => ctx.exec(argv, options),
    ghNibfin: (args) => ctx.ghNibfin(args),
    env: ctx.browserEnv(),
    github: ctx.github,
    sandbox: ctx.sandbox,
    platform: ctx.target.platform,
    claudeLogin: () => ctx.ensureClaudeLogin(ctx.target.platform),
    facts: ctx.facts,
    log: ctx.log,
    now: () => Date.now(),
    sleep: (ms) => untilAborted(new Promise((r) => setTimeout(r, ms)), ctx.signal),
    signal: ctx.signal,
  };
}

/**
 * Re-reads nibfin-host's status every 10 s until its service is active, it is connected to the
 * Worker, it has `count` slots in all (what the `nibfin` step added by default), none is busy and
 * no job runs or is held, within the quiesce deadline. A held job whose sandbox Issue GitHub
 * confirms as deleted does not count and is logged (`withoutDeletedIssueJobs`). A failed status
 * command or a machine without nibfin-host fails at once; the timeout gives the last state read and
 * the time waited.
 */
export async function waitForIdleRunners(host: RunnerHost, count: number = runnerCount(host.facts)): Promise<void> {
  const start = host.now();
  let last: HostStatus | undefined;
  let problem: string | undefined;
  let deleted: HostJob[] = [];
  let fatal: unknown;
  let logged = false;
  try {
    await remoteWait(host, `all ${count} Runner slots to be idle`, DEADLINE.quiesce, 10_000, async () => {
      try {
        last = await readHostStatus(host.ghNibfin);
        if (!isInstalled(last)) throw new Error(`the Runner slots cannot be idle: ${hostText(last)}`);
      } catch (error) {
        fatal = error;
        throw error;
      }
      const counted = await withoutDeletedIssueJobs(host.github, host.sandbox, last, host.signal);
      deleted = counted.deleted;
      problem = idleProblem(counted.status, count);
      if (problem === undefined) return true;
      problem = [problem, ...counted.unconfirmed.values()].join('; ');
      if (!logged) {
        logged = true;
        host.log(`waiting for the Runner slots to be idle: ${problem}`);
      }
      return undefined;
    });
    logDeletedIssueJobs(host.log, deleted);
  } catch (error) {
    if (host.signal.aborted || error === fatal || last === undefined) throw error;
    logDeletedIssueJobs(host.log, deleted);
    throw new Error(
      `the ${count} Runner slots are not idle (after waiting ${Math.round((host.now() - start) / 1000)} s): ${problem ?? 'idle'}; last read: ${hostText(last)}`,
      { cause: error },
    );
  }
}

/**
 * What gh-nibfin appends to the names of a test profile's set (Proposal R8.30): `-<profile>`. Without
 * an argument it is the test owner's profile (R8.29); an empty profile has no suffix.
 */
export const profileSuffix = (profile = OWNER_PROFILE): string => (profile ? `-${profile}` : '');

/**
 * The container of a GitHub user's nibfin-host, of the test profile's set when one is given. The id
 * forms a container name, a unit name and a path, so it must be a positive integer.
 */
export function hostContainer(userId: number, profile?: string): string {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`the GitHub user id ${String(userId)} is not a positive integer`);
  return `nibfin-host-${userId}${profileSuffix(profile)}`;
}

/** The user service of a GitHub user's nibfin-host. */
export const hostUnit = (userId: number, profile?: string): string => `${hostContainer(userId, profile)}.service`;

/**
 * Runs `systemctl --user <verb>` on nibfin-host's user service, inside the podman machine VM on
 * Windows (Proposal R5.10). A non-zero exit throws. It waits for nothing beyond the command.
 */
export async function controlHostUnit(
  host: Pick<RunnerHost, 'exec' | 'env' | 'platform'>,
  unit: string,
  verb: 'restart' | 'stop' | 'start',
): Promise<void> {
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    await vmExec(
      host.exec,
      machine.name,
      `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; systemctl --user ${verb} ${shQuote(unit)}`,
    );
    return;
  }
  const runtime = userRuntimeDir(host.env);
  const options = runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } };
  const r = await host.exec(['systemctl', '--user', verb, unit], options);
  if (r.code !== 0)
    throw new Error(`systemctl --user ${verb} ${unit} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-1000)}`);
}

/**
 * Restarts this host's nibfin-host, so it reads its settings file again, and waits until the
 * new process is connected to the Worker: its service is active and its link is `connected` since
 * another time than before the restart. The slot totals cannot show that, as status reads them
 * from the file. Running Job containers survive the restart. On Windows the service runs inside
 * the podman machine VM (Proposal R5.10). Returns when the restart was issued and when it settled.
 */
export async function restartHost(host: RunnerHost): Promise<Pick<ProviderRestart, 'restartedAt' | 'settledAt'>> {
  const unit = hostUnit((await whoami(host.github)).id, host.profile);
  const before = (await readHostStatus(host.ghNibfin)).nibfinHost?.link?.since;
  const restartedAt = host.now();
  await controlHostUnit(host, unit, 'restart');
  let last: HostStatus | undefined;
  let fatal: unknown;
  try {
    const settledAt = await remoteWait(host, `${unit} to connect to the Worker after its restart`, DEADLINE.runnerOnline, 10_000, async () => {
      try {
        last = await readHostStatus(host.ghNibfin);
      } catch (error) {
        fatal = error;
        throw error;
      }
      const since = last.nibfinHost?.link?.since;
      return downProblem(last) === undefined && since !== undefined && since !== before ? host.now() : undefined;
    });
    return { restartedAt: isoOf(restartedAt), settledAt: isoOf(settledAt) };
  } catch (error) {
    if (host.signal.aborted || error === fatal || last === undefined) throw error;
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}: ${hostText(last)}; restarted at ${isoOf(restartedAt)}, connected before it since ${before ?? 'no time read'}`,
      { cause: error },
    );
  }
}

/** A host clock time as an ISO-8601 string. */
export const isoOf = (at: number) => new Date(at).toISOString();

/**
 * A settled restart of nibfin-host onto a provider: when it was issued and when the host was
 * connected again (ISO-8601). `slots` names all its slots by their ordinals (see `slotsOf`).
 */
export interface ProviderRestart {
  provider: string;
  slots: string[];
  restartedAt: string;
  settledAt: string;
}

/** The ProviderRestart a step's facts carry, read only when every field has its type. */
function restartOf(facts: Record<string, unknown> | undefined): ProviderRestart | undefined {
  const r = facts?.providerRestart as Partial<ProviderRestart> | undefined;
  if (
    !r ||
    typeof r.provider !== 'string' ||
    !Array.isArray(r.slots) ||
    typeof r.restartedAt !== 'string' ||
    typeof r.settledAt !== 'string'
  )
    return undefined;
  return r as ProviderRestart;
}

/**
 * The harness's latest recorded restart of the execution sandbox's Runners before the
 * scenarios: the `nibfin` step's switch to `scripted` or, in a run with real AI, the
 * `observed-job` step's switch back to `scripted` when it was restarted later. Undefined when
 * neither step recorded one.
 */
export function latestProviderRestart(
  facts: (stepId: string) => Record<string, unknown> | undefined,
): { step: string; restart: ProviderRestart } | undefined {
  let latest: { step: string; restart: ProviderRestart } | undefined;
  for (const step of ['nibfin', 'observed-job']) {
    const restart = restartOf(facts(step));
    if (restart && (!latest || Date.parse(restart.restartedAt) > Date.parse(latest.restart.restartedAt)))
      latest = { step, restart };
  }
  return latest;
}

/**
 * What happened to the Owner's Runner slots earlier in a run: `lost` when a scenario
 * found an Owner slot missing, replaced, renamed, offline or taken over; `restored` when a
 * restore of the Owner's slots returned; `restore-failed` when one threw. `text` names the
 * scenario, the step and the slot.
 */
export interface RunnerEvent {
  kind: 'lost' | 'restored' | 'restore-failed';
  text: string;
}

// Keyed by the run's GitHub client, which every scenario's context and Kit of a run share.
const runnerHistory = new WeakMap<GitHub, RunnerEvent[]>();

/** Records a Runner event for the run of this GitHub client. */
export function recordRunnerEvent(gh: GitHub, event: RunnerEvent): void {
  let events = runnerHistory.get(gh);
  if (!events) runnerHistory.set(gh, (events = []));
  events.push(event);
}

/** The Runner events recorded so far in the run of this GitHub client, oldest first. */
export function runnerEvents(gh: GitHub): RunnerEvent[] {
  return [...(runnerHistory.get(gh) ?? [])];
}

/**
 * Runs a later scenario's Runner precondition and, when it fails after an earlier scenario of
 * the run recorded an Owner registration lost or taken over, or a failed restore, rethrows it
 * as run state naming that earlier scenario, step and slot, so it does not read as a defect of
 * this scenario. The wording says whether a restore was recorded after the last such event;
 * the original message follows and the original error is kept as the cause. With no such
 * event recorded the error is rethrown unchanged.
 */
export async function withRunnerHistory<T>(gh: GitHub, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const events = runnerEvents(gh);
    const lastCause = events.map((e) => e.kind !== 'restored').lastIndexOf(true);
    if (lastCause < 0) throw error;
    const original = (error instanceof Error ? error.message : String(error)).replace(/^run state: /, '');
    const causes = events
      .filter((e) => e.kind !== 'restored')
      .map((e) => e.text)
      .join('; ');
    const restores = events.slice(lastCause + 1).map((e) => e.text);
    if (!restores.length)
      throw new Error(
        `run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it, so this scenario's checks were not reached: ${causes}; next step: fix the cause named there (the next run starts from the reset sandboxes, Proposal R8.19); this scenario's precondition: ${original}`,
        { cause: error },
      );
    throw new Error(
      `run state: an earlier scenario changed the Owner's Runners (${causes}); a restore was recorded after it (${restores.join('; ')}), yet this scenario's Runner precondition still fails, so its checks were not reached; next step: check the Runner set the restore left and the cause named in the earlier scenario; this scenario's precondition: ${original}`,
      { cause: error },
    );
  }
}
