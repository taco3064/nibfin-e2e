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
  sandboxToken(): string;
  /** GitHub REST as the collaborator account (`E2E_PEER_GITHUB_TOKEN`): its own SSH keys, the `review-events` PR reviews and the `setup` scenario's read of the test owner's App. */
  peerGithub: GitHub;
  peerToken(): string;
  /**
   * The Cloudflare variables for one command that signs in to Cloudflare without a person
   * (Proposal R5.92), as the test owner or the collaborator. Pass them as that command's `env`;
   * no other child gets them. A missing variable throws naming it, and only when this is called.
   */
  cloudflareEnv(account: 'owner' | 'peer'): Record<string, string>;
  /** The harness log (stderr): one line per message, never a credential. */
  log(message: string): void;
  /** Set by the `collaborator` step once the peer user is ready. */
  peer?: PeerHandle;
}

export function createServices(
  repoRoot: string,
  log: (message: string) => void,
  env: Env = { ...process.env },
): HostServices {
  let fresh = false;
  const sandboxToken = () => requireEnv(env, 'E2E_SANDBOX_TOKEN');
  const peerToken = () => requireEnv(env, 'E2E_PEER_GITHUB_TOKEN');
  const rateLimits = createRateLimitTracker();
  return {
    env,
    exec: createExec(env, log),
    start: createStart(env, log),
    fetch,
    github: createGitHub(sandboxToken, fetch, undefined, { log, onWait: rateLimits.record }, { log }),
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
    sandboxToken,
    peerGithub: createGitHub(peerToken, fetch, undefined, { log }, { log }),
    peerToken,
    // The account id is the test owner's; the collaborator's token reaches only its own account.
    cloudflareEnv: (account): Record<string, string> =>
      account === 'owner'
        ? {
            CLOUDFLARE_API_TOKEN: requireEnv(env, 'CLOUDFLARE_API_TOKEN'),
            CLOUDFLARE_ACCOUNT_ID: requireEnv(env, 'CLOUDFLARE_ACCOUNT_ID'),
          }
        : { CLOUDFLARE_API_TOKEN: requireEnv(env, 'CLOUDFLARE_API_TOKEN_PEER') },
    log,
  };
}
