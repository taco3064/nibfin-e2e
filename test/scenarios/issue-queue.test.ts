// What the Worker's job list says about some Issues: their own queued and running work, whether the
// list can rule such work out, and the text a wait's reason gives.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { readIssueJobs } from '../../scenarios/lib/issue-jobs.ts';
import { issueQueue, sandboxNames } from '../../scenarios/lib/issue-queue.ts';
import { jobsHost } from './fake.ts';
import type { HostShows } from './fake.ts';
import { jobId } from './nibfin-host.ts';

const SANDBOXES = { execution: 'o/exec', peer: 'o/peer' };
const FIXTURES = [{ repo: 'o/exec', n: 6 }];
const entry = (more: Record<string, unknown>) => ({ repo: 'o/exec', issue: 6, stage: 'shape', state: 'queued', ...more });
const counting = (running: number, queued: number, jobs?: unknown, more: Record<string, unknown> = {}): HostShows => ({
  worker: {
    queue: { queued, running, hostsOnline: 1, hostsTotal: 2 },
    ...(jobs === undefined ? {} : { jobs }),
    ...more,
  },
});

async function judge(shows: HostShows) {
  const read = await readIssueJobs(jobsHost(() => shows), ['o/exec', 'o/peer'], 0);
  return issueQueue(read, FIXTURES, sandboxNames(SANDBOXES));
}

test("other Issues', commits' and Repositories' work is not the fixtures' own, also behind an offline host", async () => {
  const got = await judge(
    counting(1, 3, [
      entry({ issue: 7, state: 'running', host: 'gone', online: false, waiting: 'HOST_OFFLINE' }),
      entry({ issue: 7, stage: 'route', waiting: 'EARLIER_JOB' }),
      { repo: 'o/exec', sha: 'abc', stage: 'cd', state: 'queued' },
      entry({ repo: 'o/peer', waiting: 'NO_FREE_SLOT' }),
    ]),
  );
  deepEqual([got.own, got.unknown], [[], undefined]);
  match(got.text, /beyond those nibfin-host runs or holds: none listed; the Worker's other work: running shape job of o\/exec#7, on gone, waiting "HOST_OFFLINE"; /);
});

test("the fixtures' queued work and work running on another host are their own, without case", async () => {
  const got = await judge(
    counting(1, 1, [
      entry({ repo: 'O/Exec', waiting: 'NO_FREE_SLOT' }),
      entry({ stage: 'deliver', state: 'running', host: 'other' }),
    ]),
  );
  deepEqual([got.own.length, got.unknown], [2, undefined]);
  match(got.text, /runs or holds: queued shape job of O\/Exec#6, waiting "NO_FREE_SLOT"; running deliver job of o\/exec#6, on other; the Worker's other work: none listed$/);
});

test('a running entry for a job this host runs or holds is left to the jobs read, a queued one never', async () => {
  const local: HostShows = {
    jobs: [{ id: jobId(1), repo: 'o/exec', issue: 6, stage: 'shape', provider: 'scripted', state: 'held', code: 'LINK_DOWN', startedAt: '2026-11-26T10:00:00Z' }],
  };
  const shows = (jobs: object[], queued: number, running: number) => ({ ...counting(running, queued, jobs), ...local });
  deepEqual((await judge(shows([entry({ state: 'running', host: 'desk-1' })], 0, 1))).own, []);
  equal((await judge(shows([entry({ host: 'desk-1' })], 1, 0))).own.length, 1);
  equal((await judge(shows([entry({ state: 'running', host: 'other' })], 0, 1))).own.length, 1);
});

test('a list that cannot rule out work of the fixtures is unknown, never empty', async () => {
  const unknown = async (shows: HostShows) => (await judge(shows)).unknown ?? '';
  equal(await unknown(counting(0, 0)), '');
  match(await unknown(counting(0, 1)), /^the Worker counts 1 queued and 0 running job\(s\), but status gives no job list$/);
  match(await unknown(counting(0, 1, 'soon')), /the jobs field of status is not a list but of type string$/);
  match(
    await unknown(counting(1, 1, [entry({ issue: 7 })], { jobsError: { code: 'INVALID_ITEMS', message: '1 invalid' } })),
    /^the job list names 1 of the 2 job\(s\), as the Worker counts 1 queued and 1 running job\(s\); status left entries out of the list: INVALID_ITEMS: 1 invalid$/,
  );
  match(await unknown(counting(0, 0, [{ state: 'queued' }])), /1 item\(s\) of the job list name no Repository and stage/);
  // A diagnostic about something else does not make a whole list incomplete.
  equal(await unknown(counting(0, 1, [entry({ issue: 7 })], { jobsError: { code: 'INVALID_ITEMS', message: 'settings' } })), '');
  const unread = await judge({ worker: { queue: undefined, queueError: { code: 'worker_unreachable', message: 'timed out' } } });
  match(unread.unknown ?? '', /^the queue of the Nibfin Worker \S+ could not be read: worker_unreachable: timed out$/);
  match(unread.text, /could not be read: the queue of the Nibfin Worker/);
});

test('the texts name no Repository but the sandboxes, while the judgement reads the real names', async () => {
  const got = await judge(
    counting(0, 2, [entry({ repo: 'o/private' }), entry({ repo: 'else/secret', issue: 2 })], {
      queueError: undefined,
    }),
  );
  deepEqual(got.own, []);
  ok(!/o\/private|else\/secret/.test(got.text), got.text);
  match(got.text, /job of <owner>\/another-repository#6; queued shape job of <owner>\/another-repository#2$/);
});
