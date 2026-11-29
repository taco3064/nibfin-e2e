import { untilAborted } from '../../src/abort.ts';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import type { Platform, RunContext } from '../../src/types.ts';
import { runnerCount } from './github.ts';
import { readMachine, shQuote, vmExec } from './vm.ts';
import { DEADLINE, remoteWait } from './waits.ts';

/**
 * The Runner slot (`claude-<n>`, its directory and service name) of a registration.
 * gh-nibfin names registrations `<node>-<hostid>-u<User ID>-<slot>` (older releases used
 * `<node>-<hostid>-<slot>`), and it shortens or drops the node part to fit GitHub's length
 * limit, so only the slot suffix is read; both forms give the same slot.
 */
export function runnerSlot(registrationName: string): string | undefined {
  return /-(claude-[1-9][0-9]*)$/.exec(registrationName)?.[1];
}

/**
 * The GitHub User ID in a registration name of the form `<node>-<hostid>-u<User ID>-<slot>`,
 * where `<hostid>` is 8 lowercase hex digits and the node part may be missing; undefined for
 * the older `<node>-<hostid>-<slot>` form and for any other name. Requiring the host ID right
 * before the `u<digits>` token keeps a host name that happens to contain `-u<digits>-` from
 * being read as a User ID.
 */
export function registrationUser(registrationName: string): number | undefined {
  const m = /(?:^|-)[0-9a-f]{8}-u([1-9][0-9]*)-claude-[1-9][0-9]*$/.exec(registrationName);
  return m ? Number(m[1]) : undefined;
}

export interface LocalRunner {
  slot: string;
  name: string;
  status: string;
  busy: boolean;
}

/** The slots `runner add claude --count <count>` creates: claude-1 … claude-<count>. */
export function slotsOf(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `claude-${i + 1}`);
}

/**
 * This host's Runners, read from the execution sandbox (Runners register only there).
 * The pre-run reset deleted every registration before `runner add`, so exactly the slots
 * claude-1 … claude-<count> must be present, where `count` is what the `nibfin` step
 * added; any other set fails, naming the count and listing what was seen.
 */
export async function localRunners(gh: GitHub, execution: string, count: number): Promise<LocalRunner[]> {
  const all = await gh.list<SlotRegistration>(`/repos/${execution}/actions/runners`, 'runners');
  const seen = () => listed(all);
  const out: LocalRunner[] = all.map((r) => ({
    slot: runnerSlot(r.name) ?? '',
    name: r.name,
    status: r.status,
    busy: r.busy === true,
  }));
  const want = slotsOf(count);
  const slots = out.map((r) => r.slot).sort();
  if (out.length !== want.length || slots.join(' ') !== [...want].sort().join(' ')) {
    throw new Error(
      `${execution}: expected exactly ${count} runner registrations ending in ${want.map((w) => `-${w}`).join(', ')}; saw ${seen()}`,
    );
  }
  return out.sort((a, b) => slotNumber(a.slot) - slotNumber(b.slot));
}

const slotNumber = (slot: string) => Number(slot.slice('claude-'.length));

/** A registration as GitHub lists it, with only the fields the slot checks read. */
export interface SlotRegistration {
  id?: number;
  name: string;
  status: string;
  busy?: boolean;
  /** The registration's labels, as GitHub's runners list returns them. */
  labels?: { name: string }[];
}

/** Registrations as `localRunners` lists them in its messages: `name (status[, busy])`, or none. */
export const listed = (rs: SlotRegistration[]) =>
  rs.map((r) => `${r.name} (${r.status}${r.busy ? ', busy' : ''})`).join(', ') || 'none';

/** How the execution sandbox's registrations differ from the slots claude-1 … claude-<count>, all online. */
export interface SlotGaps {
  /** Slots with no registration at all. */
  missing: string[];
  /** Slots whose registrations are all not online, with the first one's name and status. */
  offline: { slot: string; name: string; status: string }[];
  /**
   * Online slots none of whose online registrations carries the Owner's routing label `want`,
   * with the first one's name and labels: another account took the registration over, so the
   * Owner's Jobs no longer reach that slot (Proposal R4.18).
   */
  foreign: { slot: string; name: string; labels: string[]; want: string }[];
  /** Registrations outside claude-1 … claude-<count>, and every further one for a slot. */
  extra: string[];
  /** Slots an earlier step recorded as changed, which a restore re-creates even when they read healthy. */
  recorded: string[];
  /** Every registration listed, in `localRunners`' format. */
  seen: string;
}

/** A registration's label names, in GitHub's order. */
export const labelNames = (r: SlotRegistration): string[] => (r.labels ?? []).map((l) => l.name);

/**
 * Which of the slots claude-1 … claude-<count> are missing or offline among `registrations`,
 * which registrations do not belong to them and, when the Owner's routing label `ownerLabel`
 * (`nibfin-<Owner User ID>`) is given, which online slots no Owner registration serves.
 * Undefined exactly when `localRunners` would accept the set, every slot is online and, with
 * `ownerLabel`, carries that label. `recorded` is always empty here; `restoreOwnerSlots` fills it.
 */
export function slotGaps(registrations: SlotRegistration[], count: number, ownerLabel?: string): SlotGaps | undefined {
  const want = slotsOf(count);
  const bySlot = new Map<string, SlotRegistration[]>();
  const extra: string[] = [];
  for (const r of registrations) {
    const slot = runnerSlot(r.name);
    if (slot === undefined || !want.includes(slot)) extra.push(r.name);
    else bySlot.set(slot, [...(bySlot.get(slot) ?? []), r]);
  }
  const missing: string[] = [];
  const offline: SlotGaps['offline'] = [];
  const foreign: SlotGaps['foreign'] = [];
  for (const slot of want) {
    const rs = bySlot.get(slot) ?? [];
    const first = rs[0];
    if (!first) {
      missing.push(slot);
      continue;
    }
    extra.push(...rs.slice(1).map((r) => r.name));
    const online = rs.filter((r) => r.status === 'online');
    const served = online[0];
    if (!served) offline.push({ slot, name: first.name, status: first.status });
    else if (ownerLabel !== undefined && !online.some((r) => labelNames(r).includes(ownerLabel)))
      foreign.push({ slot, name: served.name, labels: labelNames(served), want: ownerLabel });
  }
  if (!missing.length && !offline.length && !foreign.length && !extra.length) return undefined;
  return { missing, offline, foreign, extra, recorded: [], seen: listed(registrations) };
}

/** A gap as text: `missing: …; offline: …[; taken over: …][; extra: …][; recorded changes: …]; listed: …`. */
export function gapText(gaps: SlotGaps): string {
  const offline = gaps.offline.map((o) => `${o.slot} (registration ${o.name} is ${o.status})`).join(', ') || 'none';
  const foreign = gaps.foreign.length
    ? `; taken over: ${gaps.foreign.map((f) => `${f.slot} (registration ${f.name} has labels ${f.labels.join(',') || 'none'}, not ${f.want})`).join(', ')}`
    : '';
  const extra = gaps.extra.length ? `; extra: ${gaps.extra.join(', ')}` : '';
  const recorded = gaps.recorded.length ? `; recorded changes: ${gaps.recorded.join(', ')}` : '';
  return `missing: ${gaps.missing.join(', ') || 'none'}; offline: ${offline}${foreign}${extra}${recorded}; listed: ${gaps.seen}`;
}

/**
 * Registrations as a Runner precondition names them, so its failure tells the cases apart:
 * `name (id N, status[, busy], labels a,b,…)`, or none.
 */
export const describeRegistrations = (rs: SlotRegistration[]) =>
  rs
    .map(
      (r) =>
        `${r.name} (id ${r.id ?? 'unknown'}, ${r.status}${r.busy ? ', busy' : ''}, labels ${labelNames(r).join(',') || 'none'})`,
    )
    .join(', ') || 'none';

/**
 * Stops or starts the systemd user services of the given Runner slots
 * (`nibfin-runner-<slot>.service`) and reads each back with `is-active`, so a scenario can run
 * with fewer active Runners than the host has. `systemctl --user` needs the user manager's
 * runtime directory, which a hosted job's shell may not set, so it is passed explicitly.
 * A failed command or a unit in the wrong state afterwards throws naming the unit.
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
 * is passed as in `setSlotServices`.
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

/** The problem naming every Runner that is not online and idle, or undefined when all are. */
export function idleProblem(runners: LocalRunner[]): string | undefined {
  const bad = runners.filter((r) => r.status !== 'online' || r.busy);
  if (!bad.length) return undefined;
  return `Runners not online and idle: ${bad.map((r) => `${r.slot} (registration ${r.name}) is ${r.status}${r.busy ? ' and busy' : ''}`).join('; ')}`;
}

/**
 * What the Runner helpers below need from the host: a Kit has all of it, and so does a
 * scenario's RunContext through `runnerHostOf`. `exec` runs a command without any secret.
 */
export interface RunnerHost {
  exec: (argv: string[], options?: { env?: Record<string, string> }) => Promise<ExecResult>;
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
 * Re-reads the execution sandbox's Runners every 10 s until they are online and idle
 * (all `count` the `nibfin` step added, or only `slots` when given), within the quiesce
 * deadline: a Runner stays busy through a Job's post steps after its container ended,
 * and while a Job starts. A wrong set of registrations or a failed read fails at once; the
 * timeout names every Runner still busy or offline and the time waited.
 */
export async function waitForIdleRunners(
  host: RunnerHost,
  count: number = runnerCount(host.facts),
  slots?: string[],
): Promise<void> {
  const execution = host.sandbox.execution;
  const start = host.now();
  const mine = (rs: LocalRunner[]) => (slots ? rs.filter((r) => slots.includes(r.slot)) : rs);
  const what = slots ? `Runners ${slots.join(', ')}` : `all ${count} Runners`;
  let last: LocalRunner[] | undefined;
  let readError: unknown;
  let logged = false;
  try {
    await remoteWait(host, `${what} of ${execution} to be online and idle`, DEADLINE.quiesce, 10_000, async () => {
      try {
        last = mine(await localRunners(host.github, execution, count));
      } catch (error) {
        readError = error;
        throw error;
      }
      const problem = idleProblem(last);
      if (problem === undefined) return last;
      if (!logged) {
        logged = true;
        host.log(`${execution}: waiting for the Runners: ${problem}`);
      }
      return undefined;
    });
  } catch (error) {
    if (host.signal.aborted || error === readError || last === undefined) throw error;
    throw new Error(
      `${idleProblem(last) ?? 'Runners not online and idle'} (after waiting ${Math.round((host.now() - start) / 1000)} s)`,
      { cause: error },
    );
  }
}

/**
 * Restarts the slots' user services (`nibfin-runner-<slot>.service`) and waits until each
 * registration reads online again, so a changed `.env` reaches the next Job. On Linux the
 * service runs on the host; on Windows inside the podman machine VM, where one POSIX script
 * restarts them all (Proposal R5.10). A failed restart throws naming the unit or the script.
 */
export async function restartSlots(host: RunnerHost, slots: string[], count: number = runnerCount(host.facts)) {
  const units = slots.map((slot) => `nibfin-runner-${slot}.service`);
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    await vmExec(
      host.exec,
      machine.name,
      `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; systemctl --user restart ${units.map(shQuote).join(' ')}`,
    );
  } else {
    const runtime = userRuntimeDir(host.env);
    const options = runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } };
    for (const unit of units) {
      const r = await host.exec(['systemctl', '--user', 'restart', unit], options);
      if (r.code !== 0)
        throw new Error(`restarting ${unit} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-1000)}`);
    }
  }
  let last = '';
  await remoteWait(host, `Runners ${slots.join(', ')} to be online after their restart`, DEADLINE.runnerOnline, 10_000, async () => {
    const rs = (await localRunners(host.github, host.sandbox.execution, count)).filter((r) => slots.includes(r.slot));
    last = rs.filter((r) => r.status !== 'online').map((r) => `${r.slot} is ${r.status}`).join('; ');
    return last ? undefined : true;
  }).catch((error: unknown) => {
    throw new Error(last ? `${error instanceof Error ? error.message : String(error)}: ${last}` : String(error), {
      cause: error,
    });
  });
}

/**
 * What happened to the Owner's Runner registrations earlier in a run: `lost` when a scenario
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
