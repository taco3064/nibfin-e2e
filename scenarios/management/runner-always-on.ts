import { readRequestsOverride } from '../../src/host/hoststate.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, precondition, tail } from '../lib/check.ts';
import { nibfinFacts } from '../lib/github.ts';
import { downProblem, hostText, isInstalled, readHostStatus } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { cgroupOf, inUserManager, readCgroup, readHostContainer, readHostUnit, showText } from '../lib/host-unit.ts';
import { runnerHostOf } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';
import { hostRun } from './runner-add-setup.ts';

/**
 * The idle wait with no command running: 5× WSL's default `vmIdleTimeout` (60 s) and 20× its
 * `instanceIdleTimeout` (15 s), with time for the Worker to see a stopped nibfin-host as gone.
 */
export const ALWAYS_ON_WAIT_MS = 300_000;

export interface Inhibitor {
  what: string[];
  who: string;
  why: string;
  mode: string;
  uid: number;
  pid: number;
}

/** `busctl --json=short call … ListInhibitors` output (`a(ssssuu)`); throws on any other shape. */
export function parseInhibitors(json: string): Inhibitor[] {
  const bad = () => new Error(`ListInhibitors output is not a(ssssuu) JSON: ${json.trim().slice(0, 400) || '(empty)'}`);
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    throw bad();
  }
  const data = (v as { type?: unknown; data?: unknown } | null)?.data;
  if ((v as { type?: unknown } | null)?.type !== 'a(ssssuu)' || !Array.isArray(data) || !Array.isArray(data[0]))
    throw bad();
  return (data[0] as unknown[]).map((row) => {
    if (!Array.isArray(row) || row.length !== 6) throw bad();
    const [what, who, why, mode, uid, pid] = row as unknown[];
    if (
      typeof what !== 'string' ||
      typeof who !== 'string' ||
      typeof why !== 'string' ||
      typeof mode !== 'string' ||
      typeof uid !== 'number' ||
      typeof pid !== 'number'
    )
      throw bad();
    return { what: what.split(':').filter(Boolean), who, why, mode, uid, pid };
  });
}

/** The section headers `powercfg /requests` prints. */
const SECTIONS = new Set(['DISPLAY', 'SYSTEM', 'AWAYMODE', 'EXECUTION', 'PERFBOOST', 'ACTIVELOCKSCREEN']);

export interface PowerRequest {
  section: string;
  entry: string;
  detail: string;
}

/** `powercfg /requests` entries by section; throws when no known section header is present. */
export function parsePowerRequests(stdout: string): PowerRequest[] {
  const out: PowerRequest[] = [];
  let section: string | undefined;
  let headers = 0;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^([A-Z]+):$/.exec(line);
    if (h && SECTIONS.has(h[1] as string)) {
      section = h[1] as string;
      headers++;
      continue;
    }
    if (line === '' || section === undefined || /^none\.?$/i.test(line)) continue;
    const last = out.at(-1);
    if (line.startsWith('[') || !last || last.section !== section) out.push({ section, entry: line, detail: '' });
    else last.detail = last.detail ? `${last.detail} ${line}` : line;
  }
  if (!headers)
    throw new Error(
      `powercfg /requests output has no known section header: ${stdout.trim().slice(0, 400) || '(empty)'}`,
    );
  return out;
}

/** The override lines of `powercfg /requestsoverride`, each prefixed with its caller-type header. */
export function overrideLines(stdout: string): string[] {
  const out: string[] = [];
  let header = '';
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (/^\[[A-Z]+\]$/.test(line)) header = line;
    else out.push(header ? `${header} ${line}` : line);
  }
  return out;
}

const CALLER = /podman|gvproxy|win-sshproxy|\bwsl|wslservice|wslhost|wslrelay|vmmem|vmcompute|lxssmanager|nibfin/i;

/** Whether a power request entry or its detail names Podman, WSL or Nibfin (not GitHub's hosted agent). */
export const nibfinPowerCaller = (text: string): boolean => CALLER.test(text);

export interface AlwaysOnDeps {
  /** The host reads and the clock; tests replace them. */
  host?: (ctx: RunContext) => RunnerHost;
  /** The host user's uid (`process.getuid()`). */
  uid?: number;
}

/**
 * nibfin-host right after the idle wait: its service is active, the container is the one from before
 * the wait, and it is connected to the Worker. Each start of the service makes a new container, so
 * another id means that nibfin-host, or the machine under it, stopped and started again. The first two
 * are judged on the first read. nibfin-host connects again by itself after a dropped link, so only a
 * link that stays down is a failure.
 */
async function afterWait(host: RunnerHost, c: Check, idBefore: string | undefined, waitS: number): Promise<void> {
  let serving = false;
  let last: HostStatus | undefined;
  await c.part('R5.11', async () => {
    last = await readHostStatus(host.ghNibfin);
    serving = c.that(
      last.nibfinHost?.service === 'active',
      'R5.11',
      `nibfin-host's service is ${last.nibfinHost?.service || 'unknown'} after ${waitS} s idle, expected active; ${hostText(last)}`,
    );
  });
  await c.part('R5.11', async () => {
    const now = await readHostContainer(host);
    c.that(
      now.running,
      'R5.11',
      `the container ${now.name} (${now.id}) is not running after ${waitS} s idle`,
    );
    c.that(
      idBefore === undefined || now.id === idBefore,
      'R5.11',
      `the container ${now.name} is ${now.id} after ${waitS} s idle and was ${idBefore ?? 'not read'} before, so nibfin-host stopped and started again during the wait`,
    );
  });
  if (!serving) return;
  await c.part('R5.11', async () => {
    try {
      await remoteWait(host, 'nibfin-host to be connected to the Worker', DEADLINE.runnerOnline, 10_000, async () => {
        if (last !== undefined && downProblem(last) === undefined) return true;
        last = await readHostStatus(host.ghNibfin);
        return downProblem(last) === undefined ? true : undefined;
      });
    } catch (error) {
      if (host.signal.aborted) throw error;
      throw new Error(`after ${waitS} s idle: ${message(error)}; ${last ? hostText(last) : 'no status read'}`, { cause: error });
    }
  });
}

export function createRunnerAlwaysOn(deps: AlwaysOnDeps = {}): Scenario {
  return {
    id: 'runner-always-on',
    rules: ['R5.11'],
    platforms: ['linux', 'windows'],
    requires: ['nibfin'],
    async run(ctx) {
      const c = new Check();
      const facts = nibfinFacts(ctx);
      const host = (deps.host ?? runnerHostOf)(ctx);
      const waitS = ALWAYS_ON_WAIT_MS / 1000;

      // (a) Before the wait: the provisioning runner add has exited and nibfin-host serves its slots.
      const before = await readHostStatus(host.ghNibfin);
      if (!isInstalled(before))
        return precondition(
          `${hostText(before)}, so there is no nibfin-host to keep running (runner-add-setup checks runner add)`,
        );
      const down = downProblem(before);
      c.that(
        down === undefined,
        'R5.11',
        `before the wait, after the provisioning runner add has exited, nibfin-host does not serve its slots: ${down ?? ''}; ${hostText(before)}`,
      );
      let idBefore: string | undefined;
      await c.part('R5.11', async () => {
        idBefore = (await readHostContainer(host)).id;
      });
      const running = facts.commands.filter((x) => typeof x.code !== 'number');
      c.that(
        !running.length,
        'R5.11',
        `provisioning commands without an exit code: ${running.map((x) => x.args.join(' ')).join(', ')}`,
        true,
      );

      // (b) The wait, with no gh nibfin, podman or other host command running.
      ctx.log(`runner-always-on: waiting ${waitS} s with no command running`);
      await host.sleep(ALWAYS_ON_WAIT_MS);

      // (c) The machine first, as any other read needs it, then the same nibfin-host as before.
      if (host.platform === 'windows') await machineRuns(ctx, c);
      await afterWait(host, c, idBefore, waitS);

      let summary = '';
      if (host.platform === 'linux') summary = await linux(ctx, c, facts.hostBefore, host, deps.uid ?? process.getuid?.());
      if (host.platform === 'windows') summary = await windows(ctx, c, facts.hostBefore);
      return c.outcome(
        `after ${waitS} s idle, the container ${idBefore ?? 'not read'} of nibfin-host still runs and is connected; ${summary}; no sleep/idle inhibitor or power request`,
      );
    },
  };
}

export const runnerAlwaysOn: Scenario = createRunnerAlwaysOn();

const show = (r: ExecResult) => tail(r, 300) || `exit ${r.code}, no output`;

/** (d) nibfin-host's service runs under the user manager and not in a login session, and nothing keeps the host awake. */
async function linux(
  ctx: RunContext,
  c: Check,
  hostBefore: ReturnType<typeof nibfinFacts>['hostBefore'],
  host: RunnerHost,
  uid: number | undefined,
): Promise<string> {
  let name = 'the user service of nibfin-host';
  await c.part('R5.11', async () => {
    const unit = await readHostUnit(host);
    name = unit.unit;
    const values = `(${showText(unit)})`;
    c.that(
      unit.ActiveState === 'active',
      'R5.11',
      `user unit ${name} is not active after ${ALWAYS_ON_WAIT_MS / 1000} s idle ${values}`,
    );
    c.that(
      inUserManager(unit.ControlGroup, uid),
      'R5.11',
      `user unit ${name} does not run under user@${uid ?? '?'}.service outside any login session ${values}`,
    );
    const pid = Number(unit.MainPID);
    if (!c.that(Number.isSafeInteger(pid) && pid > 0, 'R5.11', `user unit ${name} has no main process ${values}`)) return;
    const { path, text } = await readCgroup(host, pid);
    const own = unit.ControlGroup;
    c.that(
      !!path && !!own && (path === own || path.startsWith(`${own}/`)),
      'R5.11',
      `user unit ${name} main process ${pid} is in cgroup ${path ?? `unknown (read: ${text || 'nothing'})`}, expected under ${own || '(no ControlGroup)'} ${values}`,
    );
  });

  // Nothing Nibfin set up holds a sleep or idle inhibitor.
  await c.part('R5.11', async () => {
    const r = await ctx.exec([
      'busctl',
      '--json=short',
      'call',
      'org.freedesktop.login1',
      '/org/freedesktop/login1',
      'org.freedesktop.login1.Manager',
      'ListInhibitors',
    ]);
    if (r.code !== 0)
      return c.unjudged('R5.11', `logind inhibitors cannot be read: busctl ListInhibitors exited ${r.code}: ${show(r)}`);
    let locks: Inhibitor[];
    try {
      locks = parseInhibitors(r.stdout);
    } catch (error) {
      return c.unjudged(
        'R5.11',
        `logind inhibitors cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const l of locks.filter((x) => x.what.includes('sleep') || x.what.includes('idle'))) {
      const comm = await ctx.exec(['cat', `/proc/${l.pid}/comm`]);
      const cg = await ctx.exec(['cat', `/proc/${l.pid}/cgroup`]);
      if (comm.code !== 0 && cg.code !== 0) continue; // the process has gone, so the lock is released
      const name = comm.code === 0 ? comm.stdout.trim() : '?';
      const ours =
        inUserManager(cg.code === 0 ? cgroupOf(cg.stdout) : undefined, uid) ||
        /podman|conmon|nibfin/i.test(`${name} ${l.who}`);
      c.that(
        !ours,
        'R5.11',
        `inhibitor "${l.what.join(':')}" (mode ${l.mode}) held by ${l.who} (pid ${l.pid}, comm ${name}, why "${l.why}") keeps the host awake`,
      );
    }
  });

  // sleep.target and suspend.target are not masked.
  await c.part('R5.11', async () => {
    const targets = ['sleep.target', 'suspend.target'];
    const r = await ctx.exec(['systemctl', 'show', '-p', 'LoadState', '--value', ...targets]);
    const states = r.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (r.code !== 0 || states.length !== targets.length)
      return c.unjudged(
        'R5.11',
        `systemctl show -p LoadState sleep.target suspend.target cannot be read (exit ${r.code}): ${show(r)}`,
      );
    targets.forEach((t, i) => {
      const before =
        hostBefore.platform === 'linux' && hostBefore.systemFiles.includes(t) ? ' (the mask predates runner add)' : '';
      c.that(states[i] !== 'masked', 'R5.11', `${t} is masked${before}, so the host cannot sleep`);
    });
  });
  return `${name} active under the user manager`;
}

async function machineRuns(ctx: RunContext, c: Check): Promise<void> {
  await c.part('R5.11', async () => {
    const r = await ctx.exec(['podman', 'machine', 'inspect']);
    const state = r.code === 0 ? (JSON.parse(r.stdout) as { State?: string }[])[0]?.State : undefined;
    c.that(
      state === 'running',
      'R5.11',
      `podman machine is ${state ?? `not readable (${show(r)})`} after ${ALWAYS_ON_WAIT_MS / 1000} s idle, expected running`,
      state === undefined,
    );
  });
}

async function windows(
  ctx: RunContext,
  c: Check,
  hostBefore: ReturnType<typeof nibfinFacts>['hostBefore'],
): Promise<string> {
  // (e) The machine keeps running on its own: no process that started it remains.
  await c.part('R5.11', async () => {
    const script =
      'ConvertTo-Json -Compress @(Get-Process -Name gh-nibfin -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })';
    const r = await ctx.exec(['powershell', '-NoProfile', '-NonInteractive', '-Command', script]);
    if (r.code !== 0) return c.unjudged('R5.11', `the gh-nibfin processes cannot be listed: ${show(r)}`);
    const v: unknown = JSON.parse(r.stdout.trim() || '[]');
    const pids = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'number');
    c.that(
      !pids.length,
      'R5.11',
      `gh-nibfin processes ${pids.join(', ')} are still running; podman machine must not depend on the process that started it`,
    );
  });

  // No power request from Podman, WSL or Nibfin keeps the host awake.
  await c.part('R5.11', async () => {
    const r = await ctx.exec(['powercfg', '/requests']);
    if (r.code !== 0) return c.unjudged('R5.11', `powercfg /requests cannot be read (exit ${r.code}): ${show(r)}`);
    let requests: PowerRequest[];
    try {
      requests = parsePowerRequests(r.stdout);
    } catch (error) {
      return c.unjudged('R5.11', error instanceof Error ? error.message : String(error));
    }
    for (const q of requests.filter(
      (x) => ['SYSTEM', 'AWAYMODE', 'EXECUTION'].includes(x.section) && nibfinPowerCaller(`${x.entry} ${x.detail}`),
    )) {
      c.fail('R5.11', `power request ${q.section}: ${q.entry}${q.detail ? ` (${q.detail})` : ''} keeps the host awake`);
    }
  });
  await c.part('R5.11', async () => {
    if (hostBefore.platform !== 'windows')
      throw new Error(`the host state before runner add is for ${hostBefore.platform}, expected windows`);
    const was = hostBefore.requestsOverride;
    if (!was.ok)
      return c.unjudged(
        'R5.11',
        `the power request overrides before runner add could not be read: ${was.output.slice(-300)}`,
      );
    const now = await readRequestsOverride(hostRun(ctx));
    if (!now.ok) return c.unjudged('R5.11', `the power request overrides cannot be read now: ${now.output.slice(-300)}`);
    const had = new Set(overrideLines(was.output));
    for (const l of overrideLines(now.output).filter((x) => !had.has(x)))
      c.fail('R5.11', `power request override gained since before runner add: ${l}`);
  });
  return 'podman machine running with no gh-nibfin process';
}
