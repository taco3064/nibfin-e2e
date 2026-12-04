// dashboard-updates' local job part on the Runner host (Proposal R9.23, R8.27): its precondition
// before fixture E, the start of E's job and the clean-up after an early failure, each read from
// status and Podman's event log.
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { localRunnerPrecondition, settleE, waitForEStart } from '../../scenarios/dashboard/updates.ts';
import { recordRunnerEvent } from '../../scenarios/lib/runners.ts';
import type { RunnerHost } from '../../scenarios/lib/runners.ts';
import { fakeHostContext, installFastClock } from '../host/fakes.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

let restoreClock: (() => void) | undefined;
beforeEach(() => (restoreClock = installFastClock()));
afterEach(() => restoreClock?.());

const N = 7;

/** A nibfin-host with `slots` (2 were provisioned) whose fixture E has `labels` on GitHub; `onSleep` runs at each wait. */
function eHost(slots: Record<string, number> = { scripted: 2 }, onSleep: (h: FakeNibfinHost) => void = () => {}) {
  const dataHome = testDataHome();
  const nibfin = new FakeNibfinHost({ dataHome }).install(slots);
  const labels = ['scope'];
  const writes: string[] = [];
  const host: RunnerHost = {
    exec: async (argv) => nibfin.respond(argv) ?? { code: 0, stdout: '', stderr: '' },
    ghNibfin: async (args) => nibfin.ghNibfin(args),
    env: { XDG_DATA_HOME: dataHome },
    github: {
      ...fakeHostContext.github,
      rest: async <T>(method: string, path: string, body?: unknown) => {
        writes.push(`${method} ${path}`);
        labels.push(...(body as { labels: string[] }).labels);
        return { status: 200, data: {} as T };
      },
      list: async <T>() => labels.map((name) => ({ name })) as T[],
    },
    sandbox: { execution: 'o/exec', peer: 'o/peer' },
    platform: 'linux',
    facts: () => ({ runnerCount: 2 }),
    log: () => {},
    now: () => Date.now(),
    sleep: async (ms) => {
      onSleep(nibfin);
      await new Promise((r) => setTimeout(r, ms));
    },
    signal: new AbortController().signal,
  };
  return { nibfin, host, writes };
}

const container = (stage: string, k: number, extra: Partial<FakeContainer> = {}): FakeContainer => ({
  id: String(k).repeat(64),
  repo: 'o/exec',
  issue: N,
  job: jobId(k),
  stage,
  startedAt: Date.now(),
  ...extra,
});

test('idle slots on scripted pass the precondition', async () => {
  await localRunnerPrecondition(eHost().host);
});

test('slots on another provider or that stay busy fail the precondition, naming nibfin-host as status reports it', async () => {
  await rejects(
    localRunnerPrecondition(eHost({ claude: 2 }).host),
    /^Error: precondition: fixture E needs every Runner slot idle on scripted: run state: the Runner slots are 2 claude, not 2 scripted; .*; nothing was created and nothing is asserted about the product$/,
  );
  const busy = eHost();
  busy.nibfin.busy = { scripted: 1 };
  await rejects(localRunnerPrecondition(busy.host), /^Error: precondition: .*busy: 1 of 2 scripted.*; nothing was created/);
});

test('after an earlier recorded Runner change, the precondition fails as run state naming it', async () => {
  const lost = eHost({ scripted: 1 });
  recordRunnerEvent(lost.host.github, { kind: 'lost', text: 'claude-2 was removed in runner-remove' });
  await rejects(localRunnerPrecondition(lost.host), (error: Error) => {
    match(error.message, /^run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded/);
    match(error.message, /claude-2 was removed in runner-remove; .*this scenario's precondition: precondition: fixture E needs/);
    return true;
  });
});

test("E's job starts with its first agent-stage container: route and other Issues' containers are ignored", async () => {
  const since = Date.now() - 60_000;
  let reads = 0;
  const h = eHost({ scripted: 2 }, (nibfin) => {
    reads++;
    if (reads === 1) nibfin.containers.push(container('route', 1, { endedAt: Date.now() }));
    if (reads === 2) nibfin.containers.push(container('shape', 2, { issue: 70 }));
    if (reads === 3) nibfin.containers.push(container('shape', 3, { provider: 'scripted' }));
  });
  const start = await waitForEStart(h.host, N, since);
  equal(start.job, jobId(3));
  equal(reads, 3);
});

test("a job of E that never starts fails R9.23 naming the containers seen and E's jobs", async () => {
  const h = eHost();
  h.nibfin.containers.push(container('route', 1, { endedAt: Date.now(), exitCode: 0 }));
  h.nibfin.jobs = [
    { id: jobId(4), repo: 'o/exec', issue: N, stage: 'shape', state: 'held', code: 'TOOL_INSTALL_FAILED', startedAt: '2026-12-01T10:00:00Z' },
  ];
  await rejects(waitForEStart(h.host, N, Date.now() - 60_000, 10_000), (error: Error) => {
    match(error.message, /^R9\.23: expected a local Nibfin Job container for fixture E \(#7\) with an agent stage to start; observed no container of #7/);
    match(error.message, /route container 111111111111 of o\/exec#7 .* ended .* with exit code 0/);
    match(error.message, /E's jobs: shape job [0-9a-f-]+ of o\/exec#7: held with TOOL_INSTALL_FAILED/);
    return true;
  });
});

test('cleaning up after an early failure pauses E and waits until its container ended and no job of it is listed', async () => {
  let reads = 0;
  const h = eHost({ scripted: 2 }, (nibfin) => {
    reads++;
    if (reads === 2) (nibfin.containers[0] as FakeContainer).endedAt = Date.now();
    if (reads === 3) nibfin.jobs = [];
  });
  h.nibfin.containers = [container('shape', 1)];
  h.nibfin.jobs = [{ id: jobId(1), repo: 'o/exec', issue: N, stage: 'shape', provider: 'scripted', state: 'running', startedAt: '2026-12-01T10:00:00Z' }];
  const since = Date.now() - 60_000;
  await settleE(h.host, { number: N }, since);
  equal(reads, 3);
  deepEqual(h.writes, ['POST /repos/o/exec/issues/7/labels']);
  // A second run finds pause on E and its job ended: nothing is written again.
  await settleE(h.host, { number: N }, since);
  equal(h.writes.length, 1);
});

test('a job of E that outlives the clean-up bound is named with its container and nibfin-host', async () => {
  const h = eHost();
  h.nibfin.containers = [container('shape', 1)];
  await rejects(
    settleE(h.host, { number: N }, Date.now() - 60_000, 30_000),
    /timed out after 30 s waiting for every job of fixture E \(#7\) to end; last read: containers without an end: shape container 111111111111 of o\/exec#7 .*; nibfin-host desk-1a2b3c4d/,
  );
});
