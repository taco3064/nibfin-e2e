import { join } from 'node:path';
import { PEER_PROFILE, PEER_RUNNER_COUNT, PEER_USER, SANDBOX, STAGING_WORKER_URL, requireEnv } from './config.ts';
import { outsideRepository } from '../provisioning.ts';
import { mustRun } from './exec.ts';
import type { Exec, ExecResult, Stream } from './exec.ts';
import type { GitHub } from './github.ts';
import { writeClaudeToken } from './login.ts';
import type { CollaboratorAccount, HostServices } from './services.ts';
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
import {
  removeClaudeSlots,
  requireProvider,
  setRunnerProvider,
  slotsToClaude,
  writeStationProvider,
} from '../../scenarios/lib/runner-env.ts';
import { hostUnit, waitForIdleRunners } from '../../scenarios/lib/runners.ts';
import { sameUrl } from '../../scenarios/lib/host-status.ts';
import type { HostFiles, ProviderRestart, RunnerHost } from '../../scenarios/lib/runners.ts';

/**
 * Runs as the peer user's login environment: \`$1\` is the working directory, then the
 * command. It first sets \`HOME\` from the passwd entry of the user the session runs as,
 * not from what sudo or PAM passed in; when that home cannot be read or is empty, it exits
 * 125 and the command does not run. The default working directory and the XDG config,
 * data, cache and state folders derive from that home, and \`GH_CONFIG_DIR\` is unset, so gh
 * and Podman never read another user's folders. The user manager's runtime directory and
 * bus make \`systemctl --user\` and rootless Podman work through sudo. Every session is the
 * collaborator's, so it also sets \`NIBFIN_PROFILE\` to the collaborator's test profile, which
 * makes each of its \`gh nibfin\` commands use that profile's set (Proposal R8.30, R8.32).
 * Nothing in it is built from data.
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
  `export NIBFIN_PROFILE=${PEER_PROFILE}`,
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
  /** Each complete stderr line of the command, as it arrives (see `ExecOptions.onStderrLine`). */
  onStderrLine?: (line: string) => void;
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
  return exec(p.argv, { input: p.input, onStderrLine: options.onStderrLine });
}

/**
 * Forwards only the two lines gh-nibfin's device-flow prompt prints on stderr (Proposal R5.104),
 * so the person running the collaborator scenarios sees the code to authorize; every other
 * line of stderr stays in the command's result. No token is ever on these lines.
 */
export function deviceFlowLines(log: (message: string) => void, login: string): (line: string) => void {
  return (line) => {
    if (/^open https:\/\/github\.com\/login\/device/.test(line) || /^enter code /.test(line))
      log(`as ${PEER_USER} (${login}): authorize the staging Nibfin App: ${line.trim()}`);
  };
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

/** The collaborator as scenarios reach it: its account, its OS user and its own nibfin-host. */
export interface PeerHandle {
  login: string;
  id: number;
  home: string;
  /** The collaborator's clone of the private sandbox. */
  dir: string;
  /** `gh nibfin …` in the clone, logged in as the collaborator. */
  ghNibfin(args: string[]): Promise<ExecResult>;
  /** GitHub REST as the collaborator account. */
  github: GitHub;
  /**
   * The collaborator's nibfin-host for the shared Runner helpers, with the caller's clock, signal
   * and log. Pass `PEER_RUNNER_COUNT` as their count.
   */
  runnerHost(run: HostRun): RunnerHost;
  /** The caller's kit on the collaborator's side, see `peerKit`. */
  kit(kit: Kit): Kit;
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

/** The account the starter gave the host, its token trimmed; throws, saying what to give, without one. */
function accountOf(host: HostServices): CollaboratorAccount {
  const account = host.collaborator;
  const token = account?.token.trim();
  if (!account || !token)
    throw new Error(
      `the collaborator's ${account ? 'token is blank' : 'account is missing'}; next step: whoever starts the collaborator scenarios must give the collaborator's account: its login, token and GitHub client`,
    );
  return { ...account, token };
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
  const account = accountOf(host);
  return {
    exec: (argv) => peerExec(exec, argv),
    ghNibfin: (args) =>
      peerExec(exec, ['gh', 'nibfin', ...args], {
        cwd: cloneDir(home),
        token: account.token,
        onStderrLine: deviceFlowLines(run.log, account.login),
      }),
    files: peerFiles(exec),
    env: { HOME: home, XDG_DATA_HOME: dataHomeOf(home) },
    github: account.github,
    sandbox: { execution: SANDBOX.execution, peer: SANDBOX.peer },
    platform: 'linux',
    profile: PEER_PROFILE,
    facts: () => undefined,
    log: run.log,
    now: run.now,
    sleep: run.sleep,
    signal: run.signal,
  };
}

/**
 * The caller's kit with its commands, `gh nibfin` and event streams run as the peer user, so the
 * container helpers see the collaborator's Job containers. GitHub stays the caller's: the Owner's
 * access closes the private sandbox's Issues.
 */
export function peerKit(host: HostServices, home: string, kit: Kit): Kit {
  const { exec, ghNibfin } = peerRunnerHost(host, home, kit);
  return { ...kit, exec, ghNibfin, stream: peerStream(host.exec, kit.stream, kit.log) };
}

/** One `gh nibfin` command as the collaborator in `cwd`, with the device-flow prompt forwarded to the log. */
function peerGhNibfin(host: HostServices, args: string[], cwd: string, token: string, login: string): Promise<ExecResult> {
  return peerExec(host.exec, ['gh', 'nibfin', ...args], { cwd, token, onStderrLine: deviceFlowLines(host.log, login) });
}

export function createPeerHandle(host: HostServices, who: { id: number; home: string }): PeerHandle {
  const { exec } = host;
  const account = accountOf(host);
  const dir = cloneDir(who.home);
  return {
    ...who,
    login: account.login,
    dir,
    ghNibfin: (args) =>
      peerExec(exec, ['gh', 'nibfin', ...args], {
        cwd: dir,
        token: account.token,
        onStderrLine: deviceFlowLines(host.log, account.login),
      }),
    github: account.github,
    runnerHost: (r) => peerRunnerHost(host, who.home, r),
    kit: (kit) => peerKit(host, who.home, kit),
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
  /** Set right before `station add` runs, so a failed one is cleaned up too. */
  stationAdd?: boolean;
  runnerCount?: number;
  /** `station add` and each `init`, in order; with the App installed on the Repository a non-admin's `init` prints no install link (Proposal R5.87). */
  commands?: PeerCommand[];
  provider?: string;
  providerRestart?: ProviderRestart;
  nibfinHost?: { name?: string; worker?: string; image?: string; service?: string; slots: HostSlots[] };
  /** The private sandbox, once the staging Worker lists it for the collaborator's nibfin-host. */
  registered?: string[];
}

/**
 * The part of the Owner's nibfin-host the collaborator's commands must not change (Proposal R5.75).
 * Busy counts and jobs change by themselves and are left out.
 */
export async function readOwner(kit: Kit): Promise<{ state: Record<string, string>; status: HostStatus }> {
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

/**
 * Reads the Owner's nibfin-host again and throws naming each part that differs from `before`; a link
 * that has connected since is no change. Returns the status it read.
 */
export async function requireOwnerUnchanged(
  kit: Kit,
  before: Record<string, string>,
  during: string,
): Promise<HostStatus> {
  const { state: now, status } = await readOwner(kit);
  const changes = Object.keys(before)
    .filter((k) => before[k] !== now[k] && !(k === 'link' && now[k] === 'connected'))
    .map((k) => `${k} was ${before[k]} and is ${now[k]}`);
  if (changes.length)
    throw new Error(
      `the Owner's nibfin-host changed during ${during}, but each account's host must leave the other's alone (Proposal R5.75): ${changes.join('; ')}; last read: ${hostText(status)}`,
    );
  return status;
}

/** Who the collaborator is and what it may do on the private sandbox; only reads, and a failure says what to do. */
async function preflight(host: HostServices): Promise<{ login: string; id: number }> {
  const account = accountOf(host);
  const { data: me } = await account.github.rest<{ login: string; id: number }>('GET', '/user');
  if (me.login !== account.login)
    throw new Error(
      `the collaborator's token belongs to ${me.login}, expected ${account.login}; next step: give a token of ${account.login}`,
    );
  hostUnit(me.id, PEER_PROFILE); // Refuses an id that cannot form a path or a unit name.
  const repo = SANDBOX.peer;
  const r = await host.github.rest<{ permission?: string }>(
    'GET',
    `/repos/${repo}/collaborators/${encodeURIComponent(me.login)}/permission`,
    undefined,
    [404],
  );
  const permission = r.status === 404 ? 'none' : String(r.data.permission);
  if (permission !== 'write')
    throw new Error(
      permission === 'admin'
        ? `${me.login} is admin on ${repo}, but the collaborator must have write access, not admin; next step: change its role to Write in the settings of ${repo}`
        : `${me.login} has ${permission} permission on ${repo}, expected write; next step: invite it to ${repo} with the role Write and accept the invitation`,
    );
  return { login: me.login, id: me.id };
}

/** Checks what `station add`, the provider switch and `init` left as the collaborator; returns the private sandbox, which its Worker must list. */
function readBack(status: HostStatus): string[] {
  const down = downProblem(status);
  if (down !== undefined) throw new Error(`nibfin-host does not serve its slots: ${down}; ${hostText(status)}`);
  const url = status.nibfinHost?.worker;
  if (!sameUrl(STAGING_WORKER_URL, url))
    throw new Error(
      `nibfin-host is registered with the Worker ${url ?? 'none'}, expected the staging Worker ${STAGING_WORKER_URL} (Proposal R5.57, R8.30)`,
    );
  const worker = workerAt(status, url);
  if (!worker) throw new Error(`gh nibfin status --json does not list the Worker of nibfin-host (${url})`);
  if (worker.reposError)
    throw new Error(`the repositories registered with ${worker.url} could not be read: ${errorLine(worker.reposError)}`);
  if (!listsRepo(worker, SANDBOX.peer))
    throw new Error(
      `${SANDBOX.peer} not registered with ${worker.url} after init; it lists ${worker.repos.join(', ') || 'no repository'}`,
    );
  return [SANDBOX.peer];
}

/**
 * Prepares the collaborator on the Owner's Linux host the way a real one works (Proposal R5.57,
 * R5.58, R5.75): a separate OS user with gh-nibfin, a clone of the private sandbox and a Claude
 * login volume, signed in to GitHub as the collaborator; its own nibfin-host, added by `station add` and registered
 * with the staging Worker and put on the scripted provider; and the private sandbox, the only one the
 * collaborator flow is verified on (Proposal R8.32), registered with that Worker by its own
 * `init` (Proposal R5.87). It checks that the Owner's nibfin-host stayed as it was. Fills `facts` as it goes
 * and sets `host.peer`.
 */
export async function preparePeer(host: HostServices, kit: Kit, facts: PeerFacts): Promise<string> {
  if (kit.platform !== 'linux') throw new Error('collaborator scenarios are Linux-only');
  const { exec } = host;
  const claudeToken = requireEnv(host.env, 'E2E_CLAUDE_TOKEN');
  const me = await preflight(host);
  const { token } = accountOf(host);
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

  // The collaborator's clone of the private sandbox, which needs the collaborator's token: for this
  // one command git asks only gh, which answers from GH_TOKEN. Nothing is written to a git
  // configuration, and the remote URL holds no credential.
  const dir = cloneDir(home);
  await peerMust(exec, ['rm', '-rf', '--', dir]);
  const askGh = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];
  await peerMust(exec, ['git', ...askGh, 'clone', '--quiet', `https://github.com/${SANDBOX.peer}.git`, dir], { token });
  facts.cloned = true;

  // The Claude login volume of the peer's rootless Podman, which `station add claude` needs; it gets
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
  const nibfin = async (args: string[], cwd?: string) => {
    const r = cwd === undefined ? await peerHost.ghNibfin(args) : await peerGhNibfin(host, args, cwd, token, me.login);
    commands.push({ args, ...r });
    if (r.code !== 0) {
      const authorize = /auth_unavailable|does not match|different account|mismatch/i.test(commandOutput(r))
        ? `; next step: when the code is shown, authorize the staging Nibfin App as ${me.login}, the account of the gh login (Proposal R5.104)`
        : '';
      throw new PeerError(`as ${PEER_USER}: ${exitText(['gh', 'nibfin', ...args], r)}${authorize}; ${await peerSession(exec)}`);
    }
  };
  facts.runnerCount = PEER_RUNNER_COUNT;
  // station add runs in the collaborator's home, outside any Repository (Proposal R5.29). Without an
  // App user token yet, gh-nibfin starts its device flow and its prompt reaches the log (R5.104).
  const addDir = await outsideRepository(
    (argv, o) =>
      peerExec(exec, o?.env ? ['env', ...Object.entries(o.env).map(([k, v]) => `${k}=${v}`), ...argv] : argv, {
        cwd: o?.cwd,
      }),
    home,
  );
  facts.stationAdd = true;
  await nibfin(['station', 'add', 'claude', '--jobs', String(PEER_RUNNER_COUNT), '--yes'], addDir);
  // Sandbox Runners run on the test-only scripted provider, which only nibfin-host's settings select (Proposal R8.26, R8.27).
  // With no Repository registered yet, station add installs nibfin-host without starting it, and init starts it.
  const started = (await readHostStatus(peerHost.ghNibfin)).nibfinHost?.service === 'active';
  if (started) {
    facts.providerRestart = await inSession(exec, 'putting the Runner slots on scripted', () =>
      setRunnerProvider(peerHost, 'scripted', PEER_RUNNER_COUNT),
    );
  } else {
    await inSession(exec, 'putting the Runner slots on scripted', () =>
      writeStationProvider(peerHost, 'scripted', PEER_RUNNER_COUNT),
    );
  }
  facts.provider = 'scripted';
  await nibfin(['init', '-R', SANDBOX.peer, '--yes']);
  if (!started)
    await inSession(exec, 'waiting for the scripted Runner to be idle', async () => {
      await waitForIdleRunners(peerHost, PEER_RUNNER_COUNT);
      await requireProvider(peerHost, 'scripted', PEER_RUNNER_COUNT);
    });

  facts.registered = await inSession(exec, "reading back the collaborator's nibfin-host and Worker", async () => {
    const status = await readHostStatus(peerHost.ghNibfin);
    const h = status.nibfinHost;
    facts.nibfinHost = { name: h?.name, worker: h?.worker, image: h?.image, service: h?.service, slots: h?.slots ?? [] };
    return readBack(status);
  });
  await requireOwnerUnchanged(kit, owner, "the collaborator's preparation");

  host.peer = createPeerHandle(host, { id: me.id, home });
  return `${PEER_USER} (uid ${uid}) is signed in as ${me.login} (write); its nibfin-host ${facts.nibfinHost?.name ?? ''} has ${PEER_RUNNER_COUNT} Runner on scripted; ${facts.registered.join(' and ')} registered with ${facts.nibfinHost?.worker ?? ''}; the Owner's nibfin-host is unchanged`;
}

/** How long the teardown waits for the private sandbox's Job containers of the collaborator: `station remove` waits without a limit. */
const TEARDOWN_QUIESCE_MS = 2 * 60_000;

/**
 * Ends the collaborator's nibfin-host and its key with the collaborator's own `station remove`, and
 * checks that the Owner's is as it was right before: an earlier scenario may have removed the
 * Owner's slots already. Every problem is returned, and the removal runs whatever failed before
 * it. The private sandbox stays registered with the staging Worker, as the sandboxes do for
 * the Owner.
 */
export async function teardownPeer(host: HostServices, kit: Kit, facts: PeerFacts | undefined): Promise<string[]> {
  if (facts?.stationAdd !== true || facts.home === undefined) return [];
  // Without the collaborator's account nothing can run as it, so nothing is touched.
  try {
    accountOf(host);
  } catch (error) {
    return [message(error)];
  }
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
  const asPeer = peerKit(host, facts.home, kit);

  const owner = await attempt(() => readOwner(kit));
  await step("putting the slots back on claude in nibfin-host's settings", () => slotsToClaude(peerHost));
  await step(`ending the work left on ${SANDBOX.peer}`, () => quiesceSandbox(asPeer, SANDBOX.peer, TEARDOWN_QUIESCE_MS));
  await step('removing the station', () => removeClaudeSlots(peerHost));
  await step('reading back the removal', async () => {
    const status = await readHostStatus(peerHost.ghNibfin);
    const h = status.nibfinHost;
    if (h?.installed === null || slotTotal(status) > 0 || h?.service === 'active')
      throw new Error(`nibfin-host must have no slot and not run after station remove; ${hostText(status)}`);
  });
  if (owner) await attempt(() => requireOwnerUnchanged(kit, owner.state, "the collaborator's cleanup"));
  return problems;
}
