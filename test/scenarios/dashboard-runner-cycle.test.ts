// dashboard-operations' runner cycle (Proposal R9.21, R9.22) leaves the Runners on the scripted
// provider for the later scenarios (Proposal R8.27), whether the cycle passed or failed, and so
// does a failure of dashboard-operations before its runner cycle (Proposal R8.19).
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { beforeRunnerCycle, runnerCycle } from '../../scenarios/dashboard/operations.ts';
import { runnerEvents } from '../../scenarios/lib/runners.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import { ACTIVE_UNIT, fakeHostContext, installFastClock } from '../host/fakes.ts';
import { testDataHome, writeSlotEnv } from './kit.ts';

// The context's Runner host runs on the real clock; the settle after each restart polls every 10 s.
let restoreClock: (() => void) | undefined;
beforeEach(() => (restoreClock = installFastClock()));
afterEach(() => restoreClock?.());

/**
 * Runners the Dashboard's runner add created with provider claude (or `provider`; claude-1 and claude-2 unless
 * `slots` names others), with `runnerCount: 2` provisioned, and a context over them. The Owner's
 * `runner remove claude` drops every registration and `runner add claude --count <n>` registers
 * claude-1 … <n> online with provider claude (with `addWrong`, claude-2 … <n+1>). Registrations
 * carry the Owner's routing label nibfin-1, except the `takenOver` slots and, with `addLabel`,
 * the re-added ones, which carry that label instead.
 */
function cycleHost(
  opts: {
    failRestart?: boolean;
    slots?: string[];
    addWrong?: boolean;
    provider?: 'claude' | 'scripted';
    takenOver?: string[];
    addLabel?: string;
  } = {},
) {
  const dataHome = testDataHome();
  const initial = opts.slots ?? ['claude-1', 'claude-2'];
  for (const slot of initial) writeSlotEnv(dataHome, slot, opts.provider ?? 'claude');
  const calls: string[] = [];
  let nextId = 10;
  // The Owner's registrations carry its routing label nibfin-<User ID> (the fake Owner is user 1).
  const reg = (slot: string, label = 'nibfin-1') => ({
    id: nextId++,
    name: `myhost-1a2b3c4d-${slot}`,
    status: 'online',
    busy: false,
    labels: [{ name: 'nibfin' }, { name: label }],
  });
  let registrations = initial.map((slot) => reg(slot, opts.takenOver?.includes(slot) ? 'nibfin-333' : 'nibfin-1'));
  const ctx: RunContext = {
    ...fakeHostContext,
    github: {
      ...fakeHostContext.github,
      list: async <T>() => [...registrations] as T[],
      rest: async <T>(method: string, path: string) => {
        if (method === 'GET' && path === '/user') return { status: 200, data: { login: 'owner', id: 1 } as T };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
    exec: async (argv): Promise<ExecResult> => {
      // The unit-state reads of the settle after a restart: every unit active, not recorded.
      if (argv[2] === 'show') return { code: 0, stdout: ACTIVE_UNIT, stderr: '' };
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
          registrations.push(reg(slot, opts.addLabel));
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

test('the runner cycle restores a slot taken over by another account even while it reads online', async () => {
  const h = cycleHost({ takenOver: ['claude-1'] });
  const notes: string[] = [];
  await runnerCycle(h.ctx, { add: () => {} }, notes, async () => {});
  equal(h.calls.slice(0, 2).join('\n'), 'gh nibfin runner remove claude --yes\ngh nibfin runner add claude --count 2 --yes');
  match(
    notes[0] ?? '',
    /^the Owner's Runner slots were re-added through the CLI after the runner cycle \(missing: none; offline: none; taken over: claude-1 \(registration myhost-1a2b3c4d-claude-1 has labels nibfin,nibfin-333, not nibfin-1\); listed: /,
  );
});

test('a restore that leaves a slot without the Owner label fails as run state naming what is still taken over', async () => {
  const h = cycleHost({ takenOver: ['claude-1'], addLabel: 'nibfin-333' });
  await rejects(runnerCycle(h.ctx, { add: () => {} }, [], async () => {}), (error: Error) => {
    match(
      error.message,
      /^run state: restoring the Runners on the scripted provider after the runner cycle: restoring the Owner's Runner slots claude-1…claude-2 \(.*taken over: claude-1 .*\): still after the restore: missing: none; offline: none; taken over: claude-1 \(registration myhost-1a2b3c4d-claude-1 has labels nibfin,nibfin-333, not nibfin-1\), claude-2 \(registration myhost-1a2b3c4d-claude-2 has labels nibfin,nibfin-333, not nibfin-1\); listed: /,
    );
    return true;
  });
});

const dialogFailure = () => new Error('R9.21: the preview shows no transition for item 2');

test('a dashboard-operations failure before the runner cycle still restores a lost Owner slot and fails with its own error unchanged', async () => {
  const h = cycleHost({ slots: ['claude-2'], provider: 'scripted' });
  const original = dialogFailure();
  const thrown = await beforeRunnerCycle(h.ctx, 2, async () => {
    throw original;
  }).catch((e: unknown) => e);
  equal(thrown, original);
  deepEqual(h.calls, [
    'gh nibfin runner remove claude --yes',
    'gh nibfin runner add claude --count 2 --yes',
    'systemctl --user restart nibfin-runner-claude-1.service',
    'systemctl --user restart nibfin-runner-claude-2.service',
  ]);
  deepEqual([h.envOf('claude-1'), h.envOf('claude-2')], [
    'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n',
    'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=scripted\n',
  ]);
  deepEqual(runnerEvents(h.ctx.github), [
    {
      kind: 'restored',
      text: "the Owner's slots were restored after dashboard-operations failed before its runner cycle: missing: claude-1; offline: none; listed: myhost-1a2b3c4d-claude-2 (online)",
    },
  ]);
});

test('a dashboard-operations failure before the runner cycle with healthy slots only checks the scripted provider', async () => {
  const h = cycleHost({ provider: 'scripted' });
  const original = dialogFailure();
  equal(await beforeRunnerCycle(h.ctx, 2, () => Promise.reject(original)).catch((e: unknown) => e), original);
  // No slot was created before the runner cycle, so nothing is removed, re-added or restarted.
  deepEqual(h.calls, []);
  deepEqual(runnerEvents(h.ctx.github), [
    {
      kind: 'restored',
      text: "the Owner's slots were restored after dashboard-operations failed before its runner cycle (nothing was missing)",
    },
  ]);

  // A slot on another provider is a failed restore: the provider is checked, not rewritten here.
  const other = cycleHost({ provider: 'claude' });
  const e = (await beforeRunnerCycle(other.ctx, 2, () => Promise.reject(dialogFailure())).catch((x: unknown) => x)) as Error;
  match(
    e.message,
    /^R9\.21: the preview shows no transition for item 2; run state: restoring the Owner's Runners after this failure also failed: Runner claude-1's \.env has NIBFIN_PROVIDER=claude, expected scripted; Runner claude-2's/,
  );
});

test('a failed restore after an early dashboard-operations failure is appended to it as run state and recorded', async () => {
  const h = cycleHost({ slots: ['claude-2'], provider: 'scripted', addWrong: true });
  const original = dialogFailure();
  const thrown = (await beforeRunnerCycle(h.ctx, 2, () => Promise.reject(original)).catch((e: unknown) => e)) as Error;
  match(
    thrown.message,
    /^R9\.21: the preview shows no transition for item 2; run state: restoring the Owner's Runners after this failure also failed: restoring the Owner's Runner slots claude-1…claude-2 \(missing: claude-1; offline: none; listed: myhost-1a2b3c4d-claude-2 \(online\)\): o\/exec: expected exactly 2 runner registrations/,
  );
  equal(thrown.cause, original);
  const events = runnerEvents(h.ctx.github);
  deepEqual(events.map((x) => x.kind), ['restore-failed']);
  match(
    events[0]?.text ?? '',
    /^run state: restoring the Runners on the scripted provider after dashboard-operations failed before its runner cycle: restoring the Owner's Runner slots claude-1…claude-2 /,
  );
});

test('a dashboard-operations part before the runner cycle that passes returns its value and restores nothing', async () => {
  const h = cycleHost();
  equal(await beforeRunnerCycle(h.ctx, 2, async () => 'fixtures'), 'fixtures');
  deepEqual(h.calls, []);
  deepEqual(runnerEvents(h.ctx.github), []);
});
