import type { ExecResult } from '../../src/host/exec.ts';
import { readHostState, readTask } from '../../src/host/hoststate.ts';
import type { HostRun, LinuxHostState, WindowsHostState } from '../../src/host/hoststate.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, precondition, tail } from '../lib/check.ts';
import { nibfinFacts } from '../lib/github.ts';
import type { NibfinFacts } from '../lib/github.ts';
import { downProblem, hostText, readHostStatus, slotTotal } from '../lib/host-status.ts';
import { inUserManager, readHostUnit, showText } from '../lib/host-unit.ts';
import type { HostUnit } from '../lib/host-unit.ts';
import { runnerHostOf, waitForIdleRunners } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { startTask } from '../lib/start-task.ts';
import { runningMachines } from '../lib/vm.ts';
import { waitFor } from '../lib/wait.ts';
import { hostRun, newTasks } from './runner-add-setup.ts';

// Proposal R5.12: `podman machine` must not depend on the terminal or program that started
// it. Windows: the machine outlives the provisioning `station add` and the R5.13 start task.
// Linux has no machine (R5.10): nibfin-host's unit runs under the user manager, not a session.

const RULE = 'R5.12';
/** Task Scheduler: SCHED_S_TASK_RUNNING and SCHED_S_TASK_HAS_NOT_RUN. */
const TASK_RUNNING = 0x41301;
const TASK_HAS_NOT_RUN = 0x41303;
/** How long nibfin-host inside the VM gets to start and connect to the Worker after the task ended. */
export const SETTLE_MS = 120_000;

export const hex = (n: number | undefined) => (n === undefined ? 'none' : `0x${n.toString(16)}`);

// ---- Windows: the scheduled task's run state ----

export interface TaskRun {
  state: string;
  lastRunTime: string;
  lastResult: number | undefined;
}

/** The `{state, lastRunTime, lastResult}` object the task-run read prints; throws naming the text otherwise. */
export function parseTaskRun(stdout: string): TaskRun {
  let v: unknown;
  try {
    v = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`task run state is not JSON: ${stdout.trim().slice(0, 300) || 'empty output'}`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof (v as { state?: unknown }).state !== 'string') {
    throw new Error(`task run state has no state: ${stdout.trim().slice(0, 300)}`);
  }
  const o = v as { state: string; lastRunTime?: unknown; lastResult?: unknown };
  return {
    state: o.state,
    lastRunTime: typeof o.lastRunTime === 'string' ? o.lastRunTime : '',
    lastResult: typeof o.lastResult === 'number' && Number.isFinite(o.lastResult) ? o.lastResult : undefined,
  };
}

/** The task ran since `before` and has ended: not running or queued, a new run time, and a final last result. */
export function taskEnded(run: TaskRun, before: TaskRun): boolean {
  const state = run.state.toLowerCase();
  if (state === 'running' || state === 'queued') return false;
  if (run.lastRunTime === '' || run.lastRunTime === before.lastRunTime) return false;
  return run.lastResult !== undefined && run.lastResult !== TASK_RUNNING && run.lastResult !== TASK_HAS_NOT_RUN;
}

// ---- Windows: process snapshots ----

export interface Proc {
  pid: number;
  ppid: number;
  name: string;
  created: string;
}

export interface Snapshot {
  /** The PowerShell process that took the snapshot. */
  self: number;
  procs: Proc[];
}

/** One `Win32_Process` snapshot; entries without a numeric pid are skipped, a missing `procs` array throws. */
export function parseProcesses(stdout: string): Snapshot {
  let v: unknown;
  try {
    v = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`process snapshot is not JSON: ${stdout.trim().slice(0, 300) || 'empty output'}`);
  }
  const o = (v && typeof v === 'object' ? v : {}) as { self?: unknown; procs?: unknown };
  if (!Array.isArray(o.procs)) throw new Error(`process snapshot has no procs array: ${stdout.trim().slice(0, 300)}`);
  const procs: Proc[] = [];
  for (const x of o.procs as unknown[]) {
    const p = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    if (typeof p.pid !== 'number' || !Number.isFinite(p.pid)) continue;
    procs.push({
      pid: p.pid,
      ppid: typeof p.ppid === 'number' ? p.ppid : -1,
      name: typeof p.name === 'string' ? p.name : '',
      created: typeof p.created === 'string' ? p.created : '',
    });
  }
  return { self: typeof o.self === 'number' ? o.self : -1, procs };
}

const time = (s: string) => {
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
};

/** Whether `parent` was created after `child`, so it reuses the pid of the child's real, ended parent (Win32_Process). */
function createdAfter(parent: Proc, child: Proc): boolean {
  const a = time(parent.created);
  const b = time(child.created);
  return a !== undefined && b !== undefined && a > b;
}

export interface Stranded extends Proc {
  why: string;
}

/**
 * Processes alive in `after`, not in `before`, that still depend on the ended task: a
 * console host (`conhost.exe`, `OpenConsole.exe`) whose opener is gone, and any new
 * `podman.exe`. The snapshot's own process and its direct children are not counted.
 */
export function strandedConsoles(before: Snapshot, after: Snapshot): Stranded[] {
  const had = new Set(before.procs.map((p) => `${p.pid}|${p.created}`));
  const byPid = new Map(after.procs.map((p) => [p.pid, p]));
  const out: Stranded[] = [];
  for (const p of after.procs) {
    if (had.has(`${p.pid}|${p.created}`) || p.pid === after.self || p.ppid === after.self) continue;
    const name = p.name.toLowerCase();
    const parent = byPid.get(p.ppid);
    const gone = !parent || createdAfter(parent, p);
    if ((name === 'conhost.exe' || name === 'openconsole.exe') && gone)
      out.push({ ...p, why: 'a console whose opener is gone' });
    else if (name === 'podman.exe')
      out.push({ ...p, why: `a podman.exe still alive (parent ${gone ? 'gone' : (parent?.name ?? '?')})` });
  }
  return out;
}

/** `podman machine inspect`'s first machine state; throws when it cannot be read. */
export function machineState(stdout: string): string {
  const v: unknown = JSON.parse(stdout.trim());
  const state = Array.isArray(v) ? (v[0] as { State?: unknown } | undefined)?.State : undefined;
  if (typeof state !== 'string') throw new Error(`podman machine inspect has no State: ${stdout.trim().slice(0, 300)}`);
  return state;
}

// ---- Linux ----

/** Undefined when the unit is active in a cgroup under `user@<uid>.service` and not in a login session scope; otherwise the problem. */
export function unitDetached(unit: HostUnit, uid: number): string | undefined {
  if (unit.ActiveState === 'active' && inUserManager(unit.ControlGroup, uid)) return undefined;
  return `user unit ${unit.unit} must be active under user@${uid}.service and not in a login session; it is ${unit.ActiveState || 'of unknown state'} in ${unit.ControlGroup || 'no control group'} (${showText(unit)})`;
}

// ---- host reads ----

const PS = ['powershell', '-NoProfile', '-NonInteractive', '-Command'];

const TASK_RUN =
  '$t = Get-ScheduledTask -TaskPath $env:NIBFIN_E2E_TASK_PATH -TaskName $env:NIBFIN_E2E_TASK_NAME; ' +
  '$i = Get-ScheduledTaskInfo -TaskPath $env:NIBFIN_E2E_TASK_PATH -TaskName $env:NIBFIN_E2E_TASK_NAME; ' +
  "@{ state = [string]$t.State; lastRunTime = if ($i.LastRunTime) { $i.LastRunTime.ToString('o') } else { '' }; lastResult = [int64]$i.LastTaskResult } | ConvertTo-Json -Compress";

const START_TASK = 'Start-ScheduledTask -TaskPath $env:NIBFIN_E2E_TASK_PATH -TaskName $env:NIBFIN_E2E_TASK_NAME';

const SNAPSHOT =
  '@{ self = $PID; procs = @(Get-CimInstance Win32_Process | ForEach-Object { @{ pid = [int64]$_.ProcessId; ppid = [int64]$_.ParentProcessId; name = [string]$_.Name; ' +
  "created = if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { '' } } }) } | ConvertTo-Json -Compress -Depth 3";

const taskEnv = (fullName: string) => {
  const cut = fullName.lastIndexOf('\\') + 1;
  return { NIBFIN_E2E_TASK_PATH: fullName.slice(0, cut), NIBFIN_E2E_TASK_NAME: fullName.slice(cut) };
};

const failed = (what: string, r: ExecResult) => new Error(`${what} exited ${r.code}: ${tail(r, 400)}`);

/** The first recorded provisioning command when it is the `station add` that started the machine and has a numeric exit code. */
export function provisioningAdd<T extends { args: string[]; code: number }>(commands: T[]): T | undefined {
  const add = commands[0];
  return add && add.args.slice(0, 2).join(' ') === 'station add' && typeof add.code === 'number' ? add : undefined;
}

async function readTaskRun(run: HostRun, task: string): Promise<TaskRun> {
  const r = await run([...PS, TASK_RUN], taskEnv(task));
  if (r.code !== 0) throw failed(`reading task ${task}`, r);
  return parseTaskRun(r.stdout);
}

async function snapshot(run: HostRun): Promise<Snapshot> {
  const r = await run([...PS, SNAPSHOT]);
  if (r.code !== 0) throw failed('the Win32_Process snapshot', r);
  return parseProcesses(r.stdout);
}

async function inspect(run: HostRun): Promise<string> {
  const r = await run(['podman', 'machine', 'inspect']);
  if (r.code !== 0) throw failed('podman machine inspect', r);
  return machineState(r.stdout);
}

/** Why nibfin-host does not serve its slots, with the state read, or undefined when it does. */
async function notServing(host: RunnerHost, count?: number): Promise<string | undefined> {
  const status = await readHostStatus(host.ghNibfin);
  const down = downProblem(status);
  if (down !== undefined) return `${down}; ${hostText(status)}`;
  if (count !== undefined && slotTotal(status) !== count)
    return `it has ${slotTotal(status)} slot(s), expected the ${count} provisioned; ${hostText(status)}`;
  return undefined;
}

// ---- legs ----

async function windowsLeg(
  ctx: RunContext,
  host: RunnerHost,
  c: Check,
  run: HostRun,
  before: WindowsHostState,
  now: WindowsHostState,
  facts: NibfinFacts,
): Promise<{ summary?: string; pre?: string }> {
  // Teardown backstop, even when a leg is skipped or the body aborted: only what fits the cleanup timeout.
  ctx.defer(async () => {
    const r = await ctx.exec(['podman', 'machine', 'inspect']);
    let state: string | undefined;
    try {
      state = r.code === 0 ? machineState(r.stdout) : undefined;
    } catch {
      state = undefined;
    }
    if (state !== 'running') await ctx.exec(['podman', 'machine', 'start']);
  });

  // Leg 1: the provisioning station add, which started the machine (R5.27), has exited.
  await c.part(RULE, async () => {
    const add = facts.commands[0];
    const exited = provisioningAdd(facts.commands) !== undefined;
    if (
      !c.that(
        exited,
        RULE,
        `the provisioning station add has no recorded exit (first command: ${add?.args.join(' ') ?? 'none'})`,
        true,
      ) ||
      !add
    )
      return;
    const state = await inspect(run);
    c.that(
      state === 'running',
      RULE,
      `podman machine is ${state} although the station add that started it exited (code ${add.code})`,
    );
    const problem = await notServing(host);
    c.that(
      problem === undefined,
      RULE,
      `nibfin-host does not serve its slots after the station add that started the machine exited (code ${add.code}): ${problem ?? ''}`,
    );
  });

  // Leg 2: stopped, restarted by the R5.13 task, and the task has ended.
  let task: string | undefined;
  await c.part(RULE, async () => {
    const tasks = newTasks(before, now);
    const details = await Promise.all(tasks.map(async (t) => ({ t, d: await readTask(run, t) })));
    task = startTask(details)?.t;
    c.that(!!task, RULE, `no new scheduled task runs podman machine start (new tasks: ${tasks.join(', ') || 'none'})`);
  });
  if (!task) return {};
  const name = task;

  try {
    await waitForIdleRunners(host);
  } catch (error) {
    c.unjudged(RULE, `the Runner slots did not get idle, so the machine was not stopped: ${message(error)}`);
    return {};
  }

  try {
    const runBefore = await readTaskRun(run, name);
    const snap1 = await snapshot(run);

    const stop = await run(['podman', 'machine', 'stop']);
    const stopped = stop.code === 0 ? await inspect(run) : undefined;
    if (stop.code !== 0 || stopped === 'running') {
      return {
        pre: `podman machine stop did not stop the machine (exit ${stop.code}, state ${stopped ?? 'unread'}): ${tail(stop, 300)}`,
      };
    }

    const started = await run([...PS, START_TASK], taskEnv(name));
    if (
      !c.that(
        started.code === 0,
        RULE,
        `Start-ScheduledTask for task ${name} exited ${started.code}: ${tail(started, 300)}`,
        true,
      )
    )
      return {};

    let last: TaskRun = runBefore;
    try {
      last = await waitFor(
        async () => (last = await readTaskRun(run, name)),
        (r) => taskEnded(r, runBefore),
        {
          what: `task ${name} to end`,
          deadlineMs: 5 * 60_000,
          intervalMs: 5_000,
          signal: ctx.signal,
          now: host.now,
          sleep: host.sleep,
        },
      );
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      c.unjudged(
        RULE,
        `task ${name} still ${last.state} after 300 s (last run ${last.lastRunTime || 'never'}, last result ${hex(last.lastResult)}; ${message(error)})`,
      );
      return {};
    }

    await host.sleep(SETTLE_MS);
    const secs = SETTLE_MS / 1000;

    await c.part(RULE, async () => {
      const state = await inspect(run);
      c.that(
        state === 'running',
        RULE,
        `podman machine is ${state} ${secs} s after task ${name} ended (last result ${hex(last.lastResult)})`,
      );
    });
    await c.part(RULE, async () => {
      const problem = await notServing(host, facts.runnerCount);
      c.that(
        problem === undefined,
        RULE,
        `nibfin-host does not serve its slots ${secs} s after task ${name} restarted the machine: ${problem ?? ''}`,
      );
    });
    await c.part(RULE, async () => {
      const snap2 = await snapshot(run);
      for (const p of strandedConsoles(snap1, snap2)) {
        c.fail(RULE, `${p.name} (pid ${p.pid}, parent pid ${p.ppid}) is still open after task ${name} ended: ${p.why}`);
      }
    });
    return { summary: `task ${name} restarted the machine and ended (last result ${hex(last.lastResult)})` };
  } catch (error) {
    c.unjudged(RULE, `task ${name}: ${message(error)}`);
    return {};
  } finally {
    await c.part(RULE, async () => {
      try {
        let state: string | undefined;
        try {
          state = await inspect(run);
        } catch {
          state = undefined;
        }
        if (state !== 'running') {
          const r = await run(['podman', 'machine', 'start']);
          if (r.code !== 0) throw failed('podman machine start', r);
        }
        // A status read that fails while the machine comes up is read again; the timeout names the last one.
        await waitFor(async () => (await notServing(host)) ?? 'serving', (state) => state === 'serving', {
          what: 'nibfin-host to serve its slots again',
          deadlineMs: 5 * 60_000,
          intervalMs: 10_000,
          signal: ctx.signal,
          now: host.now,
          sleep: host.sleep,
        });
      } catch (error) {
        throw new Error(`restore: ${message(error)}`, { cause: error });
      }
    });
  }
}

async function linuxLeg(host: RunnerHost, c: Check, now: LinuxHostState, uid: number | undefined): Promise<void> {
  await c.part(RULE, async () => {
    if (uid === undefined) throw new Error('the host user has no uid');
    const problem = unitDetached(await readHostUnit(host), uid);
    if (problem !== undefined) c.fail(RULE, problem);
  });
  c.that(now.linger === 'yes', RULE, `Linger is "${now.linger}"; the user manager would stop with the last session`);
  await c.part(RULE, async () => {
    for (const m of await runningMachines(host.exec))
      c.fail(RULE, `podman machine ${m} is running; nibfin-host's Podman must not use one on Linux`);
  });
}

export interface DetachedDeps {
  /** The host reads and the clock; tests replace them. */
  host?: (ctx: RunContext) => RunnerHost;
  /** The host user's uid (`process.getuid()`). */
  uid?: number;
}

export function createPodmanMachineDetached(deps: DetachedDeps = {}): Scenario {
  return {
    id: 'podman-machine-detached',
    rules: [RULE],
    platforms: ['linux', 'windows'],
    requires: ['nibfin'],
    async run(ctx) {
      const c = new Check();
      const facts = nibfinFacts(ctx);
      const run = hostRun(ctx);
      const host = (deps.host ?? runnerHostOf)(ctx);
      const now = await readHostState(run, ctx.target.platform);
      const before = facts.hostBefore;
      if (now.platform !== ctx.target.platform || before.platform !== ctx.target.platform) {
        return precondition(
          `host state is ${now.platform} now and ${before.platform} before station add, target ${ctx.target.platform}`,
        );
      }
      if (now.platform === 'linux') {
        await linuxLeg(host, c, now, deps.uid ?? process.getuid?.());
        return c.outcome("nibfin-host's user unit runs under the user manager, with linger and no podman machine");
      }
      if (now.platform === 'windows' && before.platform === 'windows') {
        const { summary, pre } = await windowsLeg(ctx, host, c, run, before, now, facts);
        if (pre && !c.problems.length) return precondition(pre);
        if (pre) c.unjudged(RULE, `precondition not reached: ${pre}`);
        return c.outcome(`podman machine ran after station add exited; ${summary ?? 'task restart not checked'}`);
      }
      return precondition(`platform ${ctx.target.platform} is not covered`);
    },
  };
}

export const podmanMachineDetached: Scenario = createPodmanMachineDetached();
