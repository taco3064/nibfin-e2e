// How issue-closed-run creates its run (Proposal R9.76, R4.64), over the fake nibfin-host and
// GitHub: the Issue is closed while its scripted job runs, the Worker's record of that job decides
// whether the condition was created, and the Issue is opened again with `pause` on it.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub } from '../../src/host/github.ts';
import { closeWhileRunning, HOLD_SECONDS, openAgain, stoppedRecord } from '../../scenarios/dashboard/issue-closed.ts';
import type { StoppedRun } from '../../scenarios/dashboard/issue-closed.ts';
import { EXEC, setup } from './kit.ts';
import { jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

type Harness = ReturnType<typeof setup>;

/** A harness whose nibfin-host starts the Shape job of the hold on the first wait. */
function harness(opts: Parameters<typeof setup>[0] = {}) {
  const h = setup(opts);
  const job: { c?: FakeContainer } = {};
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    await sleep(ms);
    if (job.c) return;
    const issue = h.repo(EXEC).issues.at(-1)?.number;
    if (issue === undefined) return;
    const c: FakeContainer = { id: 'shape1', repo: EXEC, issue, job: jobId(2), stage: 'shape', provider: 'scripted', startedAt: h.kit.now() };
    job.c = c;
    h.nibfin.containers.push(c);
    h.nibfin.logs.set(c.job, 'Round 1: Shape Author\n');
    h.nibfin.jobs = [{ id: c.job, repo: EXEC, issue, stage: 'shape', provider: 'scripted', state: 'running', startedAt: new Date(c.startedAt).toISOString() }];
  };
  return { h, job };
}

const deferred: (() => Promise<unknown>)[] = [];
const defer = (cleanup: () => Promise<unknown>) => void deferred.push(cleanup);
const issueOf = (h: Harness) => h.repo(EXEC).issues.at(-1);

/** Ends the job and gives the Worker a record of it with `result`. */
function finish(h: Harness, c: FakeContainer, result: string | undefined) {
  c.endedAt = h.kit.now();
  c.exitCode = 0;
  h.nibfin.jobs = [];
  if (result !== undefined)
    h.nibfin.records = [
      { repo: EXEC, issue: c.issue, stage: 'shape', host: h.nibfin.name, startedAt: new Date(c.startedAt).toISOString(), endedAt: new Date(c.endedAt).toISOString(), result },
    ];
}

async function created(): Promise<{ h: Harness; c: FakeContainer; run: StoppedRun }> {
  const { h, job } = harness();
  const run = await closeWhileRunning(h.kit, EXEC, defer);
  return { h, c: job.c as FakeContainer, run };
}

test('the Issue is closed while its scripted job runs, and its close is deferred too', async () => {
  deferred.length = 0;
  const { h, run } = await created();
  equal(run.hold.seconds, HOLD_SECONDS);
  equal(issueOf(h)?.state, 'closed');
  ok(issueOf(h)?.labels?.includes('pause'));
  equal(run.closedAt, new Date(h.kit.now()).toISOString());
  equal(deferred.length, 1);
  await deferred[0]?.();
  equal(issueOf(h)?.state, 'closed');
});

test('a job that no longer ran after the close did not create the condition', async () => {
  const { h, job } = harness();
  const fetch = h.fake.fetch;
  h.kit.github = createGitHub(() => 'tok', async (url, init) => {
    const reply = await fetch(url, init);
    if (init?.method === 'PATCH' && job.c) finish(h, job.c, undefined);
    return reply;
  });
  await rejects(
    closeWhileRunning(h.kit, EXEC, defer),
    /no longer ran after its Issue was closed at \S+ \(harness clock\): it ended \(success\) at /,
  );
});

test('a slot that is not on scripted is refused before any write', async () => {
  const h = setup({ provider: 'claude' });
  await rejects(closeWhileRunning(h.kit, EXEC, defer), /needs every Runner slot on scripted/);
  deepEqual(h.fake.writes, []);
});

test('a record of ISSUE_CLOSED for the job creates the condition', async () => {
  const { h, c, run } = await created();
  finish(h, c, 'ISSUE_CLOSED');
  const record = await stoppedRecord(h.kit, run);
  equal(record.result, 'ISSUE_CLOSED');
  equal(record.issue, run.hold.issue);
});

test('a record with another result, or none, names what was read and gives no record', async () => {
  const other = await created();
  finish(other.h, other.c, 'success');
  await rejects(
    stoppedRecord(other.h.kit, other.run),
    /recorded the Shape job \S+ of o\/exec#\d+ as success, not ISSUE_CLOSED; its Issue was closed at \S+ \(harness clock\) and the job ended at /,
  );
  const none = await created();
  finish(none.h, none.c, undefined);
  await rejects(stoppedRecord(none.h.kit, none.run), (error: Error) => {
    match(error.message, /^timed out after 300 s waiting for the Worker's record of the Shape job /);
    match(error.message, /its Issue was closed at /);
    return true;
  });
});

test('the Issue is opened again with pause, and repeating that changes nothing', async () => {
  const { h, run } = await created();
  const issue = issueOf(h);
  if (issue) issue.labels = issue.labels?.filter((l) => l !== 'pause');
  await openAgain(h.kit, EXEC, run.hold.issue);
  equal(issueOf(h)?.state, 'open');
  ok(issueOf(h)?.labels?.includes('pause'));
  const before = structuredClone(h.repo(EXEC).issues);
  await openAgain(h.kit, EXEC, run.hold.issue);
  deepEqual(h.repo(EXEC).issues, before);
});
