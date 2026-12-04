import { join } from 'node:path';
import { PEER_LOGIN, PEER_RUNNER_COUNT, PEER_USER, SANDBOX, requireEnv } from './config.ts';
import { mustRun } from './exec.ts';
import type { Exec, ExecResult, Stream } from './exec.ts';
import type { GitHub } from './github.ts';
import { writeClaudeToken } from './login.ts';
import type { HostServices } from './services.ts';
import { quiesceSandbox } from '../../scenarios/lib/fixture.ts';
import {
  commandOutput,
  downProblem,
  errorLine,
  hostText,
  listsRepo,
  readHostStatus,
  slotTotal,
  workerAt,
} from '../../scenarios/lib/host-status.ts';
import type { HostSlots, HostStatus } from '../../scenarios/lib/host-status.ts';
import type { Kit } from '../../scenarios/lib/kit.ts';
import { removeClaudeSlots, setRunnerProvider, slotsToClaude } from '../../scenarios/lib/runner-env.ts';
import { hostUnit } from '../../scenarios/lib/runners.ts';
import type { HostFiles, ProviderRestart, RunnerHost } from '../../scenarios/lib/runners.ts';

/**
 * Runs as the peer user's login environment: \`$1\` is the working directory, then the
 * command. It first sets \`HOME\` from the passwd entry of the user the session runs as,
 * not from what sudo or PAM passed in; when that home cannot be read or is empty, it exits
 * 125 and the command does not run. The default working directory and the XDG config,
 * data, cache and state folders derive from that home, and \`GH_CONFIG_DIR\` is unset, so gh
 * and Podman never read another user's folders. The user manager's runtime directory and
 * bus make \`systemctl --user\` and rootless Podman work through sudo. Nothing in it is
 * built from data.
 */
const PRELUDE = [
  'user=$(id -un) || exit 125',
  'entry=$(getent passwd "$user") || { echo "cannot read the passwd entry of $user" >&2; exit 125; }',
  'home=${entry#*:*:*:*:*:}',
  'home=${home%%:*}',
  '[ -n "$home" ] || { echo "the passwd entry of $user has no home" >&2; exit 125; }',
  'export HOME="$home"',
  'cd -- "${1:-$HOME}" || exit 125',
  'shift',
  'uid=$(id -u)',
  'export XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus"',
  'export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_CACHE_HOME="$HOME/.cache" XDG_STATE_HOME="$HOME/.local/state"',
  'unset GH_CONFIG_DIR',
];
/** With a token: its first stdin line becomes GH_TOKEN, so it never appears in an argument. */
const WITH_TOKEN = [...PRELUDE, 'IFS= read -r GH_TOKEN || exit 125', 'export GH_TOKEN', 'exec "$@"'].join('\n');
const WITHOUT_TOKEN = [...PRELUDE, 'exec "$@"'].join('\n');

export interface PeerExecOptions {
  /** Working directory as the peer user; its home when omitted. */
  cwd?: string;
  /** Passed as the peer's GH_TOKEN through the first stdin line. */
  token?: string;
  input?: string;
}

/**
 * The argv and stdin for one command as the peer user. It does not trust sudo's \`-H\` or
 * \`env_reset\` for \`HOME\`: the prelude takes \`HOME\` from the peer's passwd entry, derives
 * the XDG folders from it and unsets \`GH_CONFIG_DIR\`, so the runner user's folders never
 * reach the peer session even when sudo or PAM pass them. The harness-side child also gets
 * only \`childEnv\`.
 */
export function peerArgv(argv: string[], options: PeerExecOptions = {}): { argv: string[]; input: string } {
  const script = options.token === undefined ? WITHOUT_TOKEN : WITH_TOKEN;
  const cwd = options.cwd ?? '';
  const input = options.token === undefined ? (options.input ?? '') : `${options.token}\n${options.input ?? ''}`;
  return { argv: ['sudo', '-u', PEER_USER, '-H', '--', '/bin/sh', '-c', script, 'sh', cwd, ...argv], input };
}

export function peerExec(exec: Exec, argv: string[], options: PeerExecOptions = {}): Promise<ExecResult> {
  const p = peerArgv(argv, options);
  return exec(p.argv, { input: p.input });
}

/** The first range of 65536 ids at or above 100000 that no line of /etc/subuid or /etc/subgid uses. */
export function freeRange(content: string): { start: number; end: number } {
  let start = 100000;
  for (const line of content.split('\n')) {
    const [, s, n] = line.trim().split(':');
    const end = Number(s) + Number(n);
    if (Number.isFinite(end) && end > start) start = end;
  }
  return { start, end: start + 65535 };
}

export interface PeerStat {
  /** Octal permission bits, for example "600". */
  mode: string;
  owner: string;
  type: string;
}

/** The collaborator as scenarios reach it (Issue #300). */
export interface PeerHandle {
  login: string;
  id: number;
  /**
   * Id of an SSH key on the collaborator account. Never set: the collaborator uses no SSH key. Only
   * the scenarios of the earlier registration still read it, and their rewrite (#1132) removes it.
   */
  keyId?: number;
  home: string;
  /** The collaborator's clone of the execution sandbox. */
  dir: string;
  /** `~/.local/share` of the peer user, which the prelude sets as its `XDG_DATA_HOME`. */
  dataHome: string;
  /** `gh nibfin …` in the clone, logged in as the collaborator. */
  ghNibfin(args: string[]): Promise<ExecResult>;
  /** Any command as the peer user, without a GitHub token. */
  run(argv: string[]): Promise<ExecResult>;
  stat(path: string): Promise<PeerStat | undefined>;
  /** Entry names of a directory, or [] when it does not exist. */
  list(dir: string): Promise<string[]>;
  /** A public key file's content; only `.pub` files are read. */
  readPublic(path: string): Promise<string>;
  /** Names of the peer's `nibfin-runner-*` systemd user units, loaded or as files. */
  units(): Promise<string[]>;
  /** GitHub REST as the collaborator account. */
  github: GitHub;
  /**
   * The collaborator's nibfin-host for the shared Runner helpers, with the caller's clock, signal
   * and log. Pass `PEER_RUNNER_COUNT` as their count.
   */
  runnerHost(run: HostRun): RunnerHost;
}

/** What a RunnerHost takes from the step or scenario that uses it; a Kit has all of it. */
export type HostRun = Pick<Kit, 'log' | 'now' | 'sleep' | 'signal'>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The HOME and config folder a peer session gets, read without a token through the same
 * prelude, as context for a failed peer command. A failed read is described, not thrown,
 * so the original failure stays the error.
 */
async function peerSession(exec: Exec): Promise<string> {
  try {
    const r = await peerExec(exec, ['printenv', 'HOME', 'XDG_CONFIG_HOME']);
    const [home, config] = r.stdout.split('\n');
    if (r.code !== 0 || !home || !config)
      return `the peer session HOME could not be read: printenv exited ${r.code}: ${commandOutput(r)}`;
    return `peer session HOME=${home}, XDG_CONFIG_HOME=${config}`;
  } catch (error) {
    return `the peer session HOME could not be read: ${message(error)}`;
  }
}

/** A failure that already names the OS user, its session's HOME and what failed, so nothing wraps it again. */
class PeerError extends Error {}

const exitText = (argv: string[], r: ExecResult, hideStdout = false) =>
  `${argv.join(' ')} exited ${r.code}: ${commandOutput(hideStdout ? { ...r, stdout: '' } : r)}`;

/**
 * Runs a command as the peer user; a failure names the user, the full command, the end of its
 * output and the session's HOME (Proposal R1.14). `hideStdout` keeps a stdout that can hold a
 * credential out of the message. A token is never an argument, so the command holds none.
 */
async function peerMust(
  exec: Exec,
  argv: string[],
  { hideStdout, ...options }: PeerExecOptions & { hideStdout?: boolean } = {},
): Promise<ExecResult> {
  const r = await peerExec(exec, argv, options);
  if (r.code !== 0)
    throw new PeerError(`as ${PEER_USER}: ${exitText(argv, r, hideStdout)}; ${await peerSession(exec)}`);
  return r;
}

/** Runs shared helpers that work as the peer user; their failure keeps its message and cause, and gains the user, the step and the session's HOME. */
async function inSession<T>(exec: Exec, what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PeerError) throw error;
    throw new PeerError(`as ${PEER_USER}: ${what}: ${message(error)}; ${await peerSession(exec)}`, { cause: error });
  }
}

/** Exit code of `READ_FILE` for a file that does not exist. */
const ABSENT = 44;
/** Prints the file `$1`. Only stat's "No such file" means it is absent; any other failure is an error. */
const READ_FILE = `if e=$(LC_ALL=C stat -- "$1" 2>&1 >/dev/null); then exec cat -- "$1"; fi; case $e in *"No such file or directory"*) exit ${ABSENT};; esac; printf "%s\\n" "$e" >&2; exit 1`;
/**
 * Replaces the file `$1` with stdin through a temporary file beside it and a rename. The byte count
 * `$2` must match first: when the harness dies while it sends the text, stdin just ends early.
 */
const REPLACE_FILE =
  'umask 077; t="$1.e2e"; { rm -f -- "$t" && cat > "$t" && { [ "$(wc -c < "$t")" -eq "$2" ] || { echo "the text arrived incomplete" >&2; false; }; } && mv -f -- "$t" "$1"; } || { rm -f -- "$t"; exit 1; }';

/** The peer user's files, reached by fixed scripts that run as that user; paths are arguments and content is stdin. */
export function peerFiles(exec: Exec): HostFiles {
  return {
    async read(path) {
      const argv = ['/bin/sh', '-c', READ_FILE, 'sh', path];
      const r = await peerExec(exec, argv);
      if (r.code === ABSENT) return undefined;
      if (r.code !== 0) throw new Error(exitText(argv, r, true));
      return r.stdout;
    },
    async replace(path, text) {
      const argv = ['/bin/sh', '-c', REPLACE_FILE, 'sh', path, String(Buffer.byteLength(text))];
      const r = await peerExec(exec, argv, { input: text });
      if (r.code !== 0) throw new Error(exitText(argv, r));
    },
  };
}

/**
 * Long-running commands as the peer user. The harness cannot signal a child of sudo, which runs as
 * root, so the session first prints its process id, which the command keeps, and `stop` ends that
 * process as the peer user. Stopping before the id has arrived takes effect once it does.
 */
export function peerStream(exec: Exec, stream: Stream, log: (message: string) => void): Stream {
  return (argv, onLine) => {
    let pid: string | undefined;
    let stopping = false;
    let sent = false;
    let ended = false;
    const end = () => {
      if (pid === undefined || sent || ended) return;
      sent = true;
      // The shell's own kill, so no package has to provide one.
      const kill = ['/bin/sh', '-c', 'kill "$1"', 'sh', pid];
      peerExec(exec, kill).then(
        (r) => {
          if (r.code !== 0 && !ended) log(`as ${PEER_USER}: ${exitText(kill, r)}`);
        },
        (error: unknown) => log(`as ${PEER_USER}: ${kill.join(' ')}: ${message(error)}`),
      );
    };
    const child = stream(peerArgv(['/bin/sh', '-c', 'echo "$$"; exec "$@"', 'sh', ...argv]).argv, (line) => {
      if (pid === undefined && /^[0-9]+$/.test(line.trim())) {
        pid = line.trim();
        if (stopping) end();
      } else if (!stopping) onLine(line);
    });
    void child.closed.then(() => (ended = true));
    return {
      stop() {
        stopping = true;
        end();
      },
      closed: child.closed,
    };
  };
}

const cloneDir = (home: string) => join(home, 'sandbox');
const dataHomeOf = (home: string) => join(home, '.local', 'share');

/**
 * The collaborator's nibfin-host as the shared Runner helpers reach it: every command runs as the
 * peer user, and `gh nibfin` also with the collaborator's token, in its clone. It has no step facts,
 * so a helper called without a count fails instead of taking the Owner's.
 */
export function peerRunnerHost(host: HostServices, home: string, run: HostRun): RunnerHost {
  const { exec } = host;
  return {
    exec: (argv) => peerExec(exec, argv),
    ghNibfin: (args) => peerExec(exec, ['gh', 'nibfin', ...args], { cwd: cloneDir(home), token: host.peerToken() }),
    files: peerFiles(exec),
    env: { HOME: home, XDG_DATA_HOME: dataHomeOf(home) },
    github: host.peerGithub,
    sandbox: { execution: SANDBOX.execution },
    platform: 'linux',
    facts: () => undefined,
    log: run.log,
    now: run.now,
    sleep: run.sleep,
    signal: run.signal,
  };
}

export function createPeerHandle(
  host: HostServices,
  who: { login: string; id: number; home: string },
): PeerHandle {
  const { exec } = host;
  const dir = cloneDir(who.home);
  const run = (argv: string[]) => peerExec(exec, argv);
  return {
    ...who,
    dir,
    dataHome: dataHomeOf(who.home),
    ghNibfin: (args) => peerExec(exec, ['gh', 'nibfin', ...args], { cwd: dir, token: host.peerToken() }),
    run,
    async stat(path) {
      const r = await run(['stat', '-c', '%a %U %F', '--', path]);
      if (r.code !== 0) return undefined;
      const [mode = '', owner = '', ...type] = r.stdout.trim().split(' ');
      return { mode, owner, type: type.join(' ') };
    },
    async list(d) {
      const r = await run(['ls', '-1A', '--', d]);
      if (r.code !== 0) return [];
      return r.stdout.split('\n').filter(Boolean);
    },
    async readPublic(path) {
      if (!path.endsWith('.pub')) throw new Error(`refusing to read ${path}: only public key files are read`);
      return (await peerMust(exec, ['cat', '--', path])).stdout;
    },
    async units() {
      const names = new Set<string>();
      for (const kind of ['list-units', 'list-unit-files']) {
        const r = await run([
          'systemctl',
          '--user',
          kind,
          '--all',
          '--plain',
          '--no-legend',
          '--no-pager',
          'nibfin-runner-*',
        ]);
        for (const line of r.stdout.split('\n')) {
          const name = line.trim().split(/\s+/)[0];
          if (name?.startsWith('nibfin-runner-')) names.add(name);
        }
      }
      return [...names].sort();
    },
    github: host.peerGithub,
    runnerHost: (r) => peerRunnerHost(host, who.home, r),
  };
}

/** One `gh nibfin` command the step ran as the collaborator. */
export interface PeerCommand {
  args: string[];
  code: number;
  stdout: string;
  stderr: string;
}

/** Facts the step records as it goes, so teardown knows what to undo and scenarios can judge what it did. */
export interface PeerFacts {
  login?: string;
  id?: number;
  home?: string;
  userReady?: boolean;
  installed?: boolean;
  cloned?: boolean;
  /** Set right before `runner add` runs, so a failed one is cleaned up too. */
  runnerAdd?: boolean;
  runnerCount?: number;
  /** `runner add` and each `init`, in order; a non-admin's `init` prints the App's install link (Proposal R5.87). */
  commands?: PeerCommand[];
  provider?: string;
  providerRestart?: ProviderRestart;
  nibfinHost?: { name?: string; worker?: string; image?: string; service?: string; slots: HostSlots[] };
  /** The sandboxes the collaborator's own Worker lists. */
  registered?: string[];
}

/**
 * The part of the Owner's nibfin-host the collaborator's commands must not change (Proposal R5.75).
 * Busy counts and jobs change by themselves and are left out.
 */
async function readOwner(kit: Kit): Promise<{ state: Record<string, string>; status: HostStatus }> {
  let status: HostStatus;
  try {
    status = await readHostStatus(kit.ghNibfin);
    if (status.nibfinHost?.installed === null) throw new Error(hostText(status));
  } catch (error) {
    throw new Error(`reading the Owner's nibfin-host: ${message(error)}`, { cause: error });
  }
  const h = status.nibfinHost;
  const state = {
    name: h?.name ?? 'none',
    Worker: h?.worker ?? 'none',
    service: h?.service ?? 'none',
    link: h?.link?.state ?? 'none',
    slots:
      (h?.slots ?? [])
        .filter((s) => s.total > 0)
        .map((s) => `${s.provider} ${s.total}`)
        .sort()
        .join(', ') || 'none',
  };
  return { state, status };
}

/** Reads the Owner's nibfin-host again and throws naming each part that differs from `before`; a link that has connected since is no change. */
async function requireOwnerUnchanged(kit: Kit, before: Record<string, string>, during: string): Promise<void> {
  const { state: now, status } = await readOwner(kit);
  const changes = Object.keys(before)
    .filter((k) => before[k] !== now[k] && !(k === 'link' && now[k] === 'connected'))
    .map((k) => `${k} was ${before[k]} and is ${now[k]}`);
  if (changes.length)
    throw new Error(
      `the Owner's nibfin-host changed during ${during}, but each account's host must leave the other's alone (Proposal R5.75): ${changes.join('; ')}; last read: ${hostText(status)}`,
    );
}

/** Who the collaborator is and what it may do on both sandboxes; only reads, and a failure says what to do. */
async function preflight(host: HostServices): Promise<{ login: string; id: number }> {
  try {
    host.peerToken();
  } catch (error) {
    throw new Error(
      `${message(error)}; next step: store a classic token of ${PEER_LOGIN} with the scopes repo and gist as the Secret E2E_COLLABORATOR_TOKEN and pass it to the gate's run job`,
      { cause: error },
    );
  }
  const { data: me } = await host.peerGithub.rest<{ login: string; id: number }>('GET', '/user');
  if (me.login !== PEER_LOGIN)
    throw new Error(`E2E_COLLABORATOR_TOKEN belongs to ${me.login}, expected ${PEER_LOGIN}; next step: store a token of ${PEER_LOGIN}`);
  hostUnit(me.id); // Refuses an id that cannot form a path or a unit name.
  const problems: string[] = [];
  for (const repo of [SANDBOX.execution, SANDBOX.peer]) {
    const r = await host.github.rest<{ permission?: string }>(
      'GET',
      `/repos/${repo}/collaborators/${encodeURIComponent(me.login)}/permission`,
      undefined,
      [404],
    );
    const permission = r.status === 404 ? 'none' : String(r.data.permission);
    if (permission !== 'write')
      problems.push(
        permission === 'admin'
          ? `${me.login} is admin on ${repo}, but the collaborator must have write access, not admin; next step: change its role to Write in the settings of ${repo}`
          : `${me.login} has ${permission} permission on ${repo}, expected write; next step: invite it to ${repo} with the role Write and accept the invitation`,
      );
  }
  if (problems.length) throw new Error(problems.join('; '));
  return { login: me.login, id: me.id };
}

/** Checks what `runner add`, the provider switch and `init` left as the collaborator; returns the sandboxes its Worker lists. */
function readBack(status: HostStatus, id: number): string[] {
  const down = downProblem(status);
  if (down !== undefined) throw new Error(`nibfin-host does not serve its slots: ${down}; ${hostText(status)}`);
  const url = status.nibfinHost?.worker;
  if (!new RegExp(`^https://nibfin-${id}\\.[a-z0-9-]+\\.workers\\.dev/?$`).test(url ?? ''))
    throw new Error(
      `nibfin-host is registered with the Worker ${url ?? 'none'}, expected the collaborator's own https://nibfin-${id}.<subdomain>.workers.dev (Proposal R5.57)`,
    );
  const worker = workerAt(status, url);
  if (!worker) throw new Error(`gh nibfin status --json does not list the Worker of nibfin-host (${url})`);
  if (worker.reposError)
    throw new Error(`the repositories registered with ${worker.url} could not be read: ${errorLine(worker.reposError)}`);
  const wanted = [SANDBOX.execution, SANDBOX.peer];
  const missing = wanted.filter((repo) => !listsRepo(worker, repo));
  if (missing.length)
    throw new Error(
      `${missing.join(' and ')} not registered with ${worker.url} after init; it lists ${worker.repos.join(', ') || 'no repository'}`,
    );
  return wanted;
}

/**
 * Prepares the collaborator on the Owner's Linux host the way a real one works (Proposal R5.57,
 * R5.58, R5.75): a separate OS user with gh-nibfin, a clone of the execution sandbox and a Claude
 * login volume, signed in to GitHub as the collaborator; its own nibfin-host, registered with its
 * own Worker and put on the scripted provider; and both sandboxes registered with that Worker by
 * its own `init`. It checks that the Owner's nibfin-host stayed as it was. Fills `facts` as it goes
 * and sets `host.peer`.
 */
export async function preparePeer(host: HostServices, kit: Kit, facts: PeerFacts): Promise<string> {
  if (kit.platform !== 'linux') throw new Error('collaborator scenarios are Linux-only');
  const { exec } = host;
  const claudeToken = requireEnv(host.env, 'E2E_CLAUDE_TOKEN');
  const me = await preflight(host);
  const token = host.peerToken();
  facts.login = me.login;
  facts.id = me.id;

  // The OS user, its subordinate ids for rootless Podman, and its user manager.
  if ((await exec(['id', '-u', PEER_USER])).code !== 0)
    await mustRun(exec, ['sudo', 'useradd', '-m', '-s', '/bin/bash', PEER_USER]);
  for (const [file, flag] of [
    ['/etc/subuid', '--add-subuids'],
    ['/etc/subgid', '--add-subgids'],
  ] as const) {
    const content = (await exec(['cat', file])).stdout;
    if (content.split('\n').some((l) => l.startsWith(`${PEER_USER}:`))) continue;
    const { start, end } = freeRange(content);
    await mustRun(exec, ['sudo', 'usermod', flag, `${start}-${end}`, PEER_USER]);
  }
  const uid = (await mustRun(exec, ['id', '-u', PEER_USER])).stdout.trim();
  const home = (await mustRun(exec, ['getent', 'passwd', PEER_USER])).stdout.trim().split(':')[5];
  if (!/^\d+$/.test(uid) || !home) throw new Error(`cannot read the uid and home of ${PEER_USER}`);
  facts.home = home;
  await mustRun(exec, ['sudo', 'loginctl', 'enable-linger', PEER_USER]);
  await mustRun(exec, ['sudo', 'systemctl', 'start', `user@${uid}.service`]);
  facts.userReady = true;

  // gh-nibfin, built by the gh-nibfin step, installed as the peer's own extension.
  const ghDir = join(home, 'gh-nibfin');
  await mustRun(exec, ['sudo', 'install', '-d', '-o', PEER_USER, '-g', PEER_USER, '-m', '0755', ghDir]);
  await mustRun(exec, [
    'sudo',
    'install',
    '-o',
    PEER_USER,
    '-g',
    PEER_USER,
    '-m',
    '0755',
    join(host.workDir(), 'gh-nibfin', 'gh-nibfin'),
    join(ghDir, 'gh-nibfin'),
  ]);
  await peerExec(exec, ['gh', 'extension', 'remove', 'nibfin'], { token });
  await peerMust(exec, ['gh', 'extension', 'install', '.'], { cwd: ghDir, token });
  await peerMust(exec, ['gh', 'nibfin', '--help'], { token });
  facts.installed = true;

  // The collaborator's clone; the execution sandbox is public here, so no credential.
  const dir = cloneDir(home);
  await peerMust(exec, ['rm', '-rf', '--', dir]);
  await peerMust(exec, ['git', 'clone', '--quiet', `https://github.com/${SANDBOX.execution}.git`, dir]);
  facts.cloned = true;

  // The Claude login volume of the peer's rootless Podman, which `runner add claude` needs; it gets
  // the Owner's Claude token, and the slots never run on it (they are put on `scripted` below).
  const podman: Exec = (argv, options) => peerMust(exec, argv, { input: options?.input, hideStdout: true });
  await inSession(exec, 'writing the Claude login volume', () =>
    writeClaudeToken({ ...host, exec: podman }, claudeToken, { manageMachine: false }),
  );

  // The session's own gh must be signed in as the same account. The token stays in each command's
  // stdin; `gh auth login` would leave it in the peer's home.
  await inSession(exec, 'checking the GitHub login', async () => {
    const r = await peerMust(exec, ['gh', 'api', 'user'], { token });
    let user: { login?: unknown; id?: unknown } | null;
    try {
      user = JSON.parse(r.stdout) as typeof user;
    } catch {
      throw new Error('gh api user did not print JSON');
    }
    if (user?.login !== me.login || user.id !== me.id)
      throw new Error(`gh api user is ${String(user?.login)} (id ${String(user?.id)}), expected ${me.login} (id ${me.id})`);
  });

  const { state: owner } = await readOwner(kit);
  const peerHost = peerRunnerHost(host, home, kit);
  const commands: PeerCommand[] = (facts.commands = []);
  const nibfin = async (args: string[]) => {
    const r = await peerHost.ghNibfin(args);
    commands.push({ args, ...r });
    if (r.code !== 0)
      throw new PeerError(`as ${PEER_USER}: ${exitText(['gh', 'nibfin', ...args], r)}; ${await peerSession(exec)}`);
  };
  facts.runnerCount = PEER_RUNNER_COUNT;
  facts.runnerAdd = true;
  await nibfin(['runner', 'add', 'claude', '--count', String(PEER_RUNNER_COUNT), '--yes']);
  // Sandbox Runners run on the test-only scripted provider, which only nibfin-host's settings select (Proposal R8.26, R8.27).
  facts.providerRestart = await inSession(exec, 'putting the Runner slots on scripted', () =>
    setRunnerProvider(peerHost, 'scripted', PEER_RUNNER_COUNT),
  );
  facts.provider = 'scripted';
  await nibfin(['init', '--yes']);
  await nibfin(['init', '-R', SANDBOX.peer, '--yes']);

  facts.registered = await inSession(exec, "reading back the collaborator's nibfin-host and Worker", async () => {
    const status = await readHostStatus(peerHost.ghNibfin);
    const h = status.nibfinHost;
    facts.nibfinHost = { name: h?.name, worker: h?.worker, image: h?.image, service: h?.service, slots: h?.slots ?? [] };
    return readBack(status, me.id);
  });
  await requireOwnerUnchanged(kit, owner, "the collaborator's preparation");

  host.peer = createPeerHandle(host, { login: me.login, id: me.id, home });
  return `${PEER_USER} (uid ${uid}) is signed in as ${me.login} (write); its nibfin-host ${facts.nibfinHost?.name ?? ''} has ${PEER_RUNNER_COUNT} Runner on scripted; ${facts.registered.join(' and ')} registered with ${facts.nibfinHost?.worker ?? ''}; the Owner's nibfin-host is unchanged`;
}

/** How long the teardown waits for one sandbox's Job containers of the collaborator: `runner remove` waits without a limit. */
const TEARDOWN_QUIESCE_MS = 2 * 60_000;

/**
 * Ends the collaborator's nibfin-host and its key with the collaborator's own `runner remove`, and
 * checks that the Owner's is as it was right before: an earlier scenario may have removed the
 * Owner's slots already. Every problem is returned, and the removal runs whatever failed before
 * it. The sandboxes stay registered with the collaborator's Worker, as they do with the Owner's.
 */
export async function teardownPeer(host: HostServices, kit: Kit, facts: PeerFacts | undefined): Promise<string[]> {
  if (facts?.runnerAdd !== true || facts.home === undefined) return [];
  const { exec } = host;
  const problems: string[] = [];
  const attempt = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (error) {
      problems.push(message(error));
      return undefined;
    }
  };
  const step = (what: string, fn: () => Promise<void>) => attempt(() => inSession(exec, what, fn));
  const peerHost = peerRunnerHost(host, facts.home, kit);
  // The sandboxes' Issues are closed with the Owner's access; the Job containers are the peer user's.
  const peerKit: Kit = {
    ...kit,
    exec: peerHost.exec,
    ghNibfin: peerHost.ghNibfin,
    stream: peerStream(exec, kit.stream, kit.log),
  };

  const owner = await attempt(() => readOwner(kit));
  await step("putting the slots back on claude in nibfin-host's settings", () => slotsToClaude(peerHost));
  for (const repo of [SANDBOX.execution, SANDBOX.peer])
    await step(`ending the work left on ${repo}`, () => quiesceSandbox(peerKit, repo, TEARDOWN_QUIESCE_MS));
  await step('removing the Runners', () => removeClaudeSlots(peerHost));
  await step('reading back the removal', async () => {
    const status = await readHostStatus(peerHost.ghNibfin);
    const h = status.nibfinHost;
    if (h?.installed === null || slotTotal(status) > 0 || h?.service === 'active')
      throw new Error(`nibfin-host must have no slot and not run after runner remove; ${hostText(status)}`);
  });
  if (owner) await attempt(() => requireOwnerUnchanged(kit, owner.state, "the collaborator's cleanup"));
  return problems;
}
