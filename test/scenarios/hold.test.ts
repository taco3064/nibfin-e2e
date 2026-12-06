import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub } from '../../src/host/github.ts';
import { earlyEnd, finishHold, readHoldJob, removeHold, startHold } from '../../scenarios/lib/hold.ts';
import type { Hold } from '../../scenarios/lib/hold.ts';
import { EXEC, setup } from './kit.ts';
import { eventLine, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

type Harness = ReturnType<typeof setup>;

/** The fixture Issues of the fake, oldest first. */
const issues = (h: Harness) => h.repo(EXEC).issues;

/** Runs `fn` with the number of sleeps so far each time the code under test sleeps. */
function onSleep(h: Harness, fn: (n: number) => void) {
  const sleep = h.kit.sleep;
  let n = 0;
  h.kit.sleep = async (ms) => {
    await sleep(ms);
    fn(++n);
  };
}

/** nibfin-host starts the Shape job of the newest Issue: listed as running, with its container. */
function startShape(h: Harness): FakeContainer {
  const issue = issues(h).at(-1)?.number as number;
  const c: FakeContainer = { id: 'shape1', repo: EXEC, issue, job: jobId(2), stage: 'shape', provider: 'scripted', startedAt: h.kit.now() };
  h.nibfin.containers.push(c);
  h.nibfin.jobs = [{ id: c.job, repo: EXEC, issue, stage: 'shape', provider: 'scripted', state: 'running', startedAt: new Date(c.startedAt).toISOString() }];
  return c;
}

/** A hold of 120 s that is running, and its container. */
async function held(): Promise<{ h: Harness; hold: Hold; c: FakeContainer }> {
  const h = setup();
  let c: FakeContainer | undefined;
  onSleep(h, (n) => {
    if (n === 1) c = startShape(h);
  });
  const hold = await startHold(h.kit, EXEC, 120);
  return { h, hold, c: c as FakeContainer };
}

test('a hold is refused before any write when a Runner slot is not on scripted', async () => {
  const h = setup({ provider: 'claude' });
  await rejects(startHold(h.kit, EXEC, 120), /^Error: the hold fixture needs every Runner slot on scripted: nibfin-host desk-1a2b3c4d: .*claude/);
  deepEqual(issues(h), []);
  deepEqual(h.fake.writes, []);
  const none = setup({ runners: 0 });
  await rejects(startHold(none.kit, EXEC, 120), /needs every Runner slot on scripted/);
  deepEqual(none.fake.writes, []);
});

test('a hold is a fixture Issue whose scripted Shape delays, paused once its Shape job and container run', async () => {
  const h = setup();
  let body = '';
  h.kit.github = createGitHub(() => 'tok', async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/issues')) body = String(init.body);
    return h.fake.fetch(url, init);
  });
  let pausedEarly: boolean | undefined;
  onSleep(h, (n) => {
    const issue = issues(h)[0];
    // The route job of the Issue runs first and is not the hold.
    if (n === 1)
      h.nibfin.jobs = [{ id: jobId(1), repo: EXEC, issue: issue?.number, stage: 'route', state: 'running', startedAt: '1970-01-01T00:00:05Z' }];
    if (n !== 2) return;
    pausedEarly = issue?.labels?.includes('pause');
    startShape(h);
  });
  const hold = await startHold(h.kit, EXEC, 120);
  const issue = issues(h)[0];
  deepEqual(hold, {
    repo: EXEC, issue: issue?.number, jobId: jobId(2), container: 'shape1', host: 'desk-1a2b3c4d',
    startedAt: '1970-01-01T00:00:10.000Z', seconds: 120, pausedAt: '1970-01-01T00:00:10.000Z',
  });
  equal(pausedEarly, false);
  ok(issue?.labels?.includes('pause'));
  equal(issue?.state, 'open');
  match((JSON.parse(body) as { body: string }).body, /"shape-author": ?\{\s*"delay": ?120/);
  ok(!h.fake.writes.some((w) => /\/(contents|git|rulesets|actions)\//.test(w)));
});

test('a hold whose job never starts, or ends at once, closes its Issue and names what was last read', async () => {
  const h = setup();
  await rejects(
    startHold(h.kit, EXEC, 120),
    /^Error: timed out after 600 s waiting for the Shape job of the hold o\/exec#\d+ to start; last read: nibfin-host desk-1a2b3c4d: /,
  );
  equal(issues(h)[0]?.state, 'closed');

  const dies = setup();
  onSleep(dies, (n) => {
    if (n === 1) Object.assign(startShape(dies), { endedAt: dies.kit.now(), exitCode: 1 });
  });
  await rejects(startHold(dies.kit, EXEC, 120), /^Error: the hold job \S+ of o\/exec#\d+ ended at once with exit code 1; last read: /);
  equal(issues(dies)[0]?.state, 'closed');
});

test("the hold's job is in_progress while its container runs and completed with the end of its died event", async () => {
  const { h, hold, c } = await held();
  const running = { status: 'in_progress', conclusion: null, startedAt: hold.startedAt, completedAt: null };
  deepEqual(await readHoldJob(h.kit, hold), running);
  c.endedAt = 125_000;
  deepEqual(await readHoldJob(h.kit, hold), {
    status: 'completed', conclusion: 'success', startedAt: hold.startedAt, completedAt: '1970-01-01T00:02:05.000Z',
  });
  h.nibfin.containers = [];
  await rejects(
    readHoldJob(h.kit, hold),
    /^Error: the hold job \S+ of o\/exec#\d+ on desk-1a2b3c4d: podman ps does not list its container shape1 and podman events has no died event of it$/,
  );
});

test('finishHold waits for the died event: exit code 0 in either Podman form is success, any other is named', async () => {
  // Podman 4.9.3 leaves the key out when the exit code is 0; 5.x and 6.x print it.
  for (const [code, extra, want] of [
    [0, {}, 'success'],
    [0, { ContainerExitCode: 0 }, 'success'],
    [137, {}, 'exit code 137'],
  ] as const) {
    const { h, hold, c } = await held();
    onSleep(h, (n) => {
      if (n === 3) Object.assign(c, { endedAt: h.kit.now(), exitCode: code });
    });
    const exec = h.kit.exec;
    h.kit.exec = async (argv, o) =>
      argv[1] === 'events' && c.endedAt !== undefined
        ? { code: 0, stdout: [eventLine('start', c), eventLine('died', c, extra)].join('\n'), stderr: '' }
        : exec(argv, o);
    // The records are of no use after the last Runner is gone, so the end has to come from Podman alone.
    h.nibfin.statusError = { code: 'host_missing', message: 'this machine has no nibfin-host yet' };
    equal(await finishHold(h.kit, hold), want);
  }
});

test('finishHold without a died event times out naming the job, the host and the container', async () => {
  const { h, hold } = await held();
  await rejects(
    finishHold(h.kit, hold),
    /^Error: timed out after 720 s waiting for the hold job \S+ of o\/exec#\d+ on desk-1a2b3c4d to end \(a died event of its container shape1\)$/,
  );
});

test('removing a hold closes its Issue, and repeating it changes nothing', async () => {
  const { h, hold } = await held();
  await removeHold(h.kit, hold);
  equal(issues(h)[0]?.state, 'closed');
  const before = structuredClone(issues(h));
  await removeHold(h.kit, hold);
  deepEqual(issues(h), before);
});

test('a hold that ended before its scripted delay is described with its durations and pause time', () => {
  const hold: Hold = {
    repo: EXEC, issue: 5, jobId: 'job-1', container: 'c', host: 'nibfin-host-1',
    startedAt: '2026-12-06T02:00:00.000Z', seconds: 300, pausedAt: '2026-12-06T02:00:01.000Z',
  };
  const job = { status: 'completed' as const, conclusion: 'success', startedAt: hold.startedAt, completedAt: '2026-12-06T02:00:03.000Z' };
  const early = earlyEnd(hold, job);
  match(String(early), /started at 2026-12-06T02:00:00\.000Z and ended \(success\) at 2026-12-06T02:00:03\.000Z, so it ran 3 s of its scripted 300 s; pause was added at 2026-12-06T02:00:01\.000Z/);
  equal(earlyEnd(hold, { ...job, completedAt: '2026-12-06T02:05:00.000Z' }), undefined);
  equal(earlyEnd(hold, { ...job, completedAt: '2026-12-06T02:05:30.000Z' }), undefined);
  equal(earlyEnd(hold, { ...job, completedAt: null }), undefined);
  equal(earlyEnd(hold, { status: 'in_progress', conclusion: null, startedAt: hold.startedAt, completedAt: null }), undefined);
});
