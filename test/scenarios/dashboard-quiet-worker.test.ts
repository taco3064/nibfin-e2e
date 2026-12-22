// The Worker part of dashboard-updates' quiet-sandbox check: how remaining work is named, when the
// wait for it ends early, and how an unreadable or incomplete job list is judged.
import { deepEqual, equal, match } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { assertQuietSandboxes } from '../../scenarios/dashboard/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import { installFastClock } from '../host/fakes.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost, jobId } from './nibfin-host.ts';

let restoreClock: (() => void) | undefined;
beforeEach(() => (restoreClock = installFastClock()));
afterEach(() => restoreClock?.());

const sandboxes = { execution: 'o/exec', peer: 'o/peer' };
const RUNNING = { repo: 'o/exec', issue: 3, stage: 'shape', state: 'running', host: 'other', online: true };
const HELD = { ...RUNNING, host: 'gone', online: false, waiting: 'HOST_OFFLINE' };
const BEHIND = { repo: 'o/exec', issue: 3, stage: 'route', state: 'queued', waiting: 'EARLIER_JOB' };

/** Sets the Worker's list and the counts that agree with it. */
function lists(h: FakeNibfinHost, jobs: Record<string, unknown>[]) {
  h.workerJobs = () => jobs;
  h.queued = jobs.filter((j) => j.state === 'queued').length;
  h.running = jobs.filter((j) => j.state === 'running').length;
}

/** The check against a station and its Worker; `onRead` runs before each read of status, counted from 1. */
async function check(
  change: (h: FakeNibfinHost) => void,
  onRead: (h: FakeNibfinHost, read: number) => void = () => {},
  deleted: number[] = [],
  logs: string[] = [],
) {
  const nibfin = new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2 });
  change(nibfin);
  let reads = 0;
  const github = {
    rest: async (_method: string, path: string) => ({ status: deleted.some((n) => path.endsWith(`/${n}`)) ? 410 : 200, data: {} }),
    list: async () => [],
  } as unknown as GitHub;
  const host = {
    log: (m: string) => void logs.push(m),
    exec: async (argv: string[]) => nibfin.respond(argv) ?? { code: 0, stdout: '', stderr: '' },
    ghNibfin: async (args: string[]) => {
      onRead(nibfin, ++reads);
      return nibfin.ghNibfin(args);
    },
  };
  const said = await assertQuietSandboxes({ github, sandboxes, host }).then(
    () => 'quiet',
    (e: Error) => e.message,
  );
  return { said, reads };
}

const PREFIX =
  'precondition: earlier work in the sandboxes is still active, so local Jobs cannot be attributed; nothing was written and nothing is asserted about the product: ';

test('queued and running jobs that stay are each named with host and waiting reason, after the whole wait', async () => {
  const got = await check((h) => lists(h, [RUNNING, BEHIND]));
  equal(
    got.said,
    `${PREFIX}the Worker of o counts 1 queued and 1 running job(s); listed: running shape job of o/exec#3, on other; ` +
      'queued route job of o/exec#3, waiting "EARLIER_JOB"',
  );
  equal(got.reads > 1, true);
});

test('work that can still end is waited for, a running job alone included', async () => {
  const got = await check((h) => lists(h, [RUNNING]), (h, n) => n === 3 && lists(h, []));
  deepEqual(got, { said: 'quiet', reads: 3 });
});

test('work held for an offline host is not counted, alone or with a job queued behind it, and is logged', async () => {
  for (const jobs of [[HELD], [HELD, BEHIND]]) {
    const logs: string[] = [];
    const got = await check((h) => lists(h, jobs), undefined, [], logs);
    deepEqual(got, { said: 'quiet', reads: 1 });
    const line = logs.find((l) => l.startsWith('not counted for the quiet sandboxes')) ?? '';
    match(line, /running shape job of o\/exec#3, on gone, waiting "HOST_OFFLINE" \(its host is offline, so it cannot run on this station\)/);
    equal(line.includes('queued route job'), jobs.length === 2);
  }
});

test('held work with the other work that stays still fails, naming the other work', async () => {
  const other = { ...RUNNING, repo: 'o/peer', issue: 4 };
  const got = await check((h) => lists(h, [HELD, other]));
  equal(got.reads > 1, true);
  match(got.said, new RegExp(`^${PREFIX}`));
  match(got.said, /listed: running shape job of o\/exec#3, on gone, waiting "HOST_OFFLINE"; running shape job of o\/peer#4, on other/);
});

test('work held for this station itself is waited for', async () => {
  const got = await check((h) => lists(h, [{ ...HELD, host: h.name }]));
  equal(got.reads > 1, true);
  match(got.said, /listed: running shape job of o\/exec#3/);
});

test('held work beside other work is waited for until only the held work is left', async () => {
  const other = { ...RUNNING, repo: 'o/peer', issue: 4 };
  const got = await check((h) => lists(h, [HELD, other]), (h, n) => n === 3 && lists(h, [HELD]));
  deepEqual(got, { said: 'quiet', reads: 3 });
});

test('the other quiet conditions are still reported beside held work', async () => {
  const got = await check((h) => {
    lists(h, [HELD]);
    h.containers = [{ id: 'c'.repeat(64), repo: 'o/peer', issue: 3, job: jobId(3), stage: 'route', startedAt: 0 }];
  });
  match(got.said, new RegExp(`^${PREFIX}Job container c{12} of o/peer is running$`));
});

test('a missing, incomplete or unreadable list is said to be so and never ends the wait early', async () => {
  const cases: [(h: FakeNibfinHost) => void, RegExp][] = [
    [(h) => (h.running = 1), /counts 0 queued and 1 running job\(s\); status gives no job list \(no jobs field\)$/],
    [(h) => (lists(h, [HELD]), (h.queued = 1)), /listed: running shape job of o\/exec#3, on gone, .*; the list names 1 of the 2 counted job\(s\)$/],
    [(h) => (lists(h, [HELD, {}]), (h.queued = 0)), /1 item\(s\) of the job list name no Repository and stage$/],
    [(h) => (h.workerJobs = () => [RUNNING]), /counts 0 queued and 0 running job\(s\); listed: running shape job/],
    [
      (h) => (h.queueError = { code: 'worker_unreachable', message: 'HTTP 502' }),
      /the Worker's queue could not be read: the counts of the Worker of o are not known: worker_unreachable: HTTP 502; /,
    ],
    [(h) => (h.owner = 'someone'), /the Worker's queue could not be read: status lists no Nibfin Worker of o$/],
  ];
  for (const [change, want] of cases) {
    const got = await check(change);
    match(got.said, want);
    equal(got.reads > 1, true);
  }
});

const DELETED = { repo: 'o/peer', issue: 5, stage: 'shape', state: 'running', online: true };
const HELD_HERE = { id: jobId(1), repo: 'o/peer', issue: 5, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: '2026-12-01T10:00:00Z' };

test("the Worker's running entry of a deleted Issue's job on this machine is not counted", async () => {
  const run = (more: Record<string, unknown>[], job: Record<string, unknown> = {}) =>
    check((h) => ((h.jobs = [HELD_HERE]), lists(h, [{ ...DELETED, repo: 'O/Peer', host: h.name, ...job }, ...more])), undefined, [5]);
  deepEqual(await run([]), { said: 'quiet', reads: 1 });
  const beside = await run([HELD]);
  deepEqual(beside, { said: 'quiet', reads: 1 });
  // A job queued behind it is left out too; another stage of the Issue, or an entry on another host still counts.
  deepEqual(await run([{ ...BEHIND, repo: 'o/peer', issue: 5 }]), { said: 'quiet', reads: 1 });
  match((await run([], { stage: 'deliver' })).said, /running deliver job of O\/Peer#5/);
  match((await run([], { host: 'other' })).said, /running shape job of O\/Peer#5, on other$/);
});

test('repositories other than the sandboxes are not named, and do not match by their masked names', async () => {
  const named = await check((h) => lists(h, [{ ...RUNNING, repo: 'o/private' }]));
  match(named.said, /listed: running shape job of <owner>\/another-repository#3, on other$/);
  equal(named.said.includes('private'), false);
  const logs: string[] = [];
  const got = await check((h) => lists(h, [{ ...HELD, repo: 'o/private' }, { ...BEHIND, repo: 'o/private' }]), undefined, [], logs);
  equal(got.said, 'quiet');
  equal(/private/.test(logs.join('\n')), false);
  match(logs.join('\n'), /<owner>\/another-repository#3/);
});
