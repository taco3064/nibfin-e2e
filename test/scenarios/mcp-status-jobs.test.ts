// The judges of mcp-status for each Issue's jobs: the next job (Proposal R14.39), the one finished
// job and the open blockers (R14.40) and the repeated list against the Worker's records (R14.37).
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { HostStatus, WorkerRecord } from '../../scenarios/lib/host-status.ts';
import type { View } from '../../scenarios/mcp/status-checks.ts';
import { jobRecordProblems, nextJobProblems } from '../../scenarios/mcp/status-jobs-checks.ts';
import type { StatusRead } from '../../scenarios/mcp/status-jobs-checks.ts';

type Json = Record<string, unknown>;
const VIEWS: View[] = ['RepoView', 'PersonView'];

const viewOf = (view: View, issues: Json[], summary: Json = {}, more: Json = {}, repo = 'o/r'): Json =>
  view === 'RepoView'
    ? { repo, issues, summary, liveJobs: [], ...more }
    : { repos: [{ repo, issues }], summary, liveJobs: [], ...more };

const live = (issue: number, state: string, waiting?: string) => ({ repo: 'O/R', issue, stage: 'deliver', state, waiting });
const next = (view: View, nextJob: unknown, liveJobs: Json[], issue: Json = {}) =>
  nextJobProblems(viewOf(view, [{ number: 1, ...issue }], { issues: [{ repo: 'o/r', number: 1, nextJob }] }, { liveJobs }), view);

test('each next job that fits the live jobs of the answer passes, in both views', () => {
  const cases: [unknown, Json[], Json?][] = [
    [null, []],
    [null, [live(2, 'running')]],
    ['running', [live(1, 'queued', 'EARLIER_JOB'), live(1, 'running')]],
    ['queued', [live(1, 'queued', 'NEXT_EVENT'), live(1, 'queued', 'NO_FREE_SLOT')]],
    ['waiting', [live(1, 'queued', 'NO_FREE_SLOT'), live(1, 'queued', 'NEXT_EVENT')]],
    [null, [live(1, 'running')], { jobsError: { code: 'X' } }],
  ];
  for (const view of VIEWS)
    for (const [nextJob, jobs, issue] of cases) deepEqual(next(view, nextJob, jobs, issue).problems, [], `${view} ${String(nextJob)}`);
  equal(next('RepoView', null, []).live, false);
  equal(next('RepoView', 'running', [live(1, 'running')]).live, true);
});

test('a next job that contradicts the live jobs, or is absent, fails', () => {
  for (const view of VIEWS) {
    match(next(view, null, [live(1, 'running')]).problems.join(), /o\/r#1 nextJob null, expected "running"/);
    match(next(view, 'queued', [live(1, 'queued', 'EARLIER_JOB')]).problems.join(), /expected "waiting"/);
    match(next(view, 'running', []).problems.join(), /expected null/);
    match(next(view, undefined, []).problems.join(), /nextJob absent/);
    equal(nextJobProblems(viewOf(view, [{ number: 1 }], { issues: [] }), view).problems.length, 1);
    match(nextJobProblems({ ...viewOf(view, [{ number: 1 }]), liveJobs: undefined }, view).problems.join(), /no liveJobs/);
  }
});

const record = (hour: number, result = 'success', stage = 'deliver', issue = 1, repo = 'o/r'): WorkerRecord => ({
  repo,
  issue,
  stage,
  result,
  host: 'h',
  startedAt: `2026-12-01T0${hour % 10}:00:00Z`,
  endedAt: `2026-12-01T${hour}:00:00Z`,
});
const status = (records: WorkerRecord[], owner = 'o'): HostStatus => ({
  path: 'nibfin',
  source: 'host',
  host: 'present',
  workers: [{ url: 'https://w', owner, records, repos: [] }],
});
const around = (before: StatusRead, after: StatusRead = before) => ({ before, after });

/** The job as a view gives it: with milliseconds, which the records drop. */
const job = (hour: number, result = 'success', stage = 'deliver') => ({
  stage,
  result,
  endedAt: `2026-12-01T${hour}:00:00.789Z`,
});
const RECORDS = [record(10), record(12), record(13, 'JOB_FAILED'), record(14, 'success', 'shape')];
const redone = (more: Json = {}) => ({
  number: 1,
  url: 'https://github.com/o/r/issues/1',
  labels: ['scope', 'shaped'],
  jobs: [job(14, 'success', 'shape')],
  blockedBy: [],
  ...more,
});
const entry = (more: Json = {}) => ({
  repo: 'O/R',
  number: 1,
  url: 'https://github.com/o/r/issues/1',
  delivers: 2,
  lastDeliverEndedAt: '2026-12-01T12:00:00.456Z',
  ...more,
});

/** The judgement of the same Issues in both views, which must be judged alike. */
function judged(issues: Json[], repeated: unknown, reads = around(status(RECORDS))) {
  const [a, b] = VIEWS.map((v) => jobRecordProblems(viewOf(v, issues, { repeated }), v, reads, 'o'));
  deepEqual(a, b);
  return a as ReturnType<typeof jobRecordProblems>;
}
const NONE = { repeated: [], jobs: [], notReached: [], left: [] };

test('the newest finished job and a repeated list from the records pass, end times apart by milliseconds', () => {
  deepEqual(judged([redone()], [entry()]), NONE);
  deepEqual(judged([], []), NONE);
  // A delivered Issue is not listed however often it was delivered.
  deepEqual(judged([redone({ labels: ['scope', 'Delivered'] })], []), NONE);
  // One success is not repeated, and an Issue without any job and record is right.
  deepEqual(judged([redone({ jobs: [job(10)] })], [], around(status([record(10)]))), NONE);
  deepEqual(judged([redone({ jobs: [] })], [], around(status([]))), NONE);
});

test('records that share the newest second are all accepted', () => {
  const reads = around(status([record(10), record(10, 'success', 'shape')]));
  for (const shown of [job(10), job(10, 'success', 'shape')]) deepEqual(judged([redone({ jobs: [shown] })], [], reads), NONE);
});

test('two finished jobs, an older one, a missing one and one without a record fail', () => {
  const jobsOf = (jobs: Json[], records = RECORDS) => judged([redone({ jobs })], [entry()], around(status(records))).jobs.join();
  match(jobsOf([job(14, 'success', 'shape'), job(12)]), /2 finished jobs under jobs/);
  match(jobsOf([job(12)]), /gives o\/r#1 the finished job .*12:00.*newest Worker record is .*14:00/);
  match(jobsOf([]), /gives o\/r#1 no finished job/);
  match(judged([redone()], [], around(status([]))).jobs.join(), /no Worker record counts as the newest finished job/);
});

test('a successful route job does not hide the failed one, and a failed route job counts', () => {
  const records = [record(10, 'JOB_FAILED', 'shape'), record(12, 'success', 'route')];
  const jobsOf = (jobs: Json[], of = records) => judged([redone({ jobs })], [], around(status(of))).jobs.join();
  equal(jobsOf([job(10, 'JOB_FAILED', 'shape')]), '');
  match(jobsOf([job(12, 'success', 'route')]), /finished job .*"route".*newest Worker record is .*JOB_FAILED/);
  match(jobsOf([]), /no finished job/);

  const failedRoute = [record(10, 'success', 'shape'), record(12, 'JOB_FAILED', 'route')];
  equal(jobsOf([job(12, 'JOB_FAILED', 'route')], failedRoute), '');
  match(jobsOf([job(10, 'success', 'shape')], failedRoute), /newest Worker record is .*"route"/);

  const only = [record(12, 'success', 'route')];
  equal(jobsOf([], only), '');
  match(jobsOf([job(12, 'success', 'route')], only), /no Worker record counts as the newest finished job/);
});

test('a closed blocker fails in view_person only', () => {
  const closedOne = { repo: 'o/r', number: 3, state: 'CLOSED', title: 'private title' };
  const issue = redone({ blockedBy: [{ repo: 'o/r', number: 2, state: 'OPEN' }, closedOne] });
  const of = (view: View) => jobRecordProblems(viewOf(view, [issue], { repeated: [entry()] }), view, around(status(RECORDS)), 'o');
  match(of('PersonView').jobs.join(), /not open in blockedBy of o\/r#1: \["o\/r#3 CLOSED"\]$/);
  deepEqual(of('RepoView').jobs, []);
});

test('a missing, extra, duplicated or malformed repeated entry is named', () => {
  match(judged([redone()], []).repeated.join(), /no summary\.repeated entry for o\/r#1/);
  match(judged([redone()], [entry(), entry({ number: 9 })]).repeated.join(), /entry O\/R#9 for no listed Issue/);
  match(judged([redone()], [entry(), entry()]).repeated.join(), /second summary\.repeated entry/);
  match(judged([], ['o/r#1']).repeated.join(), /entry 0 that is not an object/);
  match(judged([redone({ labels: ['delivered'] })], [entry()]).repeated.join(), /for no listed Issue without delivered/);
  match(
    judged([redone({ jobs: [job(10)] })], [entry()], around(status([record(10)]))).repeated.join(),
    /which has 1 successful Deliver record/,
  );
  for (const repeated of [undefined, null, {}]) match(judged([redone()], repeated).repeated.join(), /no summary\.repeated array/);
});

test('a wrong or absent count, URL or end time of a repeated entry is named', () => {
  const cases: [string, unknown][] = [
    ['delivers', 3],
    ['delivers', undefined],
    ['url', 'https://github.com/o/r/issues/2'],
    ['lastDeliverEndedAt', '2026-12-01T12:00:01.000Z'],
    ['lastDeliverEndedAt', 'later'],
    ['lastDeliverEndedAt', undefined],
  ];
  for (const [field, value] of cases) {
    const got = judged([redone()], [entry({ [field]: value })]).repeated;
    equal(got.length, 1, `${field} ${String(value)}`);
    match(got.join(), new RegExp(`O/R#1 with (.* and )?${field} `, 'i'));
  }
});

test('an answer that agrees with either read passes; records that changed leave a difference unjudged', () => {
  const later = [...RECORDS, record(15)];
  const changed = around(status(RECORDS), status(later));
  deepEqual(judged([redone()], [entry()], changed), NONE);
  deepEqual(judged([redone({ jobs: [job(15)] })], [entry({ delivers: 3, lastDeliverEndedAt: '2026-12-01T15:00:00Z' })], changed), NONE);
  const got = judged([redone({ jobs: [job(12)] })], [entry({ delivers: 7 })], changed);
  deepEqual([got.jobs, got.repeated], [[], []]);
  equal(got.notReached.length, 2);
});

test('unread jobs and records are not reached, and structural checks still apply', () => {
  const unread = judged([redone({ jobs: undefined, jobsError: { code: 'X' } })], []);
  equal(unread.notReached.length, 1);
  deepEqual([unread.jobs, unread.repeated], [[], []]);

  for (const read of ['no status', { ...status(RECORDS), source: 'none' }, status(RECORDS, 'else')]) {
    const got = judged([redone()], [], around(status(RECORDS), read));
    equal(got.notReached.length, 1);
    deepEqual([got.jobs, got.repeated, got.left], [[], [], []]);
  }

  const two = [job(1), job(2)];
  const other = jobRecordProblems(
    viewOf('PersonView', [redone({ jobs: two, blockedBy: [{ state: 'CLOSED' }] })], { repeated: [] }, {}, 'x/y'),
    'PersonView',
    around(status(RECORDS)),
    'o',
  );
  deepEqual(other.left, ['x/y#1']);
  deepEqual(other.notReached, []);
  equal(other.jobs.length, 2);
  ok(other.jobs.some((p) => p.includes('2 finished jobs')));
});
