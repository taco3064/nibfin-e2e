// The text runner-add-setup gives of the work left on the owner's Worker.
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { heldForOfflineHosts, heldWork, leftoverWork, workerWork } from '../../scenarios/management/automatic-idle.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';

const URL_ = 'https://nibfin.test.workers.dev';
const queue = (queued: number, running: number) => ({ queued, running, hostsOnline: 1, hostsTotal: 1 });
const entry = (more: Record<string, unknown>) => ({ url: URL_, owner: 'o', queue: queue(0, 0), repos: [], ...more });

function work(...workers: Record<string, unknown>[]): string {
  const stdout = JSON.stringify({ host: {}, nibfin: { path: 'worker', host: 'present', workers } });
  return workerWork({ stdout, status: parseHostStatus(stdout) }, 'O');
}

test('each listed job is named with its state, stage, Issue or commit, host and waiting reason', () => {
  const jobs = [
    { repo: 'o/exec', issue: 3, stage: 'deliver', state: 'running', host: 'desk' },
    { repo: 'o/peer', sha: 'abc123', stage: 'cd', state: 'queued', waiting: 'no_free_slot' },
    { repo: 'o/peer', stage: 'verify', state: 'queued', waiting: 'host_offline' },
  ];
  equal(
    work(entry({ queue: queue(2, 1), jobs })),
    'the Worker of O counts 2 queued and 1 running job(s); listed: running deliver job of o/exec#3, on desk; ' +
      'queued cd job of o/peer at commit abc123, waiting "no_free_slot"; queued verify job of o/peer, waiting "host_offline"',
  );
});

test('a list that is missing or incomplete is said to be so, with the error status gave', () => {
  equal(
    work(entry({ queue: queue(1, 1) })),
    'the Worker of O counts 1 queued and 1 running job(s); status gives no job list (no jobs field)',
  );
  match(work(entry({ jobs: {} })), /; status gives no job list: its jobs field is not a list but of type object$/);
  match(work(entry({ queue: queue(1, 0), jobs: [] })), /; listed: no job; the list names 0 of the 1 counted job\(s\)$/);
  match(
    work(entry({ queue: queue(1, 0), jobs: [{}], jobsError: { code: 'invalid_jobs', message: '1 left out' } })),
    /; listed: no job; 1 item\(s\) of the job list name no Repository and stage; status left entries out of the list: invalid_jobs: 1 left out; the list names 0 of the 1 counted job\(s\)$/,
  );
  equal(
    work(entry({ queue: undefined, queueError: { code: 'http_502', message: 'bad gateway' }, statusError: { code: 'timeout', message: 'no answer' }, jobs: [{ repo: 'o/exec', issue: 1, stage: 'shape' }] })),
    'the counts of the Worker of O are not known: http_502: bad gateway; status reports timeout: no answer; listed: shape job of o/exec#1',
  );
});

test('the entry of the owner is read, not another installation of the same Worker', () => {
  const other = entry({ owner: 'other', queue: queue(1, 0), jobs: [{ repo: 'other/x', issue: 9, stage: 'shape' }] });
  match(work(other, entry({ queue: queue(1, 0), jobs: [{ repo: 'o/exec', issue: 1, stage: 'shape' }] })), /; listed: shape job of o\/exec#1$/);
  equal(work(other), 'status lists no Worker of O, so its jobs are not known');
});

test('without an entry of the owner, the errors of the entries that name no owner are quoted, not their jobs', () => {
  const keys = { code: 'podman_failed', message: 'connection keys unreadable' };
  const unkeyed = entry({ owner: undefined, queue: undefined, queueError: keys, statusError: keys, reposError: keys });
  equal(
    work(unkeyed),
    `status lists no Worker of O, so its jobs are not known; the Worker entry ${URL_} names no owner and reports podman_failed: connection keys unreadable`,
  );
  const unlisted = entry({
    owner: undefined,
    queue: queue(1, 0),
    jobs: [{ repo: 'other/x', issue: 9, stage: 'shape' }],
    reposError: { code: 'github_unreachable', message: 'installations could not be listed' },
  });
  equal(
    work(entry({ owner: 'other', reposError: { code: 'not_read', message: 'of another owner' } }), unlisted),
    `status lists no Worker of O, so its jobs are not known; the Worker entry ${URL_} names no owner and reports github_unreachable: installations could not be listed`,
  );
});

const HELD = { repo: 'o/exec', issue: 3, stage: 'shape', state: 'running', host: 'gone', online: false, waiting: 'HOST_OFFLINE' };
const BEHIND = { repo: 'O/Exec', issue: 3, stage: 'route', state: 'queued', waiting: 'earlier_job' };

function held(jobs: unknown, queued: number, running: number, more: Record<string, unknown> = {}, host: unknown = { installed: true, name: 'desk', slots: [], jobs: [] }) {
  const workers = [entry({ queue: queue(queued, running), jobs, ...more })];
  const stdout = JSON.stringify({ host: { nibfinHost: host }, nibfin: { path: 'worker', host: 'present', workers } });
  return heldForOfflineHosts({ stdout, status: parseHostStatus(stdout) }, 'O');
}

test('a Worker whose only work is held for another, offline host is told apart, with the jobs behind it', () => {
  equal(held([HELD], 0, 1)?.length, 1);
  const both = held([HELD, BEHIND], 1, 1);
  equal(both?.length, 2);
  const text = heldWork(both ?? [], 'o');
  match(text, /: running shape job of o\/exec#3, on gone, waiting "HOST_OFFLINE"; queued route job of O\/Exec#3, waiting "earlier_job"; /);
  match(text, /R4\.23; offlineRequeueMinutes, default 60 minutes, R7\.14/);
  // A commit's job and a verification line's job have no Issue.
  const commit = { ...HELD, issue: undefined, sha: 'abc' };
  equal(held([commit, { ...BEHIND, issue: undefined, sha: 'abc' }], 1, 1)?.length, 2);
  const line = { ...HELD, issue: undefined, stage: 'verify' };
  equal(held([line, { ...BEHIND, issue: undefined, stage: 'verify' }], 1, 1)?.length, 2);
  equal(held([commit, { ...BEHIND, issue: undefined, sha: 'def' }], 1, 1), undefined);
});

test('any other work, alone or beside held jobs, is left to the bounded wait', () => {
  const beside = (job: Record<string, unknown>) => held([HELD, job], job.state === 'queued' ? 1 : 0, job.state === 'queued' ? 1 : 2);
  const running = { repo: 'o/peer', issue: 1, stage: 'deliver', state: 'running' };
  equal(beside({ ...running, host: 'desk', online: true }), undefined);
  equal(beside({ ...running, host: 'desk', online: false, waiting: 'HOST_OFFLINE' }), undefined);
  equal(beside({ ...running, host: 'other', online: true }), undefined);
  // An older gh-nibfin prints neither `online` nor `waiting`.
  equal(beside({ ...running, host: 'other' }), undefined);
  equal(beside({ repo: 'o/peer', issue: 1, stage: 'shape', state: 'queued', waiting: 'NO_FREE_SLOT' }), undefined);
  equal(beside({ ...BEHIND, issue: 4 }), undefined);
  equal(beside({ ...BEHIND, repo: 'o/peer' }), undefined);
  // EARLIER_JOB behind a job that is not held.
  equal(held([{ ...running, host: 'other', online: true }, { ...BEHIND, repo: 'o/peer', issue: 1 }], 1, 1), undefined);
  equal(held([BEHIND], 1, 0), undefined);
});

test('jobs the caller does not count are left out, after the list was checked against the counts', () => {
  const own = { repo: 'o/peer', issue: 5, stage: 'shape', state: 'running', host: 'desk', online: true };
  const uncounted = (j: { repo: string; issue?: number }) => j.repo === 'o/peer' && j.issue === 5;
  const read = (jobs: unknown[], running: number) => {
    const workers = [entry({ queue: queue(0, running), jobs })];
    const stdout = JSON.stringify({ host: { nibfinHost: { installed: true, name: 'desk', slots: [], jobs: [] } }, nibfin: { path: 'worker', host: 'present', workers } });
    return heldForOfflineHosts({ stdout, status: parseHostStatus(stdout) }, 'o', uncounted);
  };
  equal(held([HELD, own], 0, 2), undefined);
  deepEqual(read([HELD, own], 2)?.map((j) => j.issue), [3]);
  equal(read([own], 1), undefined);
  // The uncounted job does not stand in for one the list lacks.
  equal(read([HELD, own], 3), undefined);
});

test('a missing or incomplete job list, or unknown counts or host name, never ends the wait', () => {
  equal(held(undefined, 0, 1), undefined);
  equal(held({}, 0, 1), undefined);
  equal(held([], 0, 0), undefined);
  equal(held([HELD], 0, 1, { jobsError: { code: 'invalid_jobs', message: '1 left out' } }), undefined);
  equal(held([HELD, {}], 0, 1), undefined);
  equal(held([HELD], 1, 1), undefined);
  equal(held([HELD], 0, 1, { queue: undefined, queueError: { code: 'http_502', message: 'bad gateway' } }), undefined);
  equal(held([HELD], 0, 1, {}, { installed: true, slots: [], jobs: [] }), undefined);
});

const GONE_JOB = { id: 'j9', repo: 'o/peer', issue: 9, stage: 'deliver', state: 'held', startedAt: '2026-11-30T03:00:00Z' };
const GONE = { repo: 'O/Peer', issue: 9, stage: 'deliver', state: 'running', host: 'desk', online: true };
const AFTER_GONE = { repo: 'o/peer', issue: 9, stage: 'route', state: 'queued', waiting: 'EARLIER_JOB' };

function leftover(jobs: unknown, queued: number, running: number, more: Record<string, unknown> = {}, host: unknown = { installed: true, name: 'desk', slots: [], jobs: [] }) {
  const workers = [entry({ queue: queue(queued, running), jobs, ...more })];
  const stdout = JSON.stringify({ host: { nibfinHost: host }, nibfin: { path: 'worker', host: 'present', workers } });
  return leftoverWork({ stdout, status: parseHostStatus(stdout) }, 'O', [GONE_JOB])?.map((l) => l.why);
}

test('each kind of work that cannot run on this station is left out with its reason, alone or together', () => {
  deepEqual(leftover([HELD], 0, 1), ['offline']);
  deepEqual(leftover([HELD, BEHIND], 1, 1), ['offline', 'offline']);
  deepEqual(leftover([GONE], 0, 1), ['deleted']);
  deepEqual(leftover([GONE, AFTER_GONE], 1, 1), ['deleted', 'deleted']);
  deepEqual(leftover([AFTER_GONE, HELD, GONE, BEHIND], 2, 2), ['deleted', 'offline', 'deleted', 'offline']);
});

test('one job that can still run, beside leftover work, leaves nothing out', () => {
  const others = [
    { repo: 'o/exec', issue: 1, stage: 'deliver', state: 'running', host: 'other', online: true },
    { repo: 'o/exec', issue: 1, stage: 'deliver', state: 'running', host: 'desk', online: true },
    // Another stage than the held job's, and the same job on another online host.
    { ...GONE, stage: 'shape' },
    { ...GONE, host: 'other' },
    { repo: 'o/exec', issue: 1, stage: 'shape', state: 'queued', waiting: 'NO_FREE_SLOT' },
    { ...AFTER_GONE, issue: 8 },
  ];
  for (const job of others) {
    const queued = job.state === 'queued' ? 1 : 0;
    equal(leftover([HELD, job], queued, 2 - queued), undefined, JSON.stringify(job));
  }
});

test('a missing or incomplete list, or unknown counts or host name, is never taken as nothing left', () => {
  equal(leftover(undefined, 0, 1), undefined);
  equal(leftover({}, 0, 1), undefined);
  equal(leftover([], 0, 0), undefined);
  equal(leftover([], 0, 1), undefined);
  equal(leftover([HELD], 0, 1, { jobsError: { code: 'invalid_jobs', message: '1 left out' } }), undefined);
  equal(leftover([HELD, {}], 0, 1), undefined);
  equal(leftover([HELD], 1, 1), undefined);
  equal(leftover([HELD], 0, 1, { queue: undefined, queueError: { code: 'http_502', message: 'bad gateway' } }), undefined);
  equal(leftover([HELD], 0, 1, {}, { installed: true, slots: [], jobs: [] }), undefined);
});
