import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { requireEnv } from './config.ts';
import { createExec, createStart } from './exec.ts';
import type { Env, Exec, Start } from './exec.ts';
import { createGitHub, DEFAULT_SERVER_ERROR_WINDOW_MS } from './github.ts';
import type { GitHub } from './github.ts';
import { createQuotaWatch } from '../quota.ts';
import type { QuotaWatch } from '../quota.ts';
import type { PeerHandle } from './peer.ts';
import { createRateLimitTracker } from './ratelimit.ts';
import type { RateLimitTracker } from './ratelimit.ts';
import { secretValuesOf } from './secrets.ts';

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
  /** Watches `exec`, `start` and `fetch` for a used-up Cloudflare quota (Proposal R8.40); absent in fakes. */
  quota?: QuotaWatch;
  repoRoot: string;
  /** `<repo root>/.e2e-work/`: deleted and recreated on first use in this process. */
  workDir(): string;
  /** The test owner's token from `E2E_OWNER_TOKEN`, a classic token with the scopes `repo` and `workflow`. */
  ownerToken(): string;
  /**
   * The run's own `github.token` from `E2E_APP_READ_TOKEN`, which only the read of the test owner's
   * App uses. Throws when the variable is missing, naming it, or when its value is no installation
   * token, without showing it: an owner's login reads a private App too.
   */
  appReadToken(): string;
  /** GitHub REST with `appReadToken()`, only for `GET /apps/{slug}`. */
  appGithub: GitHub;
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
  // The secret values are read at each report, as the collaborator's token is set later.
  const quota = createQuotaWatch(log, () => secretValuesOf(services));
  const services: HostServices = {
    env,
    exec: quota.wrapExec(createExec(env, log)),
    start: quota.wrapStart(createStart(env, log)),
    fetch: quota.wrapFetch(fetch),
    quota,
    github: createGitHub(ownerToken, fetch, undefined, { log, onWait: rateLimits.record }, { log, serverWindowMs: DEFAULT_SERVER_ERROR_WINDOW_MS }),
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
    appGithub: createGitHub(appReadToken, fetch, undefined, { log }, { log, serverWindowMs: DEFAULT_SERVER_ERROR_WINDOW_MS }),
    log,
  };
  return services;
}
