// The test owner's nibfin-host as systemd and Podman show it: the user service its quadlet generates
// and the container that service runs. On Windows both are inside the podman machine VM (Proposal R5.10).
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import { tail } from './check.ts';
import { whoami } from './github.ts';
import { hostContainer, hostUnit } from './runners.ts';
import type { RunnerHost } from './runners.ts';
import { readMachine, shQuote, tryExec, vmExec } from './vm.ts';

/** What the reads need of a host; a Kit and `runnerHostOf(ctx)` both give it. */
export type UnitHost = Pick<RunnerHost, 'exec' | 'env' | 'github' | 'platform'>;

const PROPS = ['ActiveState', 'SubState', 'UnitFileState', 'ControlGroup', 'MainPID', 'FragmentPath', 'SourcePath'] as const;
type Prop = (typeof PROPS)[number];

/** A unit's properties as systemd prints them; one it did not print is absent. */
export type HostUnit = { unit: string } & Partial<Record<Prop, string>>;

/** `systemctl show` output of one unit: its `Key=Value` lines, without CR characters. */
export function parseShow(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  return out;
}

/** The unified (`0::<path>`) cgroup of a `/proc/<pid>/cgroup` text, or undefined (cgroup v1). */
export function cgroupOf(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) if (line.startsWith('0::')) return line.slice(3).trim();
  return undefined;
}

/** Whether a cgroup path lies under the user manager `user@<uid>.service` and in no login session scope. */
export function inUserManager(path: string | undefined, uid: number | undefined): boolean {
  if (!path || uid === undefined) return false;
  const parts = path.split('/');
  return parts.includes(`user@${uid}.service`) && !parts.some((p) => /^session-.*\.scope$/.test(p));
}

/** A unit's properties as a failure quotes them. */
export const showText = (u: HostUnit): string =>
  PROPS.filter((p) => u[p] !== undefined).map((p) => `${p}=${u[p] || '(empty)'}`).join(' ') || 'no property';

/** The user service of the test owner's nibfin-host; a failed command or one that prints no property throws. */
export async function readHostUnit(host: UnitHost): Promise<HostUnit> {
  const unit = hostUnit((await whoami(host.github)).id);
  const argv = ['systemctl', '--user', 'show', ...PROPS.flatMap((p) => ['-p', p]), unit];
  let stdout: string;
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    const script = `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; ${argv.map(shQuote).join(' ')}`;
    stdout = await vmExec(host.exec, machine.name, script);
  } else {
    const runtime = userRuntimeDir(host.env);
    const r = await tryExec(host.exec, argv, runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } });
    if (r.code !== 0) throw new Error(`systemctl --user show ${unit} exited ${r.code}: ${tail(r) || 'no output'}`);
    stdout = r.stdout;
  }
  const shown = parseShow(stdout);
  const out: HostUnit = { unit };
  for (const p of PROPS) if (shown[p] !== undefined) out[p] = shown[p];
  if (Object.keys(out).length === 1)
    throw new Error(`systemctl --user show ${unit} printed no property: ${tail({ stdout, stderr: '' }, 300) || 'no output'}`);
  return out;
}

export interface HostContainer {
  name: string;
  /** Podman's id of this container; each start of the service makes a new container. */
  id: string;
  /** The image reference the container was created from. */
  image: string;
  running: boolean;
  pid: number;
  /** The whole command the container runs. */
  command: string[];
  mounts: { source: string; destination: string }[];
}

/** Selects named fields only and prints them as one JSON list; the container's environment is never read. */
const INSPECT = `[${['.ID', '.ImageName', '.State.Running', '.State.Pid', '.Path', '.Args', '.Mounts'].map((f) => `{{json ${f}}}`).join(',')}]`;

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** The container of the test owner's nibfin-host; a failed command or a field that is missing throws. */
export async function readHostContainer(host: UnitHost): Promise<HostContainer> {
  const name = hostContainer((await whoami(host.github)).id);
  const what = `podman container inspect ${name}`;
  const r = await tryExec(host.exec, ['podman', 'container', 'inspect', '--format', INSPECT, name]);
  if (r.code !== 0) throw new Error(`${what} exited ${r.code}: ${tail(r) || 'no output'}`);
  let v: unknown;
  try {
    v = JSON.parse(r.stdout);
  } catch {
    v = undefined;
  }
  const [id, image, running, pid, path, args, mounts] = Array.isArray(v) ? (v as unknown[]) : [];
  // Go prints an empty list as null.
  const words = args ?? [];
  const list = mounts ?? [];
  if (
    !isText(id) ||
    !isText(image) ||
    typeof running !== 'boolean' ||
    typeof pid !== 'number' ||
    !isText(path) ||
    !Array.isArray(words) ||
    !Array.isArray(list)
  )
    throw new Error(`${what} did not print the id, image, state, command and mounts: ${tail(r, 400) || 'no output'}`);
  return {
    name,
    id,
    image,
    running,
    pid,
    command: [path, ...words.map(String)],
    mounts: (list as { Source?: unknown; Destination?: unknown }[]).map((m) => ({
      source: String(m?.Source ?? ''),
      destination: String(m?.Destination ?? ''),
    })),
  };
}

/**
 * The cgroup of a process of nibfin-host's machine, from `/proc/<pid>/cgroup` (inside the VM on
 * Windows), with the text it was read from. The pid must be a positive integer, as it enters a command.
 */
export async function readCgroup(
  host: Pick<UnitHost, 'exec' | 'platform'>,
  pid: number,
): Promise<{ path?: string; text: string }> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`the process id ${String(pid)} is not a positive integer`);
  const argv = ['cat', `/proc/${pid}/cgroup`];
  let text: string;
  if (host.platform === 'windows') text = await vmExec(host.exec, (await readMachine(host.exec)).name, argv.join(' '));
  else {
    const r = await tryExec(host.exec, argv);
    if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}`);
    text = r.stdout;
  }
  return { path: cgroupOf(text), text: text.trim() };
}

/**
 * Why the container does not run with its process in a cgroup below the unit's, or undefined when it
 * does. The service starts Podman with split cgroups, so its container gets a cgroup of its own there.
 */
export async function containerProblem(
  host: Pick<UnitHost, 'exec' | 'platform'>,
  unit: HostUnit,
  container: HostContainer,
): Promise<string | undefined> {
  if (!container.running) return `the container ${container.name} (${container.id}) is not running`;
  const cg = await readCgroup(host, container.pid);
  if (cg.path && unit.ControlGroup && cg.path.startsWith(`${unit.ControlGroup}/`)) return undefined;
  return `process ${container.pid} of the container ${container.name} is in cgroup ${cg.path ?? `unknown (read: ${cg.text || 'nothing'})`}, expected one below ${unit.ControlGroup || '(no ControlGroup)'} of ${unit.unit}`;
}
