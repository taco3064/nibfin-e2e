// Joining the Worker's records, nibfin-host's jobs and Podman's event log, and reading host logs.
import { deepEqual, equal, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContainer } from '../../scenarios/lib/containers.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { describeJob, issueJobs, readFinishedJobs, readHostLog, readIssueJobs } from '../../scenarios/lib/issue-jobs.ts';
import { EXEC, PEER, setup } from './kit.ts';
import { WORKER, jobId } from './nibfin-host.ts';
import type { FakeRecord } from './nibfin-host.ts';

const T0 = Date.parse('2026-12-01T10:00:00Z');
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

/** A record whose times are seconds after T0, wider than its container's as nibfin-host's own steps count too. */
const record = (stage: string, from: number, to: number, extra: Partial<FakeRecord> = {}): FakeRecord => ({
  repo: EXEC, issue: 7, stage, host: 'desk-1a2b3c4d', startedAt: iso(from), endedAt: iso(to), result: 'success', ...extra,
});
const container = (n: number, stage: string, from: number, to?: number, extra: Partial<JobContainer> = {}): JobContainer => ({
  container: `c${n}`, repo: EXEC, issue: 7, job: jobId(n), stage, provider: 'scripted', startedAt: T0 + from * 1000,
  ...(to === undefined ? {} : { endedAt: T0 + to * 1000, exitCode: 0 }),
  ...extra,
});

/** The jobs a host with these records, containers and listed jobs shows. */
function joined(records: FakeRecord[], history: JobContainer[], jobs: ReturnType<typeof setup>['nibfin']['jobs'] = []) {
  const h = setup();
  h.nibfin.records = records;
  h.nibfin.jobs = jobs;
  return issueJobs(parseHostStatus(JSON.stringify(h.nibfin.status())), history, 'o');
}

test('each of two runs of one stage gets the job id of the container that ran in its time', () => {
  const got = joined(
    [record('shape', 100, 160), record('shape', 0, 60, { result: 'JOB_FAILED' })],
    [container(2, 'shape', 110, 150), container(1, 'shape', 10, 50, { exitCode: 1 })],
  );
  deepEqual(got, [
    { repo: EXEC, issue: 7, stage: 'shape', state: 'done', host: 'desk-1a2b3c4d', startedAt: iso(0), endedAt: iso(60), result: 'JOB_FAILED', id: jobId(1), provider: 'scripted', exitCode: 1 },
    { repo: EXEC, issue: 7, stage: 'shape', state: 'done', host: 'desk-1a2b3c4d', startedAt: iso(100), endedAt: iso(160), result: 'success', id: jobId(2), provider: 'scripted', exitCode: 0 },
  ]);
});

test('the same Issue number in both sandboxes, and another stage at the same time, are never mixed up', () => {
  const got = joined(
    [record('shape', 0, 60), record('shape', 0, 60, { repo: PEER })],
    [container(1, 'shape', 10, 50, { repo: PEER }), container(2, 'shape', 10, 50), container(3, 'route', 0, 60)],
  );
  deepEqual(got.map((j) => [j.repo, j.id]), [[EXEC, jobId(2)], [PEER, jobId(1)]]);
});

test('a record without a container of its time keeps no job id, provider or exit code; a record of a commit is no job of an Issue', () => {
  const got = joined([record('shape', 0, 60), record('checks', 0, 60, { issue: undefined, sha: 'a'.repeat(40) })], [container(1, 'shape', 500, 600)]);
  deepEqual(got, [{ repo: EXEC, issue: 7, stage: 'shape', state: 'done', host: 'desk-1a2b3c4d', startedAt: iso(0), endedAt: iso(60), result: 'success' }]);
  equal(describeJob(got[0] as never), `shape job (id not known) of o/exec#7: done on desk-1a2b3c4d, started ${iso(0)}, ended ${iso(60)} (success)`);
});

test('a job that is listed and already has a record counts once, as done; the other listed ones run or are held', () => {
  const listed = (n: number, stage: string, from: number, state: string, code?: string) => ({
    id: jobId(n), repo: EXEC, issue: 7, stage, provider: 'scripted', state, startedAt: iso(from), ...(code ? { code } : {}),
  });
  const got = joined(
    [record('shape', 0, 60)],
    [container(1, 'shape', 10, 50), container(3, 'review', 200, 250, { exitCode: 3 })],
    [listed(1, 'shape', 0, 'running'), listed(2, 'deliver', 100, 'running'), listed(3, 'review', 190, 'held', 'RESULT_NOT_SENT')],
  );
  deepEqual(got.map((j) => [j.stage, j.state, j.id, j.code, j.exitCode]), [
    ['shape', 'done', jobId(1), undefined, 0],
    ['deliver', 'running', jobId(2), undefined, undefined],
    ['review', 'held', jobId(3), 'RESULT_NOT_SENT', 3],
  ]);
  equal(describeJob(got[2] as never), `review job ${jobId(3)} of o/exec#7: held with RESULT_NOT_SENT on desk-1a2b3c4d, started ${iso(190)} (exit code 3)`);
});

test('records that could not be read, and a missing Worker, throw with the reason and are never taken for none', async () => {
  const h = setup();
  h.nibfin.statusError = { code: 'worker_unreachable', message: 'timed out' };
  await rejects(
    readIssueJobs(h.kit, [EXEC, PEER], 0),
    new RegExp(`^Error: the job records of the Nibfin Worker ${WORKER} could not be read: worker_unreachable: timed out$`),
  );
  h.nibfin.statusError = undefined;
  const status = parseHostStatus(JSON.stringify(h.nibfin.status()));
  throws(() => issueJobs(status, [], 'someone'), /^Error: gh nibfin status --json lists no Nibfin Worker of someone/);
});

test('a job list nibfin-host did not give in full throws with its error or service state, and is never taken for no running job', async () => {
  const h = setup();
  h.nibfin.install({ scripted: 2 });
  h.nibfin.records = [record('shape', 0, 60)];
  const unread = (why: string) =>
    new RegExp(`^Error: the running and held jobs of nibfin-host desk-1a2b3c4d could not be read from gh nibfin status --json: ${why}$`);
  h.nibfin.error = { code: 'podman_failed', message: 'exit status 125' };
  await rejects(readIssueJobs(h.kit, [EXEC, PEER], 0), unread('it reports podman_failed: exit status 125'));
  h.nibfin.error = undefined;
  h.nibfin.service = 'activating';
  await rejects(readIssueJobs(h.kit, [EXEC, PEER], 0), unread('its service is activating'));
  // The finished jobs come from the Worker's records, which were read.
  deepEqual((await readFinishedJobs(h.kit, [EXEC, PEER], 0)).map((j) => [j.stage, j.state]), [['shape', 'done']]);
  h.nibfin.service = 'active';
  equal((await readIssueJobs(h.kit, [EXEC, PEER], 0)).jobs.length, 1);
});

test('a Worker without a record of the last 24 hours gives no finished job, and the first running or held ones', async () => {
  const h = setup();
  h.nibfin.install({ scripted: 2 });
  const worker = (h.nibfin.status().nibfin as { workers: object[] }).workers[0] as object;
  deepEqual(['records' in worker, 'statusError' in worker], [false, false]);
  const { worker: used, ...read } = await readIssueJobs(h.kit, [EXEC, PEER], 0);
  deepEqual(read, { jobs: [], queued: 0 });
  // The status read comes with the jobs, for the Worker's job list the parsed form does not hold.
  deepEqual([used.owner, used.status.workers.length, JSON.parse(used.stdout).nibfin.workers.length], ['o', 1, 1]);
  h.nibfin.jobs = [
    { id: jobId(1), repo: EXEC, issue: 7, stage: 'shape', provider: 'scripted', state: 'running', startedAt: iso(0) },
    { id: jobId(2), repo: PEER, issue: 8, stage: 'shape', provider: 'scripted', state: 'held', code: 'RESULT_NOT_SENT', startedAt: iso(5) },
  ];
  const { jobs } = await readIssueJobs(h.kit, [EXEC, PEER], 0);
  deepEqual(jobs.map((j) => [j.id, j.state, j.code]), [[jobId(1), 'running', undefined], [jobId(2), 'held', 'RESULT_NOT_SENT']]);
});

test('readIssueJobs reads the status before the containers of each repository, and gives the queue', async () => {
  const h = setup();
  h.nibfin.queued = 2;
  h.nibfin.records = [record('shape', 0, 60)];
  h.nibfin.containers = [{ id: 'c1', repo: EXEC, issue: 7, job: jobId(1), stage: 'shape', startedAt: T0 + 1000, endedAt: T0 + 50_000 }];
  const got = await readIssueJobs(h.kit, [EXEC, PEER], T0);
  deepEqual([got.queued, got.queueError, got.jobs.map((j) => j.id)], [2, undefined, [jobId(1)]]);
  deepEqual(h.calls.map((c) => c.argv[1]), ['nibfin', 'events', 'events']);
});

test("a host log is read from the test owner's nibfin-host by job id only", async () => {
  const h = setup();
  h.nibfin.logs.set(jobId(1), 'line one\n');
  equal(await readHostLog(h.kit, jobId(1)), 'line one\n');
  await rejects(
    readHostLog(h.kit, jobId(2)),
    new RegExp(`^Error: podman exec nibfin-host-1-e2e nibfin host log ${jobId(2)} exited 1: .*no log of job`),
  );
  const before = h.calls.length;
  for (const id of ['--help', '', `${jobId(1)} x`]) await rejects(readHostLog(h.kit, id), /is not a UUID, so its host log is not read$/);
  equal(h.calls.length, before);

  // Of a test profile's set, the container's name ends in the profile.
  await readHostLog({ ...h.kit, profile: 'e2e' }, jobId(1));
  deepEqual(h.calls.at(-1)?.argv.slice(0, 3), ['podman', 'exec', 'nibfin-host-1-e2e']);

  const gone = setup({ respond: (argv) => (argv[1] === 'exec' ? { code: 125, stderr: 'no container with name or ID "nibfin-host-1-e2e" found' } : undefined) });
  await rejects(readHostLog(gone.kit, jobId(1)), /exited 125: .*no container with name or ID "nibfin-host-1-e2e" found/);
});
