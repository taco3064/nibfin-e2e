// dashboard-operations' station cycle (Proposal R9.21, R9.22) leaves the station's concurrent jobs on the
// scripted provider for the later scenarios (Proposal R8.27), whether the cycle passed or failed, and so
// does a failure of dashboard-operations before its station cycle (Proposal R8.19).
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { addedProblem, beforeRunnerCycle, removedProblem, runnerCycle, slotsForRemoval } from '../../scenarios/dashboard/operations.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { runnerEvents, runnerHostOf } from '../../scenarios/lib/runners.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext, installFastClock } from '../host/fakes.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost } from './nibfin-host.ts';

// The context's Runner host runs on the real clock; its waits poll every 10 s.
let restoreClock: (() => void) | undefined;
beforeEach(() => (restoreClock = installFastClock()));
afterEach(() => restoreClock?.());

/** A nibfin-host with the given slots, `runnerCount: 2` provisioned, and a context over it. */
function cycleHost(slots: Record<string, number> = { claude: 2 }, opts: { failRestart?: boolean; failAdd?: boolean } = {}) {
  const dataHome = testDataHome();
  const nibfin = new FakeNibfinHost({ dataHome }).install(slots);
  const calls: string[] = [];
  const ctx: RunContext = {
    ...fakeHostContext,
    github: {
      ...fakeHostContext.github,
      rest: async <T>(method: string, path: string) => {
        if (method === 'GET' && path === '/user') return { status: 200, data: { login: 'owner', id: 1 } as T };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
    exec: async (argv) => {
      calls.push(argv.join(' '));
      if (opts.failRestart) return { code: 1, stdout: '', stderr: 'Unit not found' };
      return nibfin.respond(argv) ?? { code: 0, stdout: '', stderr: '' };
    },
    ghNibfin: async (args) => {
      if (args[0] !== 'status') calls.push(`gh nibfin ${args.join(' ')}`);
      if (opts.failAdd && args[1] === 'add') return { code: 1, stdout: '', stderr: 'runner add refused' };
      return nibfin.ghNibfin(args);
    },
    browserEnv: () => ({ XDG_DATA_HOME: dataHome }),
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false },
    log: () => {},
    facts: (id) => (id === 'nibfin' ? { commands: [], imageDigest: 'sha256:d', hostBefore: {}, runnerCount: 2 } : undefined),
    defer: () => {},
    upcoming: () => [],
  };
  return { ctx, calls, nibfin };
}

const RESTART = 'systemctl --user restart nibfin-host-1-e2e.service';
const READD = ['gh nibfin station remove claude --yes', 'gh nibfin station add claude --jobs 2 --yes', RESTART];
const ONE_LEFT = /missing: claude-2; offline: none; read: nibfin-host desk-1a2b3c4d: service active, link connected since [^,]+, concurrent jobs 1 \(0 busy\) on \w+, jobs none/;

test('a failed station cycle still leaves every Runner on the scripted provider, then fails with its own cause', async () => {
  const h = cycleHost();
  await rejects(
    runnerCycle(h.ctx, { add: () => {} }, [], async () => {
      throw new Error('R9.22: 2 slot(s) are left');
    }),
    /^Error: R9\.22: 2 slot\(s\) are left$/,
  );
  deepEqual(h.nibfin.loaded, { scripted: 2 });
  deepEqual(h.calls, [RESTART]);
});

test('a passing station cycle restores the scripted provider, notes it and records that nothing was missing', async () => {
  const h = cycleHost();
  const notes: string[] = [];
  await runnerCycle(h.ctx, { add: () => {} }, notes, async () => {});
  deepEqual(h.nibfin.loaded, { scripted: 2 });
  deepEqual(notes, ['the 2 concurrent jobs of the station are back on the scripted provider']);
  deepEqual(runnerEvents(h.ctx.github), [
    { kind: 'restored', text: "the Owner's slots were restored after dashboard-operations' station cycle (nothing was missing)" },
  ]);
});

test('a restore that fails fails the scenario as run state, naming the cause and the cycle failure', async () => {
  const h = cycleHost(undefined, { failRestart: true });
  await rejects(
    runnerCycle(h.ctx, { add: () => {} }, [], async () => {
      throw new Error('R9.21: no confirm step');
    }),
    /^Error: run state: restoring the station on the scripted provider after the station cycle: systemctl --user restart nibfin-host-1-e2e\.service exited 1: Unit not found; the station cycle had also failed: R9\.21: no confirm step$/,
  );
});

test('the station cycle re-adds the slots through the CLI when one is missing, and notes and records it', async () => {
  const h = cycleHost({ claude: 1 });
  const notes: string[] = [];
  await runnerCycle(h.ctx, { add: () => {} }, notes, async () => {});
  deepEqual(h.calls, READD);
  deepEqual(h.nibfin.loaded, { scripted: 2 });
  match(notes[0] ?? '', /^the Owner's station jobs were re-added through the CLI after the station cycle \(missing: claude-2; .*\); the 2 concurrent jobs of the station are back on the scripted provider$/);
  match(notes[0] ?? '', ONE_LEFT);
  const [event, ...more] = runnerEvents(h.ctx.github);
  equal(more.length, 0);
  equal(event?.kind, 'restored');
  match(event?.text ?? '', ONE_LEFT);
});

test('a station cycle whose restore fails records the failure with the message it throws', async () => {
  const h = cycleHost({ claude: 1 }, { failAdd: true });
  const thrown = (await runnerCycle(h.ctx, { add: () => {} }, [], async () => {}).catch((e: Error) => e)) as Error;
  match(
    thrown.message,
    /^run state: restoring the station on the scripted provider after the station cycle: restoring the Owner's 2 Runner slots \(missing: claude-2; .*\): gh nibfin station add claude --jobs 2 --yes exited 1: stderr: runner add refused; stdout: no output$/,
  );
  deepEqual(runnerEvents(h.ctx.github), [{ kind: 'restore-failed', text: thrown.message }]);
});

test('the cycle moves idle scripted slots to claude without a restart, so station remove claude leaves no job', async () => {
  const h = cycleHost({ scripted: 2 });
  await slotsForRemoval(runnerHostOf(h.ctx), 2);
  deepEqual(h.calls, [], 'no restart: station remove itself makes nibfin-host read its settings');
  equal(removedProblem(parseHostStatus(JSON.stringify(h.nibfin.status()))), '2 slot(s) are left');
  await h.ctx.ghNibfin(['station', 'remove', 'claude', '--yes']);
  equal(removedProblem(parseHostStatus(JSON.stringify(h.nibfin.status()))), undefined);
  match(addedProblem(parseHostStatus(JSON.stringify(h.nibfin.status())), 2) ?? '', /not 2 claude/);
  await h.ctx.ghNibfin(['station', 'add', 'claude', '--jobs', '2', '--yes']);
  equal(addedProblem(parseHostStatus(JSON.stringify(h.nibfin.status())), 2), undefined);
  h.nibfin.link = { state: 'connecting' };
  match(addedProblem(parseHostStatus(JSON.stringify(h.nibfin.status())), 2) ?? '', /connecting/);
});

test('slots status could not read are never taken for removed ones', () => {
  const status = new FakeNibfinHost({ dataHome: testDataHome() }).install({ claude: 2 }).status() as {
    host: { nibfinHost: { installed: boolean | null } };
  };
  status.host.nibfinHost.installed = null;
  equal(removedProblem(parseHostStatus(JSON.stringify(status))), 'the slots could not be read');
});

const dialogFailure = () => new Error('R9.21: the preview shows no transition for item 2');

test('a dashboard-operations failure before the station cycle still restores a lost slot and fails with its own error unchanged', async () => {
  const h = cycleHost({ scripted: 1 });
  const original = dialogFailure();
  equal(await beforeRunnerCycle(h.ctx, 2, () => Promise.reject(original)).catch((e: unknown) => e), original);
  deepEqual(h.calls, READD);
  deepEqual(h.nibfin.loaded, { scripted: 2 });
  match(runnerEvents(h.ctx.github)[0]?.text ?? '', /^the Owner's slots were restored after dashboard-operations failed before its station cycle: missing: claude-2;/);
});

test('a dashboard-operations failure before the station cycle with healthy slots only checks the scripted provider', async () => {
  const h = cycleHost({ scripted: 2 });
  const original = dialogFailure();
  equal(await beforeRunnerCycle(h.ctx, 2, () => Promise.reject(original)).catch((e: unknown) => e), original);
  // No slot was created before the station cycle, so nothing is removed, re-added or restarted.
  deepEqual(h.calls, []);

  // Slots on another provider are a failed restore: the provider is checked, not rewritten here.
  const other = cycleHost({ claude: 2 });
  const e = (await beforeRunnerCycle(other.ctx, 2, () => Promise.reject(dialogFailure())).catch((x: unknown) => x)) as Error;
  match(
    e.message,
    /^R9\.21: the preview shows no transition for item 2; run state: restoring the Owner's station after this failure also failed: the Runner slots are 2 claude, not 2 scripted; expected scripted/,
  );
});

test('a failed restore after an early dashboard-operations failure is appended to it as run state and recorded', async () => {
  const h = cycleHost({ scripted: 1 }, { failAdd: true });
  const original = dialogFailure();
  const thrown = (await beforeRunnerCycle(h.ctx, 2, () => Promise.reject(original)).catch((e: unknown) => e)) as Error;
  match(
    thrown.message,
    /^R9\.21: the preview shows no transition for item 2; run state: restoring the Owner's station after this failure also failed: restoring the Owner's 2 Runner slots \(missing: claude-2; /,
  );
  equal(thrown.cause, original);
  const events = runnerEvents(h.ctx.github);
  deepEqual(events.map((x) => x.kind), ['restore-failed']);
  match(events[0]?.text ?? '', /^run state: restoring the station on the scripted provider after dashboard-operations failed before its station cycle: restoring the Owner's 2 Runner slots /);
});

test('a dashboard-operations part before the station cycle that passes returns its value and restores nothing', async () => {
  const h = cycleHost();
  equal(await beforeRunnerCycle(h.ctx, 2, async () => 'fixtures'), 'fixtures');
  deepEqual(h.calls, []);
  deepEqual(runnerEvents(h.ctx.github), []);
});
