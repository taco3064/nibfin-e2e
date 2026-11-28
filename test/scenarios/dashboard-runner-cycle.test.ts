// dashboard-operations' runner cycle (Proposal R9.21, R9.22) leaves the Runners on the scripted
// provider for the later scenarios (Proposal R8.27), whether the cycle passed or failed.
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runnerCycle } from '../../scenarios/dashboard/operations.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../host/fakes.ts';
import { testDataHome, writeSlotEnv } from './kit.ts';

/** Two Runners the Dashboard's runner add created with provider claude, and a context over them. */
function cycleHost(opts: { failRestart?: boolean } = {}) {
  const dataHome = testDataHome();
  for (const slot of ['claude-1', 'claude-2']) writeSlotEnv(dataHome, slot, 'claude');
  const calls: string[] = [];
  const registrations = ['claude-1', 'claude-2'].map((slot, i) => ({
    id: i + 1,
    name: `myhost-1a2b3c4d-${slot}`,
    status: 'online',
    busy: false,
  }));
  const ctx: RunContext = {
    ...fakeHostContext,
    github: { ...fakeHostContext.github, list: async <T>() => registrations as T[] },
    exec: async (argv): Promise<ExecResult> => {
      calls.push(argv.join(' '));
      return opts.failRestart && argv[2] === 'restart' ? { code: 1, stdout: '', stderr: 'Unit not found' } : { code: 0, stdout: '', stderr: '' };
    },
    ghNibfin: async (args) => (calls.push(`gh nibfin ${args.join(' ')}`), { code: 0, stdout: '', stderr: '' }),
    browserEnv: () => ({ XDG_DATA_HOME: dataHome }),
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false },
    log: () => {},
    facts: (id) =>
      id === 'nibfin'
        ? { commands: [], imageDigest: 'sha256:d', executionPr: 1, peerPr: 2, hostBefore: {}, runnerCount: 2 }
        : undefined,
    defer: () => {},
    upcoming: () => [],
  };
  const envOf = (slot: string) => readFileSync(join(dataHome, 'nibfin', 'runners', slot, '.env'), 'utf8');
  return { ctx, calls, envOf };
}

test('a failed runner cycle still leaves every Runner on the scripted provider, then fails with its own cause', async () => {
  const h = cycleHost();
  await rejects(
    runnerCycle(h.ctx, { add: () => {} }, [], async () => {
      throw new Error('R9.22: the removed Runners are still on GitHub');
    }),
    /^Error: R9\.22: the removed Runners are still on GitHub$/,
  );
  deepEqual([h.envOf('claude-1'), h.envOf('claude-2')], [
    'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n',
    'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=scripted\n',
  ]);
  deepEqual(h.calls, [
    'systemctl --user restart nibfin-runner-claude-1.service',
    'systemctl --user restart nibfin-runner-claude-2.service',
  ]);
});

test('a passing runner cycle restores the scripted provider and notes it', async () => {
  const h = cycleHost();
  const notes: string[] = [];
  await runnerCycle(h.ctx, { add: () => {} }, notes, async () => {});
  equal(h.envOf('claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
  deepEqual(notes, ['the 2 Runners are back on the scripted provider']);
});

test('a restore that fails fails the scenario as run state, naming the cause and the cycle failure', async () => {
  const h = cycleHost({ failRestart: true });
  await rejects(
    runnerCycle(h.ctx, { add: () => {} }, [], async () => {
      throw new Error('R9.21: no confirm step');
    }),
    (error: Error) => {
      match(
        error.message,
        /^run state: restoring the Runners on the scripted provider after the runner cycle: restarting nibfin-runner-claude-1\.service exited 1: Unit not found; the runner cycle had also failed: R9\.21: no confirm step$/,
      );
      return true;
    },
  );
});
