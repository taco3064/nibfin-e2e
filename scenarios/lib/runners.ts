import { untilAborted } from '../../src/abort.ts';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import type { Platform, RunContext } from '../../src/types.ts';
import { runnerCount, whoami } from './github.ts';
import { downProblem, hostText, idleProblem, isInstalled, readHostStatus, slotTotal } from './host-status.ts';
import type { HostStatus } from './host-status.ts';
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
 * The GitHub User ID in a registration name of the form `<node>-<hostid>-u<User ID>-<slot>`,
 * where `<hostid>` is 8 lowercase hex digits and the node part may be missing; undefined for
 * the older `<node>-<hostid>-<slot>` form and for any other name. Requiring the host ID right
 * before the `u<digits>` token keeps a host name that happens to contain `-u<digits>-` from
 * being read as a User ID. Only the collaborator scenarios still read it; their rewrite for
 * nibfin-host (#1132) removes it.
 */
export function registrationUser(registrationName: string): number | undefined {
  const m = /(?:^|-)[0-9a-f]{8}-u([1-9][0-9]*)-claude-[1-9][0-9]*$/.exec(registrationName);
  return m ? Number(m[1]) : undefined;
}

/**
 * The names `claude-1` … `claude-<count>` for the Runner slots `runner add claude --count <count>`
 * gives nibfin-host. nibfin-host only counts its slots, so the names are ordinals for messages.
 */
export function slotsOf(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `claude-${i + 1}`);
}

/** A GitHub runner registration, with only the fields `describeRegistrations` reads. */
export interface SlotRegistration {
  id?: number;
  name: string;
  status: string;
  busy?: boolean;
  /** The registration's labels, as GitHub's runners list returns them. */
  labels?: { name: string }[];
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
  /**
   * Slots another account took over. Always empty: each GitHub user has their own nibfin-host
   * (Proposal R5.75), so no other account's command changes the Owner's slots.
   */
  foreign: { slot: string; name: string; labels: string[]; want: string }[];
  /** The slots beyond the count. */
  extra: string[];
  /** Slots an earlier step recorded as changed, which a restore re-creates even when they read healthy. */
  recorded: string[];
  /** The nibfin-host state the gaps were read from (`hostText`). */
  seen: string;
}

/**
 * The gaps between the status and `count` served slots, or undefined when nibfin-host has exactly
 * `count` slots in all, its service is active and it is connected to the Worker. Busy slots are
 * no gap. `recorded` is always empty here; `restoreOwnerSlots` fills it.
 */
export function slotGaps(status: HostStatus, count: number): SlotGaps | undefined {
  const total = slotTotal(status);
  const down = downProblem(status);
  const missing = slotsOf(count).slice(total);
  const extra = slotsOf(total).slice(count);
  const offline = down === undefined ? [] : slotsOf(Math.min(total, count)).map((slot) => ({ slot, name: status.nibfinHost?.name ?? 'without a name', status: `not serving: ${down}` }));
  if (!missing.length && !offline.length && !extra.length && down === undefined) return undefined;
  return { missing, offline, foreign: [], extra, recorded: [], seen: hostText(status) };
}

/** A gap as text: `missing: …; offline: …[; extra: …][; recorded changes: …]; read: …`. */
export function gapText(gaps: SlotGaps): string {
  const offline = gaps.offline.map((o) => `${o.slot} (nibfin-host ${o.name} is ${o.status})`).join(', ') || 'none';
  const extra = gaps.extra.length ? `; extra: ${gaps.extra.join(', ')}` : '';
  const recorded = gaps.recorded.length ? `; recorded changes: ${gaps.recorded.join(', ')}` : '';
  return `missing: ${gaps.missing.join(', ') || 'none'}; offline: ${offline}${extra}${recorded}; read: ${gaps.seen}`;
}

/**
 * Registrations as a Runner precondition names them, so its failure tells the cases apart:
 * `name (id N, status[, busy], labels a,b,…)`, or none. Only dashboard-updates still reads
 * registrations; its own rewrite for nibfin-host removes this.
 */
export const describeRegistrations = (rs: SlotRegistration[]) =>
  rs
    .map(
      (r) =>
        `${r.name} (id ${r.id ?? 'unknown'}, ${r.status}${r.busy ? ', busy' : ''}, labels ${(r.labels ?? []).map((l) => l.name).join(',') || 'none'})`,
    )
    .join(', ') || 'none';

/**
 * Stops or starts the systemd user services of the given Runner slots
 * (`nibfin-runner-<slot>.service`) and reads each back with `is-active`, so a scenario can run
 * with fewer active Runners than the host has. `systemctl --user` needs the user manager's
 * runtime directory, which a hosted job's shell may not set, so it is passed explicitly.
 * A failed command or a unit in the wrong state afterwards throws naming the unit.
 *
 * nibfin-host has one service and no unit per slot, so these units do not exist on an account
 * that has run `setup`. Only model-choice still calls this; its own rewrite (#1124) removes it.
 */
export async function setSlotServices(
  exec: (argv: string[], options?: { env?: Record<string, string> }) => Promise<ExecResult>,
  env: Env,
  action: 'stop' | 'start',
  slots: string[],
): Promise<void> {
  const runtime = userRuntimeDir(env);
  const options = runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } };
  const units = slots.map((slot) => `nibfin-runner-${slot}.service`);
  for (const unit of units) {
    const r = await exec(['systemctl', '--user', action, unit], options);
    if (r.code !== 0)
      throw new Error(`systemctl --user ${action} ${unit} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-1000)}`);
  }
  const want = action === 'start' ? ['active'] : ['inactive', 'failed'];
  const states = await slotServiceStates(exec, env, slots);
  const wrong = slots
    .map((slot) => ({ unit: `nibfin-runner-${slot}.service`, state: states.get(slot) ?? 'unknown' }))
    .filter((x) => !want.includes(x.state))
    .map((x) => `${x.unit} is ${x.state}`);
  if (wrong.length) throw new Error(`after systemctl --user ${action}: ${wrong.join('; ')}`);
}

/**
 * Each slot's systemd user service state on this host (`systemctl --user is-active
 * nibfin-runner-<slot>.service`), keyed by slot: `active`, `inactive`, `failed` and so on, or
 * `unknown (exit N)` when the command printed nothing. The user manager's runtime directory
 * is passed as in `setSlotServices`. As those units do not exist beside nibfin-host, the rewrites
 * of model-choice (#1124) and dashboard-updates remove this.
 */
export async function slotServiceStates(
  exec: (argv: string[], options?: { env?: Record<string, string> }) => Promise<ExecResult>,
  env: Env,
  slots: string[],
): Promise<Map<string, string>> {
  const runtime = userRuntimeDir(env);
  const options = runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } };
  const out = new Map<string, string>();
  for (const slot of slots) {
    const r = await exec(['systemctl', '--user', 'is-active', `nibfin-runner-${slot}.service`], options);
    out.set(slot, r.stdout.trim() || `unknown (exit ${r.code})`);
  }
  return out;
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
  github: GitHub;
  sandbox: { execution: string };
  platform: Platform;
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
 * no job runs or is held, within the quiesce deadline. A failed status command or a machine
 * without nibfin-host fails at once; the timeout gives the last state read and the time waited.
 */
export async function waitForIdleRunners(host: RunnerHost, count: number = runnerCount(host.facts)): Promise<void> {
  const start = host.now();
  let last: HostStatus | undefined;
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
      const problem = idleProblem(last, count);
      if (problem === undefined) return true;
      if (!logged) {
        logged = true;
        host.log(`waiting for the Runner slots to be idle: ${problem}`);
      }
      return undefined;
    });
  } catch (error) {
    if (host.signal.aborted || error === fatal || last === undefined) throw error;
    throw new Error(
      `the ${count} Runner slots are not idle (after waiting ${Math.round((host.now() - start) / 1000)} s): ${idleProblem(last, count) ?? 'idle'}; last read: ${hostText(last)}`,
      { cause: error },
    );
  }
}

/**
 * The container of a GitHub user's nibfin-host. The id forms a container name, a unit name and a
 * path, so it must be a positive integer.
 */
export function hostContainer(userId: number): string {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`the GitHub user id ${String(userId)} is not a positive integer`);
  return `nibfin-host-${userId}`;
}

/** The user service of a GitHub user's nibfin-host. */
export const hostUnit = (userId: number): string => `${hostContainer(userId)}.service`;

/**
 * Restarts the test owner's nibfin-host, so it reads its settings file again, and waits until the
 * new process is connected to the Worker: its service is active and its link is `connected` since
 * another time than before the restart. The slot totals cannot show that, as status reads them
 * from the file. Running Job containers survive the restart. On Windows the service runs inside
 * the podman machine VM (Proposal R5.10). Returns when the restart was issued and when it settled.
 */
export async function restartHost(host: RunnerHost): Promise<Pick<ProviderRestart, 'restartedAt' | 'settledAt'>> {
  const unit = hostUnit((await whoami(host.github)).id);
  const before = (await readHostStatus(host.ghNibfin)).nibfinHost?.link?.since;
  const restartedAt = host.now();
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    await vmExec(
      host.exec,
      machine.name,
      `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; systemctl --user restart ${shQuote(unit)}`,
    );
  } else {
    const runtime = userRuntimeDir(host.env);
    const options = runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } };
    const r = await host.exec(['systemctl', '--user', 'restart', unit], options);
    if (r.code !== 0)
      throw new Error(`systemctl --user restart ${unit} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-1000)}`);
  }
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

/**
 * A slot's systemd user service as `systemctl --user show` reports it: the four properties the
 * Runner checks name, each as systemd prints it (`ActiveEnterTimestamp` is empty when the unit
 * has not been active on this boot), or the reason it could not be read. Only runner-add-setup
 * still reads these per-slot units, which nibfin-host does not have; its own rewrite removes
 * `slotUnits`, `unitText` and the status histories below.
 */
export type UnitRead =
  | { activeState: string; subState: string; nRestarts: string; activeEnterTimestamp: string }
  | { error: string };

const UNIT_PROPS = ['ActiveState', 'SubState', 'NRestarts', 'ActiveEnterTimestamp'];
const UNIT_MARK = 'nibfin-e2e-unit';
const unitOf = (slot: string) => `nibfin-runner-${slot}.service`;
const SHOW = ['systemctl', '--user', 'show', ...UNIT_PROPS.flatMap((p) => ['-p', p])];

/**
 * One unit's `show` output as a UnitRead. Only the four `KEY=value` lines are kept; any other
 * line is dropped and never reaches a message. A non-zero exit or a missing `ActiveState` is
 * an unknown state.
 */
export function parseUnitShow(slot: string, code: number, text: string): UnitRead {
  const props = new Map<string, string>();
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const m = /^([A-Za-z]+)=(.*)$/.exec(line);
    if (m?.[1] !== undefined && UNIT_PROPS.includes(m[1])) props.set(m[1], (m[2] ?? '').trim());
  }
  const activeState = props.get('ActiveState');
  if (code !== 0 || !activeState)
    return { error: `systemctl --user show ${unitOf(slot)} exited ${code}${activeState ? '' : ' with no ActiveState'}` };
  return {
    activeState,
    subState: props.get('SubState') ?? '',
    nRestarts: props.get('NRestarts') ?? '',
    activeEnterTimestamp: props.get('ActiveEnterTimestamp') ?? '',
  };
}

/**
 * Each slot's user service state (`systemctl --user show -p ActiveState -p SubState -p
 * NRestarts -p ActiveEnterTimestamp nibfin-runner-<slot>.service`), keyed by slot. On Linux
 * one command per unit with the user manager's runtime directory, as `setSlotServices` passes
 * it; on Windows one script inside the podman machine VM (Proposal R5.10), which prints a
 * `nibfin-e2e-unit <slot> <exit>` line before each unit's output and never stops at a failed
 * unit. A unit missing from the output reads as unreadable; a failed VM call throws.
 */
export async function slotUnits(
  host: Pick<RunnerHost, 'exec' | 'env' | 'platform'>,
  slots: string[],
): Promise<Map<string, UnitRead>> {
  const out = new Map<string, UnitRead>();
  if (host.platform !== 'windows') {
    const runtime = userRuntimeDir(host.env);
    const options = runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } };
    for (const slot of slots) {
      const r = await host.exec([...SHOW, unitOf(slot)], options);
      out.set(slot, parseUnitShow(slot, r.code, r.stdout));
    }
    return out;
  }
  const machine = await readMachine(host.exec);
  // The script has no `set -e`, so a failed `show` only sets that unit's exit and the next unit is still read.
  const script = [
    `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"`,
    ...slots.map(
      (slot) =>
        `o=$(${SHOW.join(' ')} ${shQuote(unitOf(slot))} 2>/dev/null); e=$?; printf '%s %s %s\\n' ${UNIT_MARK} ${shQuote(slot)} "$e"; printf '%s\\n' "$o"`,
    ),
  ].join('; ');
  const lines = (await vmExec(host.exec, machine.name, script)).replace(/\r/g, '').split('\n');
  const sections = new Map<string, { code: number; text: string[] }>();
  let current: { code: number; text: string[] } | undefined;
  for (const line of lines) {
    // Slots are `claude-<n>`, so a marker line needs no unescaping.
    const m = new RegExp(`^${UNIT_MARK} (claude-[0-9]+) (-?[0-9]+)$`).exec(line);
    if (m?.[1] !== undefined) sections.set(m[1], (current = { code: Number(m[2]), text: [] }));
    else current?.text.push(line);
  }
  for (const slot of slots) {
    const section = sections.get(slot);
    out.set(
      slot,
      section
        ? parseUnitShow(slot, section.code, section.text.join('\n'))
        : { error: `podman machine ${machine.name} printed no state for ${unitOf(slot)}` },
    );
  }
  return out;
}

/** A UnitRead as text: `active/running, NRestarts=0, active since <ActiveEnterTimestamp>`, or `unreadable: <reason>`. */
export function unitText(u: UnitRead | undefined): string {
  if (!u) return 'unreadable: not read';
  if ('error' in u) return `unreadable: ${u.error}`;
  const since = u.activeEnterTimestamp ? `active since ${u.activeEnterTimestamp}` : 'not active since boot';
  return `${u.activeState}/${u.subState || '?'}, NRestarts=${u.nRestarts || '?'}, ${since}`;
}

/** One read of a registration: when (the host clock, ms) and its status, or `missing` when it was not listed. */
export interface StatusRead {
  at: number;
  status: string;
}

/** A host clock time as an ISO-8601 string. */
export const isoOf = (at: number) => new Date(at).toISOString();

/** Status reads as text: `03:00:26Z offline, 03:00:36Z online, …` (UTC time of day), or `no reads`. */
export const historyText = (reads: StatusRead[]) =>
  reads.map((r) => `${isoOf(r.at).slice(11, 19)}Z ${r.status}`).join(', ') || 'no reads';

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
