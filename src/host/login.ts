import { CLAUDE_VOLUME, HELPER_IMAGE, requireEnv } from './config.ts';
import { failureOf, mustRun } from './exec.ts';
import { startPodmanMachine } from './podman.ts';
import type { Exec } from './exec.ts';
import type { Platform } from '../types.ts';
import type { HostServices } from './services.ts';

const MOUNT = `${CLAUDE_VOLUME}:/v`;

/** Prints the volume root's and settings.json's "uid mode" (or "-"), then the file. */
const READ =
  'stat -c "%u %a" /v; if [ -e /v/settings.json ]; then stat -c "%u %a" /v/settings.json; cat /v/settings.json; else echo -; fi';
/** Rewrites an existing settings.json in place from stdin, so it keeps its inode, owner and mode. */
const WRITE_EXISTING = 'umask 077 && cat > /v/settings.json';
/** Temporary file a new settings.json is written to before it is renamed into place. */
const TEMP = '/v/.settings.json.new';
/**
 * Creates settings.json from stdin when it does not exist yet. The umask alone does not
 * make a new file 0600 on every storage (a default ACL, for example, can override it), so
 * the helper empties a temporary file, sets it to 0600 with chmod before any content is
 * written, fills it and renames it into place. The token therefore never sits in a file
 * with another mode, and a crash before the rename leaves settings.json absent, so the
 * next run takes this path again; rename within one filesystem keeps the mode.
 */
const WRITE_NEW = `umask 077 && : > ${TEMP} && chmod 600 ${TEMP} && cat > ${TEMP} && mv -f ${TEMP} /v/settings.json`;

/** The login volume's settings.json as read through the helper container. It may hold the token: never print it. */
export interface ClaudeSettings {
  /** The volume root's "uid mode". */
  root: string;
  /** settings.json's "uid mode", or undefined when the file does not exist. */
  file?: string;
  settings?: Record<string, unknown>;
}

function parse(stdout: string): ClaudeSettings {
  const [root = '', file = '-', ...rest] = stdout.split('\n');
  if (file.trim() === '-') return { root: root.trim() };
  let settings: unknown;
  try {
    settings = JSON.parse(rest.join('\n'));
  } catch {
    throw new Error(`${CLAUDE_VOLUME}/settings.json is not valid JSON`);
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new Error(`${CLAUDE_VOLUME}/settings.json is not a JSON object`);
  }
  return { root: root.trim(), file: file.trim(), settings: settings as Record<string, unknown> };
}

/** In Podman's default rootless user namespace container root is the host user, shown as uid 0. */
const HOST_USER = '0';

const podman = (exec: Exec, args: string[], input?: string) =>
  mustRun(exec, ['podman', ...args], { input, hideStdout: true });

/**
 * Describes a settings.json owner or mode mismatch from its "uid mode" before and after
 * the write, with the next step. It holds stat values only, never the file's content.
 */
function modeProblem(before: string | undefined, after: string | undefined, expected: string): string {
  const was =
    before === undefined
      ? 'settings.json did not exist before the write'
      : `settings.json was "${before}" before the write`;
  const now = after === undefined ? 'after it is missing' : `after it is "${after}"`;
  const next =
    before === undefined
      ? "the helper's explicit chmod 600 did not hold on this volume's storage: check the storage's ACL or mount options for the volume"
      : 'the in-place write changed its owner or mode: check what else changes the file on this volume';
  return `${was}; ${now}, expected "${expected}" (uid mode); ${next}`;
}

/** Reads the login volume's settings.json through the pinned helper image. */
export async function readClaudeSettings(exec: Exec): Promise<ClaudeSettings> {
  return parse((await podman(exec, ['run', '--rm', '-v', MOUNT, HELPER_IMAGE, 'sh', '-c', READ])).stdout);
}

/**
 * Rewrites the login volume's settings.json with `fn(current settings)`, sent to the helper
 * on stdin only, then reads it back: the owner and mode are kept (a new file is set to 0600
 * for the host user by the helper's own chmod, see WRITE_NEW) and every key `fn` did not
 * delete is still there. A failed owner or mode check names whether the file existed before
 * the write and its owner and mode before and after (stat values only, never the content).
 * Returns the read-back.
 */
export async function updateClaudeSettings(
  exec: Exec,
  fn: (settings: Record<string, unknown>) => Record<string, unknown>,
  check: (after: Record<string, unknown>) => string[] = () => [],
): Promise<ClaudeSettings> {
  await podman(exec, ['volume', 'create', '--ignore', CLAUDE_VOLUME]);
  const before = await readClaudeSettings(exec);
  const settings = before.settings ?? {};
  const next = fn(settings);
  await podman(
    exec,
    ['run', '--rm', '-i', '-v', MOUNT, HELPER_IMAGE, 'sh', '-c', before.file === undefined ? WRITE_NEW : WRITE_EXISTING],
    JSON.stringify(next, null, 2) + '\n',
  );

  const after = await readClaudeSettings(exec);
  const expectedFile = before.file ?? `${HOST_USER} 600`;
  const problems: string[] = [];
  const [rootUid, rootMode = '0'] = after.root.split(' ');
  if (rootUid !== HOST_USER || !(parseInt(rootMode, 8) & 0o200))
    problems.push(`volume root is "${after.root}", expected owned and writable by the host user`);
  if (after.file !== expectedFile) problems.push(modeProblem(before.file, after.file, expectedFile));
  for (const k of Object.keys(next)) if (!(k in (after.settings ?? {}))) problems.push(`settings.json lost key ${k}`);
  problems.push(...check(after.settings ?? {}));
  if (problems.length) throw new Error(`login volume read-back: ${problems.join('; ')}`);
  return after;
}

/**
 * Writes the Claude subscription token into the login volume's settings.json `env`,
 * the CLI's own config home (Proposal R6.12). Every other key is kept. The token goes
 * to the helper container on stdin only and is never printed.
 */
export async function writeClaudeLogin(host: HostServices, platform: Platform): Promise<string> {
  return writeClaudeToken(host, requireEnv(host.env, 'E2E_CLAUDE_TOKEN'), { manageMachine: platform === 'windows' });
}

/**
 * Whether the login volume exists and its settings.json holds a non-empty
 * `env.CLAUDE_CODE_OAUTH_TOKEN` (the only login form the gate seeds). It asks
 * `podman volume exists` first, because reading through the helper container would create
 * a missing volume. Returns only the boolean, never the token.
 */
export async function hasClaudeLogin(exec: Exec): Promise<boolean> {
  const argv = ['podman', 'volume', 'exists', CLAUDE_VOLUME];
  const exists = await exec(argv);
  if (exists.code === 1) return false;
  if (exists.code !== 0) throw failureOf(argv, exists);
  const env = (await readClaudeSettings(exec)).settings?.env;
  if (typeof env !== 'object' || env === null || Array.isArray(env)) return false;
  const token = (env as Record<string, unknown>).CLAUDE_CODE_OAUTH_TOKEN;
  return typeof token === 'string' && token !== '';
}

/**
 * Writes the gate's Claude token back into the login volume when the volume is missing or
 * holds no token (for example after `station remove --delete-login`), so that the next
 * `station add` finds a login and does not prompt. On Windows it first starts the podman
 * machine (one already running is accepted) and never stops it, because Runners run in it.
 * Returns the write's text (it holds no token), or undefined when a login was present and
 * nothing was written.
 */
export async function ensureClaudeLogin(host: HostServices, platform: Platform): Promise<string | undefined> {
  if (platform === 'windows') {
    const start = await startPodmanMachine(host.exec);
    if (start.code !== 0) throw failureOf(['podman', 'machine', 'start'], start, true);
  }
  if (await hasClaudeLogin(host.exec)) return undefined;
  return writeClaudeToken(host, requireEnv(host.env, 'E2E_CLAUDE_TOKEN'), { manageMachine: false });
}

/**
 * Writes `token` as the login volume's Claude token, as `writeClaudeLogin` does, and
 * reads it back. `manageMachine` starts the podman machine first (one already running
 * is accepted) and stops it after (Windows provisioning only; never while Runners run).
 */
export async function writeClaudeToken(
  host: HostServices,
  token: string,
  options: { manageMachine: boolean },
): Promise<string> {
  const { exec } = host;
  if (options.manageMachine) {
    const start = await startPodmanMachine(exec);
    if (start.code !== 0) throw failureOf(['podman', 'machine', 'start'], start, true);
  }
  try {
    const after = await updateClaudeSettings(
      exec,
      (settings) => {
        const env =
          typeof settings.env === 'object' && settings.env !== null && !Array.isArray(settings.env) ? settings.env : {};
        return { ...settings, env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: token } };
      },
      (s) =>
        (s.env as Record<string, unknown> | undefined)?.CLAUDE_CODE_OAUTH_TOKEN === token
          ? []
          : ['settings.json env has no CLAUDE_CODE_OAUTH_TOKEN with the given token'],
    );
    return `${CLAUDE_VOLUME}/settings.json has the token in env (owner and mode ${after.file})`;
  } finally {
    if (options.manageMachine) await exec(['podman', 'machine', 'stop']);
  }
}
