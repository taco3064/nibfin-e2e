// The staging App's user token file of gh-nibfin, written from the gate's secret (Proposal R5.104).
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { OWNER_PROFILE, STAGING_APP_CLIENT_ID, requireEnv } from './config.ts';
import { envKey } from './exec.ts';
import type { Env } from './exec.ts';
import type { HostServices } from './services.ts';
import type { Platform } from '../types.ts';
import { whoami } from '../../scenarios/lib/github.ts';

/**
 * Where gh-nibfin reads the token of the test owner's profile: `nibfin/auth/<user id>-<profile>.json`
 * below Go's `os.UserConfigDir`, resolved from the environment gh's child inherits.
 */
export function appTokenFile(env: Env, platform: Platform, userId: number): string {
  const os = platform === 'windows' ? 'win32' : 'linux';
  const read = (name: string) => env[envKey(env, name, os)] || undefined;
  const need = (name: string) => {
    const value = read(name);
    if (value === undefined) throw new Error(`the token file has no place: the environment variable ${name} is not set`);
    return value;
  };
  let config: string;
  if (platform === 'windows') config = need('AppData');
  else if (platform === 'macos') config = posix.join(need('HOME'), 'Library', 'Application Support');
  else {
    const xdg = read('XDG_CONFIG_HOME');
    if (xdg !== undefined && !posix.isAbsolute(xdg))
      throw new Error('the token file has no place: the path in XDG_CONFIG_HOME is relative, which gh-nibfin refuses');
    config = xdg ?? posix.join(need('HOME'), '.config');
  }
  return join(config, 'nibfin', 'auth', `${userId}-${OWNER_PROFILE}.json`);
}

/**
 * Writes the token file of the gh account (mode 0600) from `E2E_APP_USER_TOKEN`, a user token that
 * does not expire, so it has no expiry and no refresh token. The file is replaced through a
 * temporary one, so it is whole at any moment. Returns its path and the account's login; the token
 * appears in neither, nor in an error.
 */
export async function writeAppToken(
  host: Pick<HostServices, 'env' | 'github'>,
  platform: Platform,
): Promise<{ file: string; login: string }> {
  const token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
  const { id, login } = await whoami(host.github);
  const file = appTokenFile(host.env, platform, id);
  const dir = dirname(file);
  const text = JSON.stringify({ client_id: STAGING_APP_CLIENT_ID, user_id: id, login, access_token: token }) + '\n';
  const temporary = `${file}.e2e`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    // A leftover of an interrupted write could have another mode.
    await rm(temporary, { force: true });
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw new Error(`${file} cannot be written: ${(error as Error).message}`, { cause: error });
  }
  return { file, login };
}

/** Removes the token file; the token never expires, so it must not stay on a machine that is used again. */
export async function removeAppToken(file: string): Promise<void> {
  await rm(file, { force: true });
  await rm(`${file}.e2e`, { force: true });
}
