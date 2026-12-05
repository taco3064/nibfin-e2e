import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { requireEnv } from './config.ts';
import { createExec, createStart } from './exec.ts';
import type { Env, Exec, Start } from './exec.ts';
import { createGitHub } from './github.ts';
import type { GitHub } from './github.ts';
import type { PeerHandle } from './peer.ts';
import { createRateLimitTracker } from './ratelimit.ts';
import type { RateLimitTracker } from './ratelimit.ts';

/** The collaborator's account as whoever starts the collaborator scenarios gives it (Proposal R8.32). */
export interface CollaboratorAccount {
  login: string;
  token: string;
  /** GitHub REST as that account. */
  github: GitHub;
}

/** What the host steps use to reach the machine and GitHub. Tests replace each part. */
export interface HostServices {
  /** The host environment children inherit (minus `E2E_*`); steps may extend `PATH`. */
  env: Env;
  exec: Exec;
  /** Starts a long-lived child with the same environment rules as `exec`. */
  start: Start;
  fetch: typeof fetch;
  github: GitHub;
  /** Records the rate-limit waits of `github`'s reads made inside its `observe`; absent in fakes. */
  rateLimits?: RateLimitTracker;
  repoRoot: string;
  /** `<repo root>/.e2e-work/`: deleted and recreated on first use in this process. */
  workDir(): string;
  /** The test owner's token from `E2E_OWNER_TOKEN`, a classic token with the scopes `repo`, `gist` and `workflow`. */
  ownerToken(): string;
  /**
   * The run's own `github.token` from `E2E_APP_READ_TOKEN`, which only the read of the test owner's
   * App uses. Throws when the variable is missing, naming it, or when its value is no installation
   * token, without showing it: an owner's login reads a private App too.
   */
  appReadToken(): string;
  /** GitHub REST with `appReadToken()`, only for `GET /apps/{slug}`. */
  appGithub: GitHub;
  /**
   * The test owner's Cloudflare API token and account id, read from `E2E_CLOUDFLARE_API_TOKEN` and
   * `E2E_CLOUDFLARE_ACCOUNT_ID` and returned under the names `CLOUDFLARE_API_TOKEN` and
   * `CLOUDFLARE_ACCOUNT_ID`. A command that signs in to Cloudflare without a person (Proposal R5.92)
   * gets only the token, for that one command; the account id is for the harness's own reads. No other
   * child gets either. A missing variable throws naming it, and only when this is called.
   */
  cloudflareEnv(): Record<string, string>;
  /** The harness log (stderr): one line per message, never a credential. */
  log(message: string): void;
  /**
   * The collaborator's account, given by whoever starts the collaborator scenarios: the manual run
   * reads it from the person's gh login. `createServices` sets none.
   */
  collaborator?: CollaboratorAccount;
  /** Set by the `collaborator` step once the peer user is ready. */
  peer?: PeerHandle;
}

export function createServices(
  repoRoot: string,
  log: (message: string) => void,
  env: Env = { ...process.env },
): HostServices {
  let fresh = false;
  const ownerToken = () => requireEnv(env, 'E2E_OWNER_TOKEN');
  const appReadToken = () => {
    const token = requireEnv(env, 'E2E_APP_READ_TOKEN');
    // GitHub starts every installation access token with `ghs_` and a user's token otherwise.
    if (!token.startsWith('ghs_'))
      throw new Error(
        "E2E_APP_READ_TOKEN must hold the run's own github.token, an installation access token (ghs_…); it holds another kind of value",
      );
    return token;
  };
  const rateLimits = createRateLimitTracker();
  return {
    env,
    exec: createExec(env, log),
    start: createStart(env, log),
    fetch,
    github: createGitHub(ownerToken, fetch, undefined, { log, onWait: rateLimits.record }, { log }),
    rateLimits,
    repoRoot,
    workDir() {
      const dir = join(repoRoot, '.e2e-work');
      if (!fresh) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        fresh = true;
      }
      return dir;
    },
    ownerToken,
    appReadToken,
    appGithub: createGitHub(appReadToken, fetch, undefined, { log }, { log }),
    cloudflareEnv: () => ({
      CLOUDFLARE_API_TOKEN: requireEnv(env, 'E2E_CLOUDFLARE_API_TOKEN'),
      CLOUDFLARE_ACCOUNT_ID: requireEnv(env, 'E2E_CLOUDFLARE_ACCOUNT_ID'),
    }),
    log,
  };
}
