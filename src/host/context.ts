import { join } from 'node:path';
import { NEVER } from '../abort.ts';
import { SANDBOX } from './config.ts';
import { childEnv, deferredRunning } from './exec.ts';
import { ensureClaudeLogin, readClaudeSettings } from './login.ts';
import { createHostOperations } from './operations.ts';
import { waitForCoreLimit } from './ratelimit.ts';
import type { HostServices } from './services.ts';
import type { HostContext } from '../types.ts';

/** The host as scenarios see it. */
export function createHostContext(host: HostServices): HostContext {
  const executionDir = join(host.repoRoot, '.e2e-work', 'sandbox');
  // gh nibfin spends the same account's REST limit as the harness, so each command first
  // waits for the reset when little of it is left. A failed read only logs and goes on.
  const limitWait = (args: string[]) =>
    waitForCoreLimit(host.github, { log: host.log, what: ['gh nibfin', ...args.slice(0, 2)].join(' ') });
  return {
    ...createHostOperations(host),
    sandbox: { ...SANDBOX },
    signal: NEVER,
    ...(host.quota ? { quota: { fetch: host.fetch, ghNibfin: host.quota.ghNibfin } } : {}),
    executionDir,
    ghNibfin: async (args, { limitWaited, ...options } = {}) => {
      // A caller that already waited right before (limitWaited) runs the command at once.
      if (!limitWaited) await limitWait(args);
      return host.exec(['gh', 'nibfin', ...args], { ...options, cwd: options.cwd ?? executionDir, ghToken: host.ownerToken() });
    },
    gh: (args, options = {}) => host.exec(['gh', ...args], { ...options, ghToken: host.ownerToken() }),
    workPath: (...parts) => join(host.workDir(), ...parts),
    claudeSettings: async () => (await readClaudeSettings(host.exec)).settings,
    ensureClaudeLogin: (platform) => ensureClaudeLogin(host, platform),
    github: host.github,
    rateLimits: host.rateLimits,
    startGhNibfin: (args, options = {}) =>
      deferredRunning(limitWait(args), () =>
        host.start(['gh', 'nibfin', ...args], { cwd: executionDir, ghToken: host.ownerToken(), path: options.path, env: options.env }),
      ),
    start: (argv) => host.start(argv),
    exec: (argv, options = {}) => host.exec(argv, { cwd: options.cwd, input: options.input, env: options.env }),
    workDir: () => host.workDir(),
    browserEnv: () => childEnv(host.env),
    peer() {
      if (!host.peer)
        throw new Error('the collaborator is not prepared: the collaborator provisioning step did not pass');
      return host.peer;
    },
  };
}
