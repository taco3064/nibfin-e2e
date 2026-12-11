// The Station view's pure checks (Proposal R9.1, R9.5, R9.17, R9.18, R9.23): its concurrent jobs,
// running jobs, memory budget, 24-hour peak, host, Worker and logins against `gh nibfin status --json`,
// the guide's order, a job's local log and the items around fixture E's job. Every failure names what
// the view showed and what the source said (Proposal R1.14).
import { deepEqual, doesNotMatch, equal, match, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentContainers,
  endedEarly,
  firstLogLines,
  guideInOrder,
  guideSteps,
  jobListRow,
  judgeViewWorker,
  logProblem,
  peakOf,
  rowsWithin,
  runnerExcerpt,
  runnerIssueMissing,
  runnerPushMissed,
  runnerViewProblems,
  shownPeak,
  slotRows,
  stationBusy,
  stationIdle,
  stationOnline,
  stationStatusOf,
  stationTileProblems,
} from '../../scenarios/dashboard/runner-checks.ts';
import type {
  JudgeRead,
  MeterRead,
  RunnerRow,
  StationRead,
  StationStatus,
  StationViewRead,
} from '../../scenarios/dashboard/runner-checks.ts';
import { Check } from '../../scenarios/lib/check.ts';
import type { IssueJob } from '../../scenarios/lib/issue-jobs.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost, jobId, WORKER } from './nibfin-host.ts';

const row = (text: string, extra: Partial<RunnerRow> = {}): RunnerRow => ({ text, stage: '', ...extra });

/** When the statuses of these tests were read: the end of the 24 hours the chart covers. */
const AT = Date.parse('2026-12-01T12:00:00Z');
const GIB = 1024 * 1024;

/** A machine without nibfin-host. */
const bare = () => stationStatusOf(new FakeNibfinHost({ dataHome: testDataHome() }).status(), AT);

const host = (change: (h: FakeNibfinHost) => void = () => {}) => {
  const h = new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2, claude: 0 });
  change(h);
  return stationStatusOf(h.status(), AT);
};

/** A status in which the service and the link are as given, whatever the fake prints for them. */
const withState = (service: string, link?: { state: string }) => (h: FakeNibfinHost) => {
  const status = h.status.bind(h);
  h.status = () => {
    const doc = status() as { host: { nibfinHost: Record<string, unknown> } };
    doc.host.nibfinHost.service = service;
    if (link) doc.host.nibfinHost.link = link;
    else delete doc.host.nibfinHost.link;
    return doc;
  };
};

const RUNNING = {
  id: jobId(1),
  repo: 'o/exec',
  issue: 7,
  stage: 'shape',
  provider: 'scripted',
  state: 'running',
  startedAt: '2026-12-01T11:50:00Z',
};
const ITEM = 'scripted o/exec#7 (opens GitHub) shape · 10m Open log';

const PARTS = {
  machine: 'Podman on Linux State Running',
  link: 'nibfin-host desk-1a2b3c4d Connected to the Worker since 1 Dec 2026, 10:00',
  queue: 'Queued 0 Running 0 Hosts online 1 of 1 Registered 2',
  chart: 'Last 24 hours No job of this station in the last 24 hours.',
  count: 'Concurrent jobs 0 busy of 2 Fixed' as string | undefined,
};

/** The Station view of two idle concurrent jobs as the Dashboard draws it, with parts replaced. */
function view(
  parts: { [K in keyof typeof PARTS]?: (typeof PARTS)[K] | undefined } = {},
  o: { running?: RunnerRow[]; sections?: StationViewRead['sections']; meter?: MeterRead } = {},
): StationViewRead {
  const p = { ...PARTS, ...parts };
  return {
    text: `${p.machine} ${p.link} Claude Logged in Nibfin Worker of o ${WORKER} ${p.queue} ${p.chart}`,
    sections: o.sections ?? { claude: 'Claude Logged in Log in…', codex: 'Codex Not logged in Log in…' },
    ...('count' in parts ? (parts.count === undefined ? {} : { count: parts.count }) : { count: p.count }),
    chart: p.chart,
    running: o.running ?? [],
    ...(o.meter ? { meter: o.meter } : {}),
  };
}

test('a Station view that shows what status reports has no problem', () => {
  deepEqual(runnerViewProblems(view(), [host()]), []);
});

test('the station is online when its service is active, activating or reloading and its link is connected', () => {
  const online = (change: (h: FakeNibfinHost) => void) => stationOnline(host(change).status);
  equal(online(() => {}), true);
  equal(online(withState('activating', { state: 'connected' })), true);
  equal(online(withState('reloading', { state: 'connected' })), true);
  equal(online(withState('active', { state: 'connecting' })), false);
  equal(online(withState('active')), false);
  equal(online(withState('failed', { state: 'connected' })), false);
  equal(online(withState('inactive', { state: 'connected' })), false);
  equal(stationOnline(bare().status), false);
});

test('the count shows busy of total, Automatic or Fixed and Offline as status reports them (R9.5)', () => {
  const busy = (h: FakeNibfinHost) => (h.jobs = [RUNNING]);
  const one = view({ count: 'Concurrent jobs 1 busy of 2 Fixed', chart: 'Last 24 hours Peak 1 job at once, first at 11:50.' }, { running: [row(ITEM)] });
  deepEqual(runnerViewProblems(one, [host(busy)]), []);
  match(runnerViewProblems(view(), [host(busy)]).join(), /^R9\.5: the Concurrent jobs card shows 0 busy of 2, status has 1 busy of 2/);
  match(runnerViewProblems(view({ count: 'Concurrent jobs 0 busy of 3 Fixed' }), [host()]).join(), /shows 0 busy of 3, status has 0 busy of 2/);
  match(runnerViewProblems(view({ count: 'Concurrent jobs 0 busy of 2 Automatic' }), [host()]).join(), /does not say Fixed/);
  deepEqual(runnerViewProblems(view({ count: 'Concurrent jobs 0 busy of 2 Automatic' }), [host((h) => (h.jobsAuto = true))]), []);
  match(runnerViewProblems(view({ count: 'Concurrent jobs' }), [host()]).join(), /does not say "<busy> busy of <total>"/);
  match(runnerViewProblems(view({ count: undefined }), [host()]).join(), /no Concurrent jobs card is shown, status has 0 busy of 2/);
});

test('Offline follows the Dashboard rule: active, activating or reloading with a connected link is online (R9.5)', () => {
  const offline = view({ count: 'Concurrent jobs 0 busy of 2 Fixed Offline' });
  const connecting = view({ count: 'Concurrent jobs 0 busy of 2 Fixed Offline', link: 'nibfin-host desk-1a2b3c4d Connecting to the Worker' });
  const problem = (v: StationViewRead, change: (h: FakeNibfinHost) => void) => runnerViewProblems(v, [host(change)]).join();
  // Offline by status: the link is not connected, the service is not running or status prints no link.
  deepEqual(runnerViewProblems(connecting, [host((h) => (h.link = { state: 'connecting' }))]), []);
  deepEqual(runnerViewProblems(offline, [host(withState('failed', { state: 'connected' }))]), []);
  match(problem(view(), (h) => (h.link = { state: 'connecting' })), /the card does not show Offline, status has service active and link connecting, so the station is offline/);
  // Online by status, though downProblem counts activating and reloading as down.
  for (const service of ['activating', 'reloading']) {
    deepEqual(runnerViewProblems(view(), [host(withState(service, { state: 'connected' }))]), [], service);
    match(problem(offline, withState(service, { state: 'connected' })), /the card shows Offline, status has service (activating|reloading) and link connected, so the station is online/);
  }
  match(problem(offline, () => {}), /the card shows Offline/);
});

test('a station of 0 concurrent jobs and no running job has no Concurrent jobs card; an unreadable one is a judged failure (R9.5)', () => {
  const none = (h: FakeNibfinHost) => h.install({});
  deepEqual(runnerViewProblems(view({ count: undefined }), [host(none)]), []);
  match(runnerViewProblems(view({ count: 'Concurrent jobs 0 busy of 0 Fixed' }), [host(none)]).join(), /a station of 0 concurrent jobs/);
  match(runnerViewProblems(view(), [bare()])[0] ?? '', /^R9\.5: status could not give the station's concurrent jobs: nibfin-host is not installed/);
});

test('every running agent job has an item with its Issue, stage and a time, and no other item is listed (R9.5)', () => {
  const withJob = host((h) => (h.jobs = [RUNNING]));
  const count = 'Concurrent jobs 1 busy of 2 Fixed';
  const chart = 'Last 24 hours Peak 1 job at once, first at 11:50.';
  const problems = (running: RunnerRow[]) => runnerViewProblems(view({ count, chart }, { running }), [withJob]);
  deepEqual(problems([row(ITEM)]), []);
  deepEqual(problems([row('scripted o/exec#7 Shape · 3:12')]), []);
  deepEqual(problems([]), ['R9.5: no Running jobs item shows shape of o/exec#7 with its stage and a time']);
  match(problems([row('scripted o/exec#7 deliver · 10m')]).join(), /no Running jobs item shows shape of o\/exec#7/);
  match(problems([row('scripted o/exec#7 shape')]).join(), /no Running jobs item shows shape of o\/exec#7/);
  match(problems([row(ITEM), row('scripted o/exec#8 shape · 1m')]).join(), /a Running jobs item is no running job of status: "scripted o\/exec#8 shape · 1m"/);
  // A job of a commit has no Issue and is found by its repository.
  const commit = host((h) => (h.jobs = [{ ...RUNNING, issue: undefined as never, stage: 'deliver' }]));
  deepEqual(runnerViewProblems(view({ count, chart }, { running: [row('scripted o/exec abc1234 deliver · 2m')] }), [commit]), []);
});

test('the light stages and verification jobs have no item and take no concurrent job (R5.94, R9.5)', () => {
  // Status prints no provider for these, so the fake counts none of them busy.
  const jobs = ['route', 'finish', 'verify'].map((stage, i) => ({ ...RUNNING, id: jobId(i + 2), stage, provider: undefined }));
  const light = host((h) => (h.jobs = jobs as never));
  deepEqual(runnerViewProblems(view(), [light]), []);
  match(runnerViewProblems(view({}, { running: [row('scripted o/exec#7 verify · 1m')] }), [light]).join(), /a Running jobs item is no running job/);
  // A held job takes a concurrent job (it is busy) but is not running, so it has no item.
  const held = host((h) => (h.jobs = [{ ...RUNNING, state: 'held', code: 'quota' } as never]));
  deepEqual(runnerViewProblems(view({ count: 'Concurrent jobs 1 busy of 2 Fixed' }), [held]), []);
});

const meter = (text: string, o: Partial<MeterRead> = {}): MeterRead => ({ label: 'Memory budget', valueNow: '25', valueText: null, text, ...o });
const slice = { kind: 'slice', slice: 'nibfin.slice', limitKB: 8 * GIB, usedKB: 2 * GIB };

test('the memory meter shows the limit and the kind of the budget status reports (R6.2, R9.5)', () => {
  const memory = (budget: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => (h: FakeNibfinHost) =>
    (h.memory = { totalKB: 16 * GIB, availableKB: 10 * GIB, ...(budget ? { budget } : {}), ...extra });
  const problem = (m: MeterRead | undefined, change: (h: FakeNibfinHost) => void) =>
    runnerViewProblems(view({}, m ? { meter: m } : {}), [host(change)]).join('; ');
  equal(problem(meter('Memory budget 2.0 GiB used of 8.0 GiB · nibfin.slice'), memory(slice)), '');
  equal(problem(meter('2.0 GiB used of 8.0 GiB · Podman machine'), memory({ kind: 'machine', limitKB: 8 * GIB, usedKB: 2 * GIB })), '');
  equal(problem(meter('2.0 GiB used of 16.0 GiB · Dedicated host: no limit, host total'), memory({ kind: 'dedicated', limitKB: 16 * GIB, usedKB: 2 * GIB })), '');
  equal(problem(meter('2.0 GiB used of 16.0 GiB · Not limited', { valueNow: null }), memory({ kind: 'none', limitKB: 16 * GIB, usedKB: 2 * GIB })), '');
  equal(problem(meter('2.0 GiB used of 8.0 GiB · nibfin.slice', { valueText: '2.0 GiB used of 8.0 GiB' }), memory(slice)), '');
  // The limit is compared at the one decimal the Dashboard shows.
  equal(problem(meter('2.0 GiB used of 7.5 GiB · Podman machine'), memory({ kind: 'machine', limitKB: 7.5 * GIB + 1000, usedKB: GIB })), '');
  match(problem(meter('2.0 GiB used of 4.0 GiB · nibfin.slice'), memory(slice)), /the meter limit is 4\.0 GiB, status has 8\.0 GiB$/);
  match(problem(meter('2.0 GiB used of 8.0 GiB · Podman machine'), memory(slice)), /does not name the budget kind slice \(nibfin\.slice\)/);
  match(problem(meter('2.0 GiB used of 8.0 GiB · nibfin.slice', { label: 'Host memory' }), memory(slice)), /labelled "Host memory", expected "Memory budget"/);
  match(problem(meter('Memory budget unknown', {}), memory(slice)), /does not say "<used> GiB used of <limit> GiB"/);
  match(problem(meter('2.0 GiB used of 8.0 GiB · nibfin.slice', { valueNow: '101' }), memory(slice)), /aria-valuenow of the meter is "101"/);
  match(problem(meter('2.0 GiB used of 8.0 GiB · nibfin.slice', { valueNow: null }), memory(slice)), /aria-valuenow of the meter is missing/);
  match(problem(undefined, memory(slice)), /no memory meter is shown, status has a slice budget of 8\.0 GiB$/);
});

test('without a budget the meter is Host memory with the total; a failed read is shown and never a number (R9.5, R9.34)', () => {
  const memory = (m: Record<string, unknown>) => (h: FakeNibfinHost) => (h.memory = m);
  const problem = (v: StationViewRead, change: (h: FakeNibfinHost) => void) => runnerViewProblems(v, [host(change)]).join('; ');
  const total = memory({ totalKB: 16 * GIB, availableKB: 10 * GIB });
  equal(problem(view({}, { meter: meter('6.0 GiB used of 16.0 GiB · Podman machine', { label: 'Host memory' }) }), total), '');
  match(problem(view({}, { meter: meter('6.0 GiB used of 16.0 GiB') }), total), /labelled "Memory budget", expected "Host memory"/);
  match(problem(view({}, { meter: meter('6.0 GiB used of 12.0 GiB', { label: 'Host memory' }) }), total), /status has 16\.0 GiB/);
  // Status without memory says nothing to compare.
  equal(problem(view(), () => {}), '');
  const failed = { budget: { kind: 'slice', error: { code: 'slice_unreadable', message: 'no cgroup' } } };
  equal(problem(view({ chart: `${PARTS.chart} slice_unreadable: no cgroup` }), memory(failed)), '');
  match(problem(view(), memory(failed)), /does not show why the memory is unread \(slice_unreadable: no cgroup\)/);
  match(problem(view({}, { meter: meter('0.0 GiB used of 0.0 GiB · nibfin.slice') }), memory(failed)), /status reports slice_unreadable: no cgroup for the memory, and the view shows a meter/);
  const whole = memory({ error: { code: 'memory_unreadable', message: 'no /proc' } });
  match(problem(view(), whole), /memory_unreadable: no \/proc/);
  equal(problem(view({ machine: `${PARTS.machine} memory_unreadable` }), whole), '');
});

test('the Last 24 hours card shows the peak of the Worker\'s records and the running jobs, or why they are unread (R4.58, R9.5)', () => {
  const rec = (start: string, end: string, extra: Record<string, unknown> = {}) => ({
    repo: 'o/exec', issue: 7, stage: 'shape', host: 'desk-1a2b3c4d', startedAt: start, endedAt: end, result: 'success', ...extra,
  });
  const two = (h: FakeNibfinHost) =>
    (h.records = [rec('2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z'), rec('2026-12-01T10:15:00Z', '2026-12-01T10:45:00Z', { issue: 8 })]);
  const problem = (chart: string, change: (h: FakeNibfinHost) => void) =>
    runnerViewProblems(view({ chart }), [host(change)]).join('; ');
  equal(problem('Last 24 hours Peak 2 jobs at once, first at 10:15.', two), '');
  match(problem('Last 24 hours Peak 1 job at once, first at 10:00.', two), /shows a peak of 1 job\(s\), the Worker's records and the running jobs give 2/);
  match(problem(PARTS.chart, two), /shows a peak of 0 job\(s\)/);
  match(problem('Last 24 hours', two), /shows neither a peak nor "No job of this station"/);
  equal(problem(PARTS.chart, () => {}), '');
  const unread = (h: FakeNibfinHost) => (h.statusError = { code: 'worker_unreachable', message: 'HTTP 502' });
  equal(problem('Last 24 hours are not available; this view shows the local state only. worker_unreachable: HTTP 502', unread), '');
  match(problem(PARTS.chart, unread), /does not say why the records are missing .*worker_unreachable: HTTP 502/);
  match(problem('Last 24 hours are not available; local state only.', unread), /does not say why the records are missing/);
  // Without a status error the records are unread when status did not read the Worker through nibfin-host.
  const gist = (h: FakeNibfinHost) => (h.revoked = true);
  equal(problem('Last 24 hours are not available. host_missing: no host', gist), '');
});

test('the Last 24 hours card must be shown', () => {
  const v: StationViewRead = { ...view() };
  delete v.chart;
  deepEqual(runnerViewProblems(v, [host()]), ['R9.5: no Last 24 hours card is shown']);
});

test('the peak counts the station\'s agent jobs at once in the 24 hours before the read (R9.5)', () => {
  const rec = (start: string, end: string, extra: Record<string, unknown> = {}) => ({
    repo: 'o/exec', issue: 7, stage: 'shape', host: 'desk-1a2b3c4d', startedAt: start, endedAt: end, result: 'success', ...extra,
  });
  const peak = (records: ReturnType<typeof rec>[], jobs: unknown[] = []) =>
    peakOf(host((h) => ((h.records = records), (h.jobs = jobs as never))).status, AT);
  equal(peak([]), 0);
  equal(peak([rec('2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z'), rec('2026-12-01T10:15:00Z', '2026-12-01T10:45:00Z')]), 2);
  // One that ends as the next starts does not overlap it.
  equal(peak([rec('2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z'), rec('2026-12-01T10:30:00Z', '2026-12-01T11:00:00Z')]), 1);
  // Another host, and the stages that take no concurrent job.
  equal(peak([rec('2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z', { host: 'other' })]), 0);
  for (const stage of ['route', 'finish', 'verify']) equal(peak([rec('2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z', { stage })]), 0, stage);
  // Running jobs count from their start until the read, with the records.
  equal(peak([rec('2026-12-01T11:00:00Z', '2026-12-01T11:55:00Z')], [RUNNING]), 2);
  equal(peak([rec('2026-12-01T11:00:00Z', '2026-12-01T11:40:00Z')], [RUNNING]), 1);
  equal(peak([], [RUNNING, { ...RUNNING, id: jobId(2), stage: 'verify' }, { ...RUNNING, id: jobId(3), state: 'held' }]), 1);
  // The window starts 24 hours before the read: an earlier record is left out, a longer one is cut.
  equal(peak([rec('2026-11-30T09:00:00Z', '2026-11-30T11:59:00Z')]), 0);
  equal(peak([rec('2026-11-30T09:00:00Z', '2026-11-30T12:30:00Z')]), 1);
  // Records that cannot be read throw, as `workerRecords` does.
  throws(() => peakOf(host((h) => (h.statusError = { code: 'worker_unreachable', message: 'x' })).status, AT), /could not be read: worker_unreachable/);
});

test('the peak the card states is read from its text', () => {
  equal(shownPeak('Last 24 hours Peak 3 jobs at once, first at 10:15.'), 3);
  equal(shownPeak('Peak 1 job at once'), 1);
  equal(shownPeak('No job of this station in the last 24 hours.'), 0);
  equal(shownPeak('Last 24 hours'), undefined);
  equal(shownPeak(undefined), undefined);
});

test('a memory budget status prints malformed is an error, never no budget', () => {
  const doc = (budget: unknown) => {
    const d = new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2 }).status() as { host: Record<string, unknown> };
    d.host.memory = { totalKB: GIB, budget };
    return d;
  };
  equal(stationStatusOf(doc(slice)).memory?.budget?.limitKB, 8 * GIB);
  equal(stationStatusOf(doc({ kind: 'machine', error: { code: 'c', message: 'm' } })).memory?.budget?.error?.code, 'c');
  throws(() => stationStatusOf(doc({ kind: 'bogus', limitKB: 1, usedKB: 1 })), /host\.memory\.budget\.kind is missing or not slice, dedicated, machine or none/);
  throws(() => stationStatusOf(doc({ kind: 'slice', limitKB: '8', usedKB: 1 })), /host\.memory\.budget\.limitKB is missing or not a number/);
  throws(() => stationStatusOf(doc({ kind: 'slice', usedKB: 1 })), /host\.memory\.budget is missing or not a budget with limitKB and usedKB/);
  throws(() => stationStatusOf(doc({ kind: 'slice', limitKB: 1, usedKB: 1, error: { code: 1 } })), /budget\.error is missing or not an error/);
  equal(stationStatusOf(new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2 }).status()).memory, undefined);
});

test('the Station tile shows the concurrent jobs, busy count, offline mark and memory limit of status (R9.1)', () => {
  const tile = (text: string, ...reads: StationStatus[]) => stationTileProblems(text, reads);
  const mem = (h: FakeNibfinHost) => (h.memory = { totalKB: 16 * GIB, budget: slice });
  equal(tile('Station 2 concurrent jobs · 0 busy', host()).length, 0);
  equal(tile('Station 2 concurrent jobs · 0 busy nibfin.slice 2.0 GiB of 8.0 GiB in use', host(mem)).length, 0);
  match(tile('Station 3 concurrent jobs · 0 busy', host())[0] ?? '', /^R9\.1: the tile shows 3 concurrent jobs and 0 busy, status has 2 and 0$/);
  match(tile('Station 2 concurrent jobs · 1 busy', host())[0] ?? '', /shows 2 concurrent jobs and 1 busy, status has 2 and 0/);
  match(tile('Station', host())[0] ?? '', /does not say "<total> concurrent jobs · <busy> busy"/);
  match(tile('Station 2 concurrent jobs · 0 busy', host(mem))[0] ?? '', /does not say "<used> GiB of <limit> GiB"/);
  match(tile('Station 2 concurrent jobs · 0 busy 2.0 GiB of 4.0 GiB in use', host(mem))[0] ?? '', /the tile memory limit is 4\.0 GiB, status has 8\.0 GiB/);
  const failed = (h: FakeNibfinHost) => (h.memory = { budget: { kind: 'slice', error: { code: 'slice_unreadable', message: 'x' } } });
  equal(tile('Station 2 concurrent jobs · 0 busy slice_unreadable', host(failed)).length, 0);
  match(tile('Station 2 concurrent jobs · 0 busy', host(failed))[0] ?? '', /does not show the memory error slice_unreadable: x/);
  // · offline follows the Dashboard rule, not downProblem.
  const mark = '· offline';
  equal(tile(`Station 2 concurrent jobs · 0 busy ${mark}`, host((h) => (h.link = { state: 'connecting' }))).length, 0);
  match(tile('Station 2 concurrent jobs · 0 busy', host((h) => (h.link = { state: 'connecting' })))[0] ?? '', /the tile does not show offline, status has service active and link connecting/);
  equal(tile('Station 2 concurrent jobs · 0 busy', host(withState('reloading', { state: 'connected' }))).length, 0);
  match(tile(`Station 2 concurrent jobs · 0 busy ${mark}`, host(withState('reloading', { state: 'connected' })))[0] ?? '', /the tile shows offline/);
  // No station: the tile says so only then.
  const none = host((h) => h.install({}));
  equal(tile('Station No station on this machine', none).length, 0);
  match(tile('Station 2 concurrent jobs · 0 busy', none)[0] ?? '', /status has no station/);
  match(tile('Station No station on this machine', host())[0] ?? '', /does not say "<total> concurrent jobs/);
  equal(tile('Station No station on this machine', bare()).length, 0);
  // One agreeing read is enough; a failure quotes both.
  const busy = host((h) => (h.jobs = [RUNNING]));
  equal(tile('Station 2 concurrent jobs · 1 busy', host(), busy).length, 0);
  match(tile('Station 2 concurrent jobs · 2 busy', host(), busy)[0] ?? '', /busy, status has 2 and 0 \| and against the later status: .*status has 2 and 1/);
});

test('the host, its link and the Worker with its queue must be shown as status reports them (R9.17)', () => {
  const problem = (parts: Partial<typeof PARTS>, change?: (h: FakeNibfinHost) => void) =>
    runnerViewProblems(view(parts), [host(change)]).join('; ');
  match(problem({ machine: 'State Running' }), /^R9\.17: the podman machine or host is not shown \(Podman on Linux\)/);
  match(problem({ link: '' }), /nibfin-host desk-1a2b3c4d is not shown/);
  match(
    problem({ link: 'nibfin-host desk-1a2b3c4d Host key refused' }),
    /nibfin-host desk-1a2b3c4d with link connected is followed by "Host key refused/,
  );
  match(problem({ queue: 'Queued 3' }), /^R9\.17: the Worker https:\/\/nibfin-1\.test\.workers\.dev shows 3 next to queued, status has 0$/);
  equal(problem({ queue: 'Queued 3 Running 1' }, (h) => (h.queued = 3)), '');
  match(problem({}, (h) => (h.worker = 'https://other.test.workers.dev')), /the Worker https:\/\/other\.test\.workers\.dev is not shown/);
  const unread = (h: FakeNibfinHost) => (h.queueError = { code: 'worker_unreachable', message: 'HTTP 502' });
  equal(problem({ queue: 'worker_unreachable: HTTP 502' }, unread), '');
  match(problem({ queue: '' }, unread), /does not say why its queue is unread \(worker_unreachable: HTTP 502\)/);
  // Neither a queue nor an error is an unread source, whatever the view shows.
  const silent = host();
  for (const w of silent.status.workers) delete w.queue;
  for (const queue of [PARTS.queue, ''])
    deepEqual(runnerViewProblems(view({ queue }), [silent]), [
      `R9.17: the queue of the Worker ${WORKER} could not be judged: status reports none and no error`,
    ]);
});

test('each provider login must be the one status reports (R9.17)', () => {
  const problem = (sections: StationViewRead['sections'], change?: (h: FakeNibfinHost) => void) =>
    runnerViewProblems(view({}, { sections }), [host(change)]).join('; ');
  match(
    problem({ claude: 'Claude Not logged in', codex: 'Codex Not logged in' }),
    /^R9\.17: claude is logged in in status and shows "Claude Not logged in"$/,
  );
  match(problem({ claude: 'Claude Logged in', codex: 'Codex Logged in' }), /codex is not logged in in status and shows "Codex Logged in"/);
  match(problem({ claude: 'Claude Logged in' }), /no section of codex is shown/);
  const failed = (h: FakeNibfinHost) => {
    h.logins = { claude: false };
    h.loginErrors = { claude: { code: 'login_unreadable', message: 'no volume' } };
  };
  equal(problem({ claude: 'Claude login_unreadable: no volume' }, failed), '');
  match(problem({ claude: 'Claude Not logged in' }, failed), /claude does not show login_unreadable: no volume/);
  throws(() => host((h) => (h.logins = { claude: undefined as never })), /not a provider with its login state/);
});

test('the view agrees when it matches the status read before or after it, and a failure quotes both', () => {
  const one = host((h) => (h.jobs = [RUNNING]));
  const idle = host();
  deepEqual(runnerViewProblems(view(), [one, idle]), []);
  deepEqual(runnerViewProblems(view(), [idle, one]), []);
  const both = host((h) => (h.jobs = [RUNNING, { ...RUNNING, id: jobId(2), issue: 8 }]));
  const problems = runnerViewProblems(view(), [one, both]);
  ok(problems.some((p) => /^R9\.5: the Concurrent jobs card shows 0 busy of 2, status has 1 busy of 2 \| and against the later status: .*status has 2 busy of 2/.test(p)), problems.join('\n'));
});

const SETUP = 'Run gh nibfin setup once for your account: it creates your Nibfin App. Already done? Go on with step 2. Set up…';
const ADD = 'Run gh nibfin station add <claude|codex> on this machine. Add Claude… Add Codex…';
const INIT = 'Run gh nibfin init in each repository that should use Nibfin.';

test('the guide is setup, station add, init in this order, from its own steps (R9.18)', () => {
  const steps = (...items: string[]) => guideSteps([['Person', 'Repositories', 'Station'], items]);
  deepEqual(steps(SETUP, ADD, INIT), ['setup', 'station add', 'init']);
  equal(guideInOrder(steps(SETUP, ADD, INIT)), true);
  equal(guideInOrder(steps(ADD, SETUP, INIT)), false);
  deepEqual(steps(ADD, INIT), ['station add', 'init']);
  equal(guideInOrder(steps(ADD, INIT)), false);
  equal(guideInOrder(steps(SETUP, ADD, ADD, INIT)), false);
  equal(steps(), undefined);
  equal(guideInOrder(undefined), false);
  // The old runner add wording is no step of the guide.
  const old = 'Run gh nibfin runner add <claude|codex> in the repository. Add Claude Runners…';
  equal(guideInOrder(steps(SETUP, old, INIT)), false);
  deepEqual(steps(SETUP, old, INIT), ['setup', 'init']);
  deepEqual(steps('Run gh nibfin setup', 'Add to station…', 'gh nibfin init'), ['setup', 'station add', 'init']);
});

test("the log dialog must show the first lines of the job's host log (R9.5)", () => {
  const log = '\x1b[32m2026-12-01T10:00:00Z\x1b[0m image ok\r\n\r\n2026-12-01T10:00:02Z\tagent started\npartial li';
  const expected = firstLogLines(log);
  equal(expected, '2026-12-01T10:00:00Z image ok 2026-12-01T10:00:02Z agent started');
  const dialog = (text: string) => `Job log shape of o/exec#7 · job ${jobId(1)} ${text} Close`;
  equal(logProblem(expected, dialog('2026-12-01T10:00:00Z image ok 2026-12-01T10:00:02Z agent started partial line'), []), undefined);
  equal(logProblem(expected, dialog(log), []), undefined);
  match(logProblem(expected, dialog('2026-12-01T09:00:00Z image ok 2026-12-01T09:00:02Z agent started'), []) ?? '', /not the first lines of the host log: "2026-12-01T10:00:00Z image ok/);
  match(
    logProblem(expected, dialog('The log could not be read: host_log_missing: no log'), []) ?? '',
    /^the dialog shows "Job log .*host_log_missing: no log Close"/,
  );
  equal(firstLogLines('partial'), '');
});

test('a log failure quotes neither a token nor a known secret of either log, whole or cut (R9.5)', () => {
  const token = `ghp_${'A'.repeat(36)}`;
  const known = 'cloudflare-value-without-a-pattern';
  // In the second and third text the secret lies across the cut; in the last one a colour code splits it.
  for (const log of [
    `token ${token} sk-ant-oat01-${'B'.repeat(40)} ${known} end`,
    `${'x'.repeat(180)} ${token}`,
    `${'x'.repeat(180)} ${known}`,
    `token ghp_\x1b[32m${'A'.repeat(36)}\x1b[0m end`,
  ]) {
    const problem = logProblem(firstLogLines(`host ${log}\n`), `page ${log}`, [known]) ?? '';
    match(problem, /^the dialog shows "page .*not the first lines of the host log: "host /);
    doesNotMatch(problem, /ghp_|AAA|sk-ant|BBB|cloud/);
  }
});

const COUNT_BUSY = 'Concurrent jobs 1 busy of 2 Fixed';
/** A read of the station; `null` for a view without a Concurrent jobs card. */
const station = (running: RunnerRow[], count: string | null = COUNT_BUSY): StationRead => ({ ...(count === null ? {} : { count }), running });

test('the station is busy with E only with a count of at least 1, its number, Shape and a time (R9.5, R9.23)', () => {
  deepEqual(stationBusy(station([row(ITEM)]), 7), { row: ITEM, misses: [] });
  deepEqual(stationBusy(station([row('scripted o/exec#70 shape · 3m')]), 7).misses, ['no Running jobs item names #7']);
  deepEqual(stationBusy(station([row('scripted o/exec#7 deliver')]), 7).misses, ['stage not Shape (read: "deliver")', 'no time']);
  deepEqual(stationBusy(station([row('o/exec#7 Scope Shape 0:12', { stage: 'Scope' })]), 7).misses, ['stage not Shape (read: "Scope")']);
  deepEqual(stationBusy(station([row(ITEM)], 'Concurrent jobs 0 busy of 2 Fixed'), 7).misses, ['the count shows 0 busy of 2']);
  deepEqual(stationBusy(station([row(ITEM)], null), 7).misses, ['no Concurrent jobs card is shown']);
  deepEqual(stationBusy(station([row(ITEM)], 'Concurrent jobs'), 7).misses, ['the Concurrent jobs card has no count: "Concurrent jobs"']);
  deepEqual(stationBusy(station([], COUNT_BUSY), 7).misses, ['no Running jobs item names #7']);
});

test('after the job the count is 0 busy of the total and no Running jobs item names E (R9.23)', () => {
  const idle = 'Concurrent jobs 0 busy of 2 Fixed';
  deepEqual(stationIdle(station([], idle), 7, 2), { misses: [] });
  deepEqual(stationIdle(station([row('scripted o/exec#8 shape · 1m')], idle), 7, 2), { misses: [] });
  deepEqual(stationIdle(station([], idle), 7, 3).misses, ['the count shows 0 busy of 2, expected 0 busy of 3']);
  deepEqual(stationIdle(station([row(ITEM)], COUNT_BUSY), 7, 2).misses, ['the count shows 1 busy of 2, expected 0 busy of 2', 'a Running jobs item holds #7']);
  deepEqual(stationIdle(station([row('scripted o/exec#7 shape · 1m')], idle), 7, 2).misses, ['a Running jobs item holds #7']);
  deepEqual(stationIdle(station([], null), 7, 2).misses, ['no Concurrent jobs card is shown']);
});

test('the station is judged on fresh reads until it matches or the window from the container event ends', async () => {
  const run = async (matchAt: number) => {
    let now = 5_000;
    const reads: JudgeRead[] = [];
    const at = await rowsWithin({
      read: async () => {
        now += 100;
        if (now < 7_000) throw new Error('page busy');
        return now >= matchAt ? station([row(ITEM)]) : station([], 'Concurrent jobs 0 busy of 2 Fixed');
      },
      judge: (read) => stationBusy(read, 7),
      deadline: 20_000,
      everyMs: 1000,
      reads,
      now: () => now,
      sleep: async (ms) => (now += ms),
    });
    return { at, reads };
  };
  const seen = await run(10_000);
  ok(seen.at !== undefined && seen.at < 12_000);
  equal(seen.reads[0]?.error, 'page busy', 'a failed read counts as not seen');
  const missed = await run(60_000);
  equal(missed.at, undefined);
  ok((missed.reads.at(-1)?.endedAt ?? 0) > 20_000, 'the last read is past the deadline');
});

const RECORD: IssueJob = {
  repo: 'o/exec',
  issue: 7,
  stage: 'shape',
  state: 'done',
  startedAt: '2026-12-01T10:00:20Z',
  endedAt: '2026-12-01T10:08:40Z',
  result: 'success',
};

const START = Date.parse('2026-12-01T10:00:20Z');
const E = { container: 'c'.repeat(64), repo: 'o/exec', issue: 7, job: jobId(1), stage: 'shape', startedAt: START };

test("only agent-stage containers of E's Issue count as its job", () => {
  const all = [
    { ...E, container: 'b', startedAt: START + 5 },
    { ...E, container: 'r', stage: 'route' },
    { ...E, container: 'f', stage: 'finish' },
    { ...E, container: 'o', issue: 70 },
    { ...E, container: 'n', startedAt: undefined },
    E,
  ];
  deepEqual(
    agentContainers(all, 7).map((c) => c.container),
    [E.container, 'b'],
  );
});

test('a job of E that ended before the busy checks were done says so with both times and judges nothing', () => {
  equal(endedEarly(E, START + 60_000), undefined);
  equal(endedEarly({ ...E, endedAt: START + 70_000, exitCode: 0 }, START + 60_000), undefined);
  match(
    endedEarly({ ...E, endedAt: START + 30_000, exitCode: 1 }, START + 60_000) ?? '',
    /^harness: fixture E's job ended at 2026-12-01T10:00:50\.000Z, before the checks of a busy station were done at 2026-12-01T10:01:20\.000Z; nothing is asserted about the product \(.*exit code 1\)$/,
  );
});

test('a missed push names the container, each read, the count, the items, the jobs and status (R1.14)', () => {
  const text = runnerPushMissed({
    issue: 7,
    container: E,
    event: 'the container start',
    eventAt: START,
    windowMs: 20_000,
    reads: [
      { startedAt: START + 2_000, endedAt: START + 2_100, misses: ['no Running jobs item names #7'] },
      { startedAt: START + 3_000, endedAt: START + 3_500, misses: [], error: 'page closed' },
    ],
    last: { at: START + 21_000, count: 'Concurrent jobs 0 busy of 2 Fixed', rows: [row('scripted o/exec#8 shape · 1m')] },
    jobs: { issue: 7, jobs: [{ ...RECORD, state: 'running', id: jobId(1), endedAt: undefined, result: undefined }] },
    host: 'nibfin-host desk: service active',
  });
  match(text, /^not shown within 20 s; shape container cccccccccccc of o\/exec#7 \(job .*\), started 2026-12-01T10:00:20\.000Z; /);
  match(text, /reads: 2 read\(s\): \[1\] \+2\.0–\+2\.1 s after the container start \(misses: no Running jobs item names #7\) \[2\] .*\(failed: page closed\)/);
  match(text, /Station view at 2026-12-01T10:00:41\.000Z: Concurrent jobs "Concurrent jobs 0 busy of 2 Fixed"; 1 distinct Running jobs item\(s\): \[1\] "scripted o\/exec#8 shape · 1m" \(Issue #8, time 1m\)/);
  match(text, /E's jobs: shape job [0-9a-f-]+ of o\/exec#7: running/);
  match(text, /status: nibfin-host desk: service active$/);
  const none = runnerPushMissed({
    issue: 7, container: E, event: 'the container end', eventAt: START, windowMs: 20_000, reads: [], reloaded: true,
    last: { at: START, rows: [], excerpt: 'x' }, jobs: { issue: 7, jobs: [] }, host: 'h',
  });
  match(none, /^the count and items were seen but the Station view's document was reloaded; /);
  match(none, /no Concurrent jobs card; no item in the Running jobs list; view text: "x"/);
});

test("the quoted view text starts at E's number or a busy count", () => {
  equal(runnerExcerpt('Menu Host 1 busy of 2 end', 7), 'busy of 2 end');
  equal(runnerExcerpt('Menu o/exec#7 and more', 7), '#7 and more');
  equal(runnerExcerpt('Menu only', 7), '(no #7 or busy count in the view) Menu only');
  ok(runnerExcerpt(`busy of ${'x'.repeat(5000)} busy of`, 7).length <= 2000);
});

test('a missing Issue element of E says which items hold its link, title and number (R9.2)', () => {
  const url = 'https://github.com/o/exec/issues/7';
  const text = runnerIssueMissing({
    issue: 7,
    title: 'Fixture E',
    url,
    read: { at: START, count: 'Concurrent jobs 1 busy of 2', rows: [row(ITEM, { link: true }), row('scripted o/exec#8 shape', { link: false })] },
    waitedMs: 15_000,
    boundMs: 15_000,
    jobs: { issue: 7, jobs: [], error: 'HTTP 502' },
  });
  match(text, /^no element with a link to https:\/\/github\.com\/o\/exec\/issues\/7 and the title "Fixture E" was found within 15 s/);
  match(text, /\(E's link: yes, E's title: no, #7: yes\).*\(E's link: no, E's title: no, #7: no\)/);
  match(text, /E's jobs: the jobs of #7 could not be read: HTTP 502$/);
});

test('the Station view, status and the settings must name one Worker (R5.90)', () => {
  const other = 'https://nibfin-1.other.workers.dev';
  const judge = (o: Partial<Parameters<typeof judgeViewWorker>[1]> = {}) => {
    const c = new Check();
    judgeViewWorker(c, { text: view().text, reads: [host(), host()], settings: { value: { worker: `${WORKER}/` } }, owner: 'o', ...o });
    return c.problems;
  };
  deepEqual(judge(), []);
  match(judge({ owner: 'someone' }).join(), /^R5\.90: .*and no installation of someone$/);
  match(judge({ text: `o/private Worker ${other} Queued` }).join(), /^R5\.90: the Station view does not show https:\/\/nibfin-1\.test\.workers\.dev\/, the worker in nibfin-host's settings\.json; the Worker URLs it shows: https:\/\/nibfin-1\.other\.workers\.dev$/);
  // Both reads have the same problem, which is said once.
  const elsewhere = () => host((h) => (h.worker = other));
  deepEqual(judge({ reads: [elsewhere(), elsewhere()] }), [
    `R5.90: gh nibfin status --json beside the Station view: nibfin.workers lists ${other}, expected only ${WORKER}/, the worker in nibfin-host's settings.json`,
  ]);
  match(judge({ reads: [host(), host((h) => (h.revoked = true))] }).join(), /^R5\.90: .*nibfin\.source is gist, expected host$/);
  match(judge({ settings: { error: 'EACCES' } }).join(), /R5\.90: .*not compared with nibfin-host's settings\.json: EACCES/);
});

const JOB694 = '#694 · shape Running runnervmdxvd2-abc · offline · Waits for this host to come back, or to be taken back after the offline limit';

test('a Worker job-list row is never a local slot row, which the Live page still reads (R5.43)', () => {
  const idle = [1, 2, 3, 4].map((n) => row(`Scripted ${n} Idle`));
  const rows = [...idle, row(JOB694)];
  equal(slotRows(rows).map((r) => r.state).join(), 'idle,idle,idle,idle');
  // Jobs on another host, a commit job and a queued job.
  for (const t of ['#9 · deliver Running hostB · busy', 'o/exec abc1234f · deliver Running hostB · busy'])
    equal(slotRows([row(t)]).length, 0, t);
  equal(jobListRow('o/exec#9 · deliver Queued · Waits for a free Runner'), false);
  equal(jobListRow('claude-1 busy #967 Scope Deliver 0:12'), false);
  equal(jobListRow('Scripted 1 Idle'), false);
  deepEqual(
    slotRows([row('Scripted Runners Scripted 1 Idle'), row('Scripted 1 Idle', { within: 0 }), row('All Idle Busy Offline')]).map((r) => r.text),
    ['Scripted 1 Idle'],
  );
});
