// dashboard-operations' runner cycle (Proposal R9.21, R9.22) leaves the Runners on the scripted
// provider for the later scenarios (Proposal R8.27), whether the cycle passed or failed.
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runnerCycle } from '../../scenarios/dashboard/operations.ts';
import { runnerEvents } from '../../scenarios/lib/runners.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../host/fakes.ts';
import { testDataHome, writeSlotEnv } from './kit.ts';

/**
 * Runners the Dashboard's runner add created with provider claude (claude-1 and claude-2 unless
 * `slots` names others), with `runnerCount: 2` provisioned, and a context over them. The Owner's
 * `runner remove claude` drops every registration and `runner add claude --count <n>` registers
 * claude-1 … <n> online with provider claude (with `addWrong`, claude-2 … <n+1>).
 */
function cycleHost(opts: { failRestart?: boolean; slots?: string[]; addWrong?: boolean } = {}) {
  const dataHome = testDataHome();
  const initial = opts.slots ?? ['claude-1', 'claude-2'];
  for (const slot of initial) writeSlotEnv(dataHome, slot, 'claude');
  const calls: string[] = [];
  let nextId = 10;
  const reg = (slot: string) => ({ id: nextId++, name: `myhost-1a2b3c4d-${slot}`, status: 'online', busy: false });
  let registrations = initial.map(reg);
  const ctx: RunContext = {
    ...fakeHostContext,
    github: { ...fakeHostContext.github, list: async <T>() => [...registrations] as T[] },
    exec: async (argv): Promise<ExecResult> => {
      calls.push(argv.join(' '));
      return opts.failRestart && argv[2] === 'restart' ? { code: 1, stdout: '', stderr: 'Unit not found' } : { code: 0, stdout: '', stderr: '' };
    },
    ghNibfin: async (args) => {
      calls.push(`gh nibfin ${args.join(' ')}`);
      if (args[1] === 'remove') registrations = [];
      if (args[1] === 'add')
        for (let i = 1; i <= Number(args[args.indexOf('--count') + 1]); i++) {
          const slot = `claude-${opts.addWrong ? i + 1 : i}`;
          writeSlotEnv(dataHome, slot, 'claude');
          registrations.push(reg(slot));
        }
      return { code: 0, stdout: '', stderr: '' };
    },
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
  return { ctx, calls, envOf, registrations: () => registrations };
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

test('the runner cycle restores a missing claude-1 even when the online count looks complete', async () => {
  const h = cycleHost({ slots: ['claude-2', 'claude-3'] });
  const notes: string[] = [];
  await runnerCycle(h.ctx, { add: () => {} }, notes, async () => {});
  deepEqual(h.calls, [
    'gh nibfin runner remove claude --yes',
    'gh nibfin runner add claude --count 2 --yes',
    'systemctl --user restart nibfin-runner-claude-1.service',
    'systemctl --user restart nibfin-runner-claude-2.service',
  ]);
  deepEqual(
    h.registrations().map((r) => [r.name, r.status]),
    [
      ['myhost-1a2b3c4d-claude-1', 'online'],
      ['myhost-1a2b3c4d-claude-2', 'online'],
    ],
  );
  deepEqual([h.envOf('claude-1'), h.envOf('claude-2')], [
    'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n',
    'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=scripted\n',
  ]);
  deepEqual(notes, [
    "the Owner's Runner slots were re-added through the CLI after the runner cycle (missing: claude-1; offline: none; extra: myhost-1a2b3c4d-claude-3; listed: myhost-1a2b3c4d-claude-2 (online), myhost-1a2b3c4d-claude-3 (online)); the 2 Runners are back on the scripted provider",
  ]);
});

test('a restore that cannot reach exactly claude-1 … claude-N fails as run state, naming the slots and what was listed', async () => {
  const h = cycleHost({ slots: ['claude-2'], addWrong: true });
  await rejects(runnerCycle(h.ctx, { add: () => {} }, [], async () => {}), (error: Error) => {
    match(
      error.message,
      /^run state: restoring the Runners on the scripted provider after the runner cycle: restoring the Owner's Runner slots claude-1…claude-2 \(missing: claude-1; offline: none; listed: myhost-1a2b3c4d-claude-2 \(online\)\): o\/exec: expected exactly 2 runner registrations ending in -claude-1, -claude-2; saw myhost-1a2b3c4d-claude-2 \(online\), myhost-1a2b3c4d-claude-3 \(online\)$/,
    );
    return true;
  });
});

test("a runner cycle whose restore succeeds records it for the later scenarios' Runner precondition", async () => {
  const h = cycleHost({ slots: ['claude-2', 'claude-3'] });
  await runnerCycle(h.ctx, { add: () => {} }, [], async () => {});
  deepEqual(runnerEvents(h.ctx.github), [
    {
      kind: 'restored',
      text: "the Owner's slots were restored after dashboard-operations' runner cycle: missing: claude-1; offline: none; extra: myhost-1a2b3c4d-claude-3; listed: myhost-1a2b3c4d-claude-2 (online), myhost-1a2b3c4d-claude-3 (online)",
    },
  ]);
  const healthy = cycleHost();
  await runnerCycle(healthy.ctx, { add: () => {} }, [], async () => {});
  deepEqual(runnerEvents(healthy.ctx.github), [
    { kind: 'restored', text: "the Owner's slots were restored after dashboard-operations' runner cycle (nothing was missing)" },
  ]);
});

test('a runner cycle whose restore fails records the failure with the message it throws', async () => {
  const h = cycleHost({ slots: ['claude-2'], addWrong: true });
  const thrown = await runnerCycle(h.ctx, { add: () => {} }, [], async () => {}).catch((e: Error) => e);
  const events = runnerEvents(h.ctx.github);
  deepEqual(events.map((e) => e.kind), ['restore-failed']);
  equal(events[0]?.text, (thrown as Error).message);
});
