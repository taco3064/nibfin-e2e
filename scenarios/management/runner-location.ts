import { homedir } from 'node:os';
import { posix } from 'node:path';
import type { Scenario } from '../../src/types.ts';
import { Check, tail } from '../lib/check.ts';
import { whoami } from '../lib/github.ts';
import { containerProblem, inUserManager, readHostContainer, readHostUnit, showText } from '../lib/host-unit.ts';
import type { UnitHost } from '../lib/host-unit.ts';
import type { KitFor } from '../lib/kit.ts';
import { hostContainer } from '../lib/runners.ts';
import { readMachine, runningMachines, tryExec, vmExec } from '../lib/vm.ts';

const RULE = 'R5.10';
const MARK = 'nibfin-e2e';

/** The user nibfin-host runs as and the directories its Linux install path is built from. */
export interface HostUser {
  uid: number;
  home: string;
  config: string;
  data: string;
}

/** Prints the VM user's uid, home, config and data directory on marked lines. Fixed text; nothing is interpolated. */
export const VM_USER = [
  `echo "${MARK} uid $(id -u)"`,
  `echo "${MARK} home $HOME"`,
  `echo "${MARK} config \${XDG_CONFIG_HOME:-$HOME/.config}"`,
  `echo "${MARK} data \${XDG_DATA_HOME:-$HOME/.local/share}"`,
].join('; ');

/** Reads {@link VM_USER}'s output; only its marked lines count, and a missing or malformed one throws naming it. */
export function parseVmUser(stdout: string): HostUser {
  const seen = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = new RegExp(`^${MARK} (uid|home|config|data) (.*)$`).exec(line);
    if (m) seen.set(m[1] as string, (m[2] as string).trim());
  }
  const value = (key: string, form: RegExp): string => {
    const v = seen.get(key);
    if (v === undefined || !form.test(v))
      throw new Error(`the VM printed no usable ${key} line: ${tail({ stdout, stderr: '' }, 300) || 'no output'}`);
    return v;
  };
  return {
    uid: Number(value('uid', /^\d+$/)),
    home: value('home', /^\//),
    config: value('config', /^\//),
    data: value('data', /^\//),
  };
}

export interface WinProcess {
  ProcessId: number;
  Name: string | null;
  ExecutablePath: string | null;
  CommandLine: string | null;
}

export interface WinService {
  Name: string | null;
  State: string | null;
  PathName: string | null;
}

/**
 * PowerShell `ConvertTo-Json` output: empty (no objects), a single object, or an array. Throws when it
 * is not JSON, without quoting it, as the text may hold command lines with secrets.
 */
export function parseWinList<T>(stdout: string): T[] {
  const text = stdout.replace(/^\uFEFF/, '').trim();
  if (text === '') return [];
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`${text.length} characters that are not JSON`);
  }
  const list = Array.isArray(v) ? v : [v];
  return list.filter((x): x is T => typeof x === 'object' && x !== null);
}

/** The program of a service `PathName`: the quoted part, else up to `.exe`, else the whole text. */
export function serviceProgram(pathName: string): string {
  const t = pathName.trim();
  const quoted = /^"([^"]*)"/.exec(t);
  if (quoted) return quoted[1] as string;
  return /^(.*?\.exe)(\s|$)/i.exec(t)?.[1] ?? t;
}

const namesHost = (text: string | null) => /nibfin-host/i.test(text ?? '');
/** A command line that runs `nibfin host run`, with or without a path, a file extension or quotes. */
const runsHost = (commandLine: string | null) =>
  /(^|[\s\\/])nibfin(\.\w+)?\s+host\s+run(\s|$)/i.test((commandLine ?? '').replace(/"/g, ''));

/**
 * nibfin-host on the Windows host itself, where it must not run (Proposal R5.10): a process whose
 * executable names it or whose command line runs it, or a service whose name or program names it. A
 * problem gives the process's name and PID only, never a command line, which may hold secrets.
 */
export function winHostProblems(processes: WinProcess[], services: WinService[]): string[] {
  const must = 'nibfin-host must run inside the podman machine VM';
  return [
    ...processes
      .filter((p) => namesHost(p.Name) || namesHost(p.ExecutablePath) || runsHost(p.CommandLine))
      .map((p) => `the Windows host runs nibfin-host as the process ${p.Name ?? '(no name)'} PID ${p.ProcessId}; ${must}`),
    ...services
      .filter((s) => namesHost(s.Name) || namesHost(serviceProgram(s.PathName ?? '')))
      .map((s) => `the Windows host has nibfin-host as the service ${s.Name ?? '(no name)'} (${s.State ?? 'unknown state'}); ${must}`),
  ];
}

// The harness does the matching, so no PowerShell command names what is looked for and finds itself.
const PROCESSES =
  'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
const SERVICES = 'Get-CimInstance Win32_Service | Select-Object Name,State,PathName | ConvertTo-Json -Compress';

/** One PowerShell list. Every Windows host has processes and services, so an empty list was not read. */
async function winList<T>(host: Pick<UnitHost, 'exec'>, script: string, what: string): Promise<T[]> {
  const r = await tryExec(host.exec, ['powershell', '-NoProfile', '-NonInteractive', '-Command', script]);
  const errors = tail({ stdout: '', stderr: r.stderr }) || 'no error output';
  if (r.code !== 0) throw new Error(`powershell Get-CimInstance ${what} exited ${r.code}: ${errors}`);
  let out: T[];
  try {
    out = parseWinList<T>(r.stdout);
  } catch (error) {
    throw new Error(
      `powershell Get-CimInstance ${what} printed ${error instanceof Error ? error.message : String(error)}: ${errors}`,
      { cause: error },
    );
  }
  if (!out.length) throw new Error(`powershell Get-CimInstance ${what} listed nothing: ${errors}`);
  return out;
}

/**
 * The one install path every platform uses (Proposal R5.10): the active user service generated from
 * the quadlet in the user's own directory, under the user manager and in no login session, whose
 * container runs below it and mounts the data directory at the same path. Returns what was found.
 */
async function judge(c: Check, host: UnitHost, where: string, user: HostUser): Promise<string> {
  const name = hostContainer((await whoami(host.github)).id);
  const id = name.slice('nibfin-host-'.length);
  const unit = await readHostUnit(host);
  const shown = `(${showText(unit)})`;
  c.that(
    unit.ActiveState === 'active' && unit.UnitFileState === 'generated',
    RULE,
    `${where}: ${unit.unit} is ActiveState=${unit.ActiveState || '(none)'} UnitFileState=${unit.UnitFileState || '(none)'}, expected active and generated ${shown}`,
  );
  const quadlet = posix.join(user.config, 'containers', 'systemd', `${name}.container`);
  c.that(
    !!unit.SourcePath && posix.normalize(unit.SourcePath) === quadlet,
    RULE,
    `${where}: ${unit.unit} is generated from ${unit.SourcePath || '(no SourcePath)'}, expected ${quadlet} ${shown}`,
  );
  c.that(
    inUserManager(unit.ControlGroup, user.uid),
    RULE,
    `${where}: ${unit.unit} runs in cgroup ${unit.ControlGroup || '(none)'}, expected one under user@${user.uid}.service and in no login session ${shown}`,
  );
  const container = await readHostContainer(host);
  const data = posix.join(user.data, 'nibfin', 'host', id);
  c.that(
    container.mounts.some((m) => m.source === data && m.destination === data),
    RULE,
    `${where}: the container ${name} does not mount ${data} at the same path; its mounts: ${container.mounts.map((m) => `${m.source}:${m.destination}`).join(', ') || 'none'}`,
  );
  const problem = await containerProblem(host, unit, container);
  if (problem !== undefined) c.fail(RULE, `${where}: ${problem}`);
  return `${unit.unit}, generated from ${quadlet}, runs the container ${name} with ${data} under user@${user.uid}.service ${where}`;
}

export interface LocationDeps {
  /** The host user's uid (`process.getuid()`). */
  uid?: number;
}

/**
 * Proposal R5.10: on Linux nibfin-host runs directly on the host; on Windows inside the
 * `podman machine` Linux VM and not on the Windows host; on both as the user service of a Podman
 * quadlet with the same Linux install path. Reads the host and the VM (`podman machine ssh`); writes nothing.
 */
export function runnerLocation(kitFor: KitFor, deps: LocationDeps = {}): Scenario {
  return {
    id: 'runner-location',
    rules: [RULE],
    platforms: ['linux', 'windows'],
    requires: ['nibfin'],
    async run(ctx) {
      const host: UnitHost = kitFor(ctx);
      const c = new Check();
      const summary: string[] = [];

      if (host.platform === 'linux') {
        await c.part(RULE, async () => {
          const uid = deps.uid ?? process.getuid?.();
          if (uid === undefined) throw new Error('the host user has no uid');
          const home = host.env.HOME?.trim() || homedir();
          const config = host.env.XDG_CONFIG_HOME?.trim() || posix.join(home, '.config');
          const data = host.env.XDG_DATA_HOME?.trim() || posix.join(home, '.local', 'share');
          summary.push(await judge(c, host, 'on the Linux host', { uid, home, config, data }));
        });
        // With no machine running, Podman's containers are on this host and not in a VM.
        await c.part(RULE, async () => {
          for (const m of await runningMachines(host.exec))
            c.fail(RULE, `podman machine ${m} is running; on Linux nibfin-host runs directly on the host`);
          summary.push('no podman machine is running');
        });
      }

      if (host.platform === 'windows') {
        await c.part(RULE, async () => {
          const processes = await winList<WinProcess>(host, PROCESSES, 'Win32_Process');
          const services = await winList<WinService>(host, SERVICES, 'Win32_Service');
          for (const problem of winHostProblems(processes, services)) c.fail(RULE, problem);
          summary.push(
            `none of ${processes.length} processes and ${services.length} services of the Windows host is nibfin-host`,
          );
        });
        await c.part(RULE, async () => {
          const machine = await readMachine(host.exec);
          if (
            !c.that(
              machine.state === 'running',
              RULE,
              `podman machine ${machine.name} is ${machine.state || '(no State)'}, expected running`,
            )
          )
            return;
          const user = parseVmUser(await vmExec(host.exec, machine.name, VM_USER));
          summary.push(await judge(c, host, `inside podman machine ${machine.name}`, user));
        });
      }

      return c.outcome(summary.join('; '));
    },
  };
}
