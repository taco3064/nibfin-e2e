// The safeguard for work the quiet-sandbox check left out: a local start of such a job is found from
// the container log, nibfin-host's jobs and the Worker's list, and a source that cannot be read is
// never taken as "not started".
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { leftoverStarted } from '../../scenarios/dashboard/leftover-start.ts';
import type { LeftoverWatch } from '../../scenarios/dashboard/leftover-start.ts';
import type { LeftoverJob } from '../../scenarios/management/automatic-idle.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost, jobId } from './nibfin-host.ts';

const SINCE = 1_000_000;
const listed = (raw: Record<string, unknown>): LeftoverJob['job'] => ({
  repo: raw.repo as string,
  issue: raw.issue as number | undefined,
  stage: raw.stage as string,
  host: raw.host as string | undefined,
  reason: raw.waiting ? `waiting "${String(raw.waiting)}"` : undefined,
  raw,
});

const OFFLINE = { repo: 'o/exec', issue: 3, stage: 'shape', state: 'running', host: 'gone', online: false, waiting: 'HOST_OFFLINE' };
const DELETED = { repo: 'o/peer', issue: 5, stage: 'shape', state: 'running', online: true };
const HELD_HOST_JOB = { id: jobId(1), repo: 'o/peer', issue: 5, stage: 'shape', provider: 'scripted', state: 'running', startedAt: '2026-12-01T10:00:00Z' };

const watchOf = (...jobs: LeftoverJob[]): LeftoverWatch => ({
  owner: 'o',
  since: SINCE,
  jobs,
  held: [],
  mask: (t) => t,
});
const offline: LeftoverJob = { job: listed(OFFLINE), why: 'offline' };

function station(change: (h: FakeNibfinHost) => void = () => {}) {
  const nibfin = new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2 });
  change(nibfin);
  const calls: string[][] = [];
  return {
    nibfin,
    calls,
    host: {
      exec: async (argv: string[]) => (calls.push(argv), nibfin.respond(argv) ?? { code: 0, stdout: '', stderr: '' }),
      ghNibfin: async (args: string[]) => (calls.push(args), nibfin.ghNibfin(args)),
    },
  };
}

function lists(h: FakeNibfinHost, jobs: Record<string, unknown>[]) {
  h.workerJobs = () => jobs;
  h.queued = jobs.filter((j) => j.state === 'queued').length;
  h.running = jobs.filter((j) => j.state === 'running').length;
}

const container = (startedAt: number, more: Record<string, unknown> = {}) => ({
  id: 'c'.repeat(64),
  repo: 'o/exec',
  issue: 3,
  job: jobId(9),
  stage: 'shape',
  startedAt,
  ...more,
});

test('a container of a left-out job started since the read is named, an earlier or other one is not', async () => {
  const started = await leftoverStarted(station((h) => (h.containers = [container(SINCE + 5)])).host, watchOf(offline));
  match(started ?? '', /started on this station: running shape job of o\/exec#3, on gone, waiting "HOST_OFFLINE" \(its host is offline.*\): Job container c{12} started on this station/);
  equal(await leftoverStarted(station((h) => (h.containers = [container(SINCE - 5)])).host, watchOf(offline)), undefined);
  equal(await leftoverStarted(station((h) => (h.containers = [container(SINCE + 5, { issue: 4 })])).host, watchOf(offline)), undefined);
  // A commit job is told by a container that names no Issue.
  const commit: LeftoverJob = { job: listed({ ...OFFLINE, issue: undefined, sha: 'abc' }), why: 'offline' };
  match((await leftoverStarted(station((h) => (h.containers = [container(SINCE + 5, { issue: undefined })])).host, watchOf(commit))) ?? '', /Job container/);
});

test('a job nibfin-host lists for the subject is named, unless it was already held at the quiet check', async () => {
  const run = (held: LeftoverWatch['held']) =>
    leftoverStarted(station((h) => (h.jobs = [{ ...HELD_HOST_JOB, repo: 'o/exec', issue: 3 }])).host, { ...watchOf(offline), held });
  match((await run([])) ?? '', /nibfin-host holds the shape job /);
  equal(await run([{ ...HELD_HOST_JOB, repo: 'o/exec', issue: 3, state: 'held' }]), undefined);
});

test('a Worker item of the subject running on this machine is named, one on another host is not', async () => {
  const here = (h: FakeNibfinHost) => lists(h, [{ ...OFFLINE, host: h.name, online: true, waiting: undefined }]);
  match((await leftoverStarted(station(here).host, watchOf(offline))) ?? '', /the Worker lists a shape job of it running on this station/);
  equal(await leftoverStarted(station((h) => lists(h, [OFFLINE])).host, watchOf(offline)), undefined);
});

test('the deleted-Issue entry known at the quiet check is not a start, a requeued job of the offline subject is', async () => {
  const deleted: LeftoverJob = { job: listed({ ...DELETED, host: 'desk' }), why: 'deleted' };
  const watch = { ...watchOf(offline, deleted), held: [{ ...HELD_HOST_JOB, state: 'held' }] };
  const later = (more: (host: string) => Record<string, unknown>[]) =>
    station((h) => {
      h.jobs = [HELD_HOST_JOB];
      lists(h, [{ ...DELETED, host: h.name }, ...more(h.name)]);
    }).host;
  equal(await leftoverStarted(later(() => []), watch), undefined);
  const requeued = (host: string) => [{ ...OFFLINE, stage: 'route', host, online: true, waiting: undefined }];
  match((await leftoverStarted(later(requeued), watch)) ?? '', /the Worker lists a route job of it running on this station/);
});

test('with no job left out nothing is read', async () => {
  const s = station();
  equal(await leftoverStarted(s.host, watchOf()), undefined);
  deepEqual(s.calls, []);
});

test('a source that cannot be read is said so, never taken as not started', async () => {
  const s = station();
  const failing = { ...s.host, exec: async () => ({ code: 125, stdout: '', stderr: 'podman is down' }) };
  match((await leftoverStarted(failing, watchOf(offline))) ?? '', /could not confirm that the other left-out work did not start: the Job containers of o\/exec could not be read: .*podman is down/);
  const noStatus = { ...s.host, ghNibfin: async () => ({ code: 1, stdout: '', stderr: 'no gh' }) };
  match((await leftoverStarted(noStatus, watchOf(offline))) ?? '', /gh nibfin status could not be read: .*exited 1/);
});
