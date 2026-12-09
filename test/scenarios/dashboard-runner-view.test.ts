// The Runner view's pure checks (Proposal R9.5, R9.17, R9.18, R9.23): its rows, host, Worker, logins and
// timeline against `gh nibfin status --json`, the guide's order, a job's local log and the rows around
// fixture E's job. Every failure names what the view showed and what the source said (Proposal R1.14).
import { deepEqual, doesNotMatch, equal, match, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentContainers,
  busyRow,
  busySlot,
  endedEarly,
  firstLogLines,
  guideInOrder,
  guideSteps,
  idleRows,
  jobListRow,
  judgeDashboardLogin,
  judgeViewWorker,
  logProblem,
  rowsWithin,
  runnerExcerpt,
  runnerIssueMissing,
  runnerPushMissed,
  runnerStatusOf,
  runnerViewProblems,
  slotRows,
  timelineBar,
} from '../../scenarios/dashboard/runner-checks.ts';
import type { JudgeRead, RunnerRow, RunnerViewRead } from '../../scenarios/dashboard/runner-checks.ts';
import { Check } from '../../scenarios/lib/check.ts';
import type { IssueJob } from '../../scenarios/lib/issue-jobs.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost, jobId, WORKER } from './nibfin-host.ts';

const row = (text: string, extra: Partial<RunnerRow> = {}): RunnerRow => ({ text, stage: '', ...extra });

const host = (change: (h: FakeNibfinHost) => void = () => {}) => {
  const h = new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2, claude: 0 });
  change(h);
  return runnerStatusOf(h.status());
};

const PARTS = {
  machine: 'Podman on Linux State Running',
  link: 'nibfin-host desk-1a2b3c4d Connected to the Worker since 1 Dec 2026, 10:00',
  queue: 'Queued 0 Running 0 Hosts online 1 of 1 Registered 2',
  timeline: 'Last 24 hours No job of this host in the last 24 hours.',
};

/** The Runner view of two idle scripted slots as the Dashboard draws it, with parts replaced. */
function view(parts: Partial<typeof PARTS> = {}, o: Partial<Pick<RunnerViewRead, 'rows' | 'sections'>> = {}): RunnerViewRead {
  const p = { ...PARTS, ...parts };
  return {
    text: `${p.machine} ${p.link} Claude Logged in Nibfin Worker of o ${WORKER} ${p.queue} ${p.timeline}`,
    rows: o.rows ?? [row('Scripted 1 Idle'), row('Scripted 2 Idle'), row('Succeeded'), row('Failed')],
    sections: o.sections ?? { claude: 'Claude Logged in Log in…', codex: 'Codex Not logged in Log in…' },
  };
}

test('a Runner view that shows what status reports has no problem', () => {
  deepEqual(runnerViewProblems(view(), [host()]), []);
});

test('each slot needs one row with the state status gives it: idle, busy, offline or a wrong count (R9.5)', () => {
  const busy = [row('Scripted 1 Busy o/exec#7 · shape · 3m Open log'), row('Scripted 2 Idle')];
  const offline = [row('Scripted 1 Offline'), row('Scripted 2 Offline')];
  const withJob = host((h) => {
    h.jobs = [{ id: jobId(1), repo: 'o/exec', issue: 7, stage: 'shape', provider: 'scripted', state: 'running', startedAt: '2026-12-01T10:00:00Z' }];
  });
  deepEqual(runnerViewProblems(view({}, { rows: busy }), [withJob]), []);
  deepEqual(runnerViewProblems(view({}, { rows: busy }), [host((h) => (h.busy = { scripted: 1 }))]), []);
  deepEqual(runnerViewProblems(view({}, { rows: busy }), [host()]), [
    'R9.5: the Runner rows show 1 idle, 1 busy, 0 offline, status has 2 slot(s): 2 idle, 0 busy, 0 offline',
  ]);
  const down = host((h) => (h.link = { state: 'connecting' }));
  deepEqual(runnerViewProblems(view({ link: 'nibfin-host desk-1a2b3c4d Connecting to the Worker' }, { rows: offline }), [down]), []);
  match(runnerViewProblems(view({}, { rows: offline }), [host()])[0] ?? '', /show 0 idle, 0 busy, 2 offline/);
  match(runnerViewProblems(view({}, { rows: [row('Scripted 1 Idle')] }), [host()])[0] ?? '', /show 1 idle, 0 busy, 0 offline, status has 2 slot/);
  // A slot status could not read is never taken for one that agrees with the view.
  const unread = host((h) => {
    h.error = { code: 'machine_stopped', message: 'not running' };
    const status = h.status.bind(h);
    h.status = () => {
      const doc = status() as { host: { nibfinHost: { installed: unknown } } };
      doc.host.nibfinHost.installed = null;
      return doc;
    };
  });
  match(runnerViewProblems(view(), [unread])[0] ?? '', /^R9\.5: status could not give the slots: .*machine_stopped: not running/);
});

test('only the innermost element with one state is the row of a slot', () => {
  const rows = [
    row('Scripted Runners Scripted 1 Idle'),
    row('Scripted 1 Idle', { within: 0 }),
    row('All Idle Busy Offline'),
    row('claude-1 busy #7 Scope Shape 0:12'),
    row('Scope', { within: 3 }),
  ];
  deepEqual(
    slotRows(rows).map((r) => r.text),
    ['Scripted 1 Idle', 'claude-1 busy #7 Scope Shape 0:12'],
  );
});

test('the view agrees when it matches the status read before or after it, and a failure quotes both', () => {
  const one = host((h) => (h.busy = { scripted: 1 }));
  deepEqual(runnerViewProblems(view(), [one, host()]), []);
  deepEqual(runnerViewProblems(view(), [host(), one]), []);
  const both = host((h) => (h.busy = { scripted: 2 }));
  deepEqual(runnerViewProblems(view(), [one, both]), [
    'R9.5: the Runner rows show 2 idle, 0 busy, 0 offline, status has 2 slot(s): 1 idle, 1 busy, 0 offline' +
      ' | and against the later status: the Runner rows show 2 idle, 0 busy, 0 offline, status has 2 slot(s): 0 idle, 2 busy, 0 offline',
  ]);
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
  const problem = (sections: RunnerViewRead['sections'], change?: (h: FakeNibfinHost) => void) =>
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

test('the timeline area must be shown, and say why when the records could not be read (R9.5)', () => {
  const problem = (timeline: string, change?: (h: FakeNibfinHost) => void) =>
    runnerViewProblems(view({ timeline }), [host(change)]).join('; ');
  equal(problem(''), 'R9.5: no 24-hour timeline area is shown');
  const unread = (h: FakeNibfinHost) => (h.statusError = { code: 'worker_unreachable', message: 'HTTP 502' });
  equal(problem('Last 24 hours are not available. worker_unreachable: HTTP 502', unread), '');
  match(problem(PARTS.timeline, unread), /^R9\.5: the view does not say why the records are missing: .*worker_unreachable: HTTP 502$/);
});

const SETUP = 'Run gh nibfin setup once for your account: it creates your Nibfin App. Already done? Go on with step 2. Set up…';
const ADD = 'Run gh nibfin runner add <claude|codex> in the repository. It also completes Runners an interrupted add left. Add Claude Runners…';
const INIT = 'Run gh nibfin init in each repository that should use Nibfin.';

test('the guide is setup, runner add, init in this order, from its own steps (R9.18)', () => {
  const steps = (...items: string[]) => guideSteps([['Person', 'Repositories', 'Runners'], items]);
  deepEqual(steps(SETUP, ADD, INIT), ['setup', 'runner add', 'init']);
  equal(guideInOrder(steps(SETUP, ADD, INIT)), true);
  equal(guideInOrder(steps(ADD, SETUP, INIT)), false);
  deepEqual(steps(ADD, INIT), ['runner add', 'init']);
  equal(guideInOrder(steps(ADD, INIT)), false);
  equal(guideInOrder(steps(SETUP, ADD, ADD, INIT)), false);
  equal(steps(), undefined);
  equal(guideInOrder(undefined), false);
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

const RECORD: IssueJob = {
  repo: 'o/exec',
  issue: 7,
  stage: 'shape',
  state: 'done',
  startedAt: '2026-12-01T10:00:20Z',
  endedAt: '2026-12-01T10:08:40Z',
  result: 'success',
};

test("the timeline bar of a job names its Issue and stage with the record's times in one label (R9.5)", () => {
  const bar = 'o/exec#7 · shape · success · 10:00–10:08';
  equal(timelineBar(['Busy lanes', 'o/exec#8 · shape · success · 10:00–10:08', bar], RECORD), bar);
  // Another Issue's bar at the same time, another stage, other times, and two labels with one time each.
  equal(timelineBar(['o/exec#8 · shape · success · 10:00–10:08'], RECORD), undefined);
  equal(timelineBar(['o/exec#70 · shape · success · 10:00–10:08'], RECORD), undefined);
  equal(timelineBar(['o/exec#7 · route · success · 10:00–10:08'], RECORD), undefined);
  equal(timelineBar(['o/exec#7 · shape · success · 10:00–10:20'], RECORD), undefined);
  equal(timelineBar(['o/exec#7 shape 10:00', 'o/exec#7 shape 10:08'], RECORD), undefined);
});

const BUSY = 'Scripted 1 Busy o/exec#7 (opens GitHub) · shape · <1m Open log';

test('a Runner row is busy with E only with its number, Shape and a time (R9.23)', () => {
  deepEqual(busyRow([row(BUSY), row('Scripted 2 Idle')], 7), { row: BUSY, misses: [] });
  deepEqual(busyRow([row('Scripted 1 Busy o/exec#70 · shape · 3m')], 7).misses, ['no Runner row has both #7 and busy']);
  deepEqual(busyRow([row('o/exec#7 Busy Idle legend · shape · 3m')], 7).misses, ['no Runner row has both #7 and busy']);
  deepEqual(busyRow([row('Scripted 1 Busy #7 · deliver')], 7).misses, ['stage not Shape (read: "deliver")', 'no time']);
  deepEqual(busyRow([row('Scripted 1 Busy #7 Scope Shape 0:12', { stage: 'Scope' })], 7).misses, ['stage not Shape (read: "Scope")']);
});

test('after the job every slot has an idle row and none names E (R9.23)', () => {
  const idle = [row('Scripted 1 Idle'), row('Scripted 2 Idle'), row('Lane 1 · 1 job')];
  deepEqual(idleRows(idle, 7, 2), { misses: [] });
  deepEqual(idleRows(idle, 7, 3).misses, ['2 Runner row(s) with one state for 3 slot(s)']);
  match(idleRows([row(BUSY), row('Scripted 2 Idle')], 7, 2).misses.join('; '), /a row is busy: "Scripted 1 Busy.*a row holds #7/);
  deepEqual(idleRows([row('Scripted 1 Idle #7'), row('Scripted 2 Idle')], 7, 2).misses, ['a row holds #7']);
});

test('the rows are judged on fresh reads until they match or the window from the container event ends', async () => {
  const run = async (matchAt: number) => {
    let now = 5_000;
    const reads: JudgeRead[] = [];
    const at = await rowsWithin({
      read: async () => {
        now += 100;
        if (now < 7_000) throw new Error('page busy');
        return [row(now >= matchAt ? BUSY : 'Scripted 1 Idle')];
      },
      judge: (rows) => busyRow(rows, 7),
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
    /^harness: fixture E's job ended at 2026-12-01T10:00:50\.000Z, before the checks of a busy Runner were done at 2026-12-01T10:01:20\.000Z; nothing is asserted about the product \(.*exit code 1\)$/,
  );
});

test('a missed push names the container, each read, the rows, the view text, the jobs and status (R1.14)', () => {
  const text = runnerPushMissed({
    issue: 7,
    container: E,
    event: 'the container start',
    eventAt: START,
    windowMs: 20_000,
    reads: [
      { startedAt: START + 2_000, endedAt: START + 2_100, misses: ['no Runner row has both #7 and busy'] },
      { startedAt: START + 3_000, endedAt: START + 3_500, misses: [], error: 'page closed' },
    ],
    last: { at: START + 21_000, rows: [row('Succeeded'), row('Scripted 1 Idle')] },
    jobs: { issue: 7, jobs: [{ ...RECORD, state: 'running', id: jobId(1), endedAt: undefined, result: undefined }] },
    host: 'nibfin-host desk: service active',
  });
  match(text, /^not shown within 20 s; shape container cccccccccccc of o\/exec#7 \(job .*\), started 2026-12-01T10:00:20\.000Z; /);
  match(text, /reads: 2 read\(s\): \[1\] \+2\.0–\+2\.1 s after the container start \(misses: no Runner row has both #7 and busy\) \[2\] .*\(failed: page closed\)/);
  match(text, /Runner view at 2026-12-01T10:00:41\.000Z: 1 row\(s\) of one slot among 2 distinct row\(s\): \[1\] "Scripted 1 Idle" \(state idle, Issue none, time none\)/);
  match(text, /E's jobs: shape job [0-9a-f-]+ of o\/exec#7: running/);
  match(text, /status: nibfin-host desk: service active$/);
});

test("the quoted view text starts at E's number or a state word", () => {
  equal(runnerExcerpt('Menu Host Scripted 1 Busy end', 7), 'Busy end');
  equal(runnerExcerpt('Menu o/exec#7 and more', 7), '#7 and more');
  equal(runnerExcerpt('Menu only', 7), '(no #7 or state word in the view) Menu only');
  ok(runnerExcerpt(`idle ${'x'.repeat(5000)} idle`, 7).length <= 2000);
});

test('a missing Issue element of E says which rows hold its link, title and number (R9.2)', () => {
  const url = 'https://github.com/o/exec/issues/7';
  const text = runnerIssueMissing({
    issue: 7,
    title: 'Fixture E',
    url,
    read: { at: START, rows: [row(BUSY, { link: true }), row('Scripted 2 Idle', { link: false })] },
    waitedMs: 15_000,
    boundMs: 15_000,
    jobs: { issue: 7, jobs: [], error: 'HTTP 502' },
  });
  match(text, /^no element with a link to https:\/\/github\.com\/o\/exec\/issues\/7 and the title "Fixture E" was found within 15 s/);
  match(text, /\(E's link: yes, E's title: no, #7: yes\).*\(E's link: no, E's title: no, #7: no\)/);
  match(text, /E's jobs: the jobs of #7 could not be read: HTTP 502$/);
});

test('the Runner view, status, the settings and the gist must name one Worker (R5.89, R5.90)', () => {
  const other = 'https://nibfin-1.other.workers.dev';
  const judge = (o: Partial<Parameters<typeof judgeViewWorker>[1]> = {}) => {
    const c = new Check();
    const record = { workerUrl: WORKER, extraKeys: [], problems: [] };
    judgeViewWorker(c, { text: view().text, reads: [host(), host()], settings: { value: { worker: `${WORKER}/` } }, gist: { record }, ...o });
    return c.problems;
  };
  const gist = (workerUrl: string) => ({ record: { workerUrl, extraKeys: [], problems: [] } });
  deepEqual(judge(), []);
  deepEqual(judge({ gist: gist(other) }), [
    `R5.89: gh nibfin dashboard: the worker in nibfin-host's settings.json is ${WORKER}/, but workerUrl in the owner's gist is ${other}`,
  ]);
  match(judge({ gist: { error: 'GET /gists returned 403' } }).join(), /^R5\.89: .*cannot be compared with the owner's gist: GET \/gists returned 403$/);
  match(judge({ text: `o/private Worker ${other} Queued` }).join(), /^R5\.90: the Runner view does not show https:\/\/nibfin-1\.test\.workers\.dev\/, the worker in nibfin-host's settings\.json; the Worker URLs it shows: https:\/\/nibfin-1\.other\.workers\.dev$/);
  // Both reads have the same problem, which is said once.
  const elsewhere = () => host((h) => (h.worker = other));
  deepEqual(judge({ reads: [elsewhere(), elsewhere()] }), [
    `R5.90: gh nibfin status --json beside the Runner view: nibfin.workers lists ${other}, expected only ${WORKER}/, the worker in nibfin-host's settings.json`,
  ]);
  match(judge({ reads: [host(), host((h) => (h.revoked = true))] }).join(), /^R5\.90: .*nibfin\.source is gist, expected host$/);
  match(judge({ settings: { error: 'EACCES' } }).join(), /R5\.90: .*not compared with nibfin-host's settings\.json: EACCES/);
});

test('a Cloudflare login in the Dashboard output or the Runner view is quoted; the guide and an Issue title are none (R5.90)', () => {
  const login = 'Approve the Cloudflare sign-in: ABCD-1234';
  const judge = (o: Partial<Parameters<typeof judgeDashboardLogin>[1]>) => {
    const c = new Check();
    judgeDashboardLogin(c, { output: 'Dashboard: http://127.0.0.1:1/', pieces: [], rows: [], ...o });
    return c.problems;
  };
  deepEqual(judge({ pieces: ['Set up the Worker', 'each run asks for one Cloudflare approval'] }), []);
  match(judge({ output: `started\n${login}` }).join(), /^R5\.90: the output of gh nibfin dashboard shows a Cloudflare login in the line "Approve the Cloudflare sign-in: ABCD-1234"/);
  match(judge({ pieces: ['Runners', login] }).join(), /^R5\.90: the Runner view shows a Cloudflare login in the line "Approve/);
  deepEqual(judge({ pieces: [`#7 ${login}`, login], rows: [row(`Scripted 1 Busy o/exec#7 ${login} 3m`)] }), []);
});

const JOB694 = '#694 · shape Running runnervmdxvd2-abc · offline · Waits for this host to come back, or to be taken back after the offline limit';

test('a Worker job-list row is never a local Runner slot (R9.5, R5.43)', () => {
  const idle = [1, 2, 3, 4].map((n) => row(`Scripted ${n} Idle`));
  const rows = [...idle, row(JOB694)];
  equal(slotRows(rows).map((r) => r.state).join(), 'idle,idle,idle,idle');
  const four = runnerStatusOf(new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 4, claude: 0 }).status());
  deepEqual(runnerViewProblems(view({}, { rows }), [four]), []);
  // Busy local slots still count, beside a job-list row and with title words.
  const busy = row('Scripted 1 Busy o/exec#7 (opens GitHub) · shape · <1m Open log');
  equal(busySlot([busy, row(JOB694)], 7)?.text, busy.text);
  equal(busyRow([busy, row(JOB694)], 7).misses.length, 0);
  for (const t of ['e2e status jobs: wait for a free slot', 'it waits while running, queued #99'])
    equal(busySlot([row(`Scripted 1 Busy o/exec#12 ${t} · shape · 1m`), row(JOB694)], 12) !== undefined, true);
  // Jobs on another host, a commit job and a queued job.
  for (const t of ['#9 · deliver Running hostB · busy', 'o/exec abc1234f · deliver Running hostB · busy'])
    equal(slotRows([row(t)]).length, 0, t);
  equal(jobListRow('o/exec#9 · deliver Queued · Waits for a free Runner'), false);
  equal(jobListRow('claude-1 busy #967 Scope Deliver 0:12'), false);
  equal(jobListRow('Scripted 1 Idle'), false);
});

test('the R9.5 slots problem names the rows left out as job-list rows, capped', () => {
  const rows = [row('Scripted 1 Idle'), ...[1, 2, 3, 4].map((n) => row(`#${n} · shape Running hostB · offline`))];
  const p = runnerViewProblems(view({}, { rows }), [host()])[0] ?? '';
  match(p, /^R9\.5: the Runner rows show 1 idle, 0 busy, 0 offline, status has 2 slot\(s\): 2 idle, 0 busy, 0 offline; left out as Worker job-list rows: "#1 · shape/);
  match(p, /and 1 more$/);
  doesNotMatch(p, /#4 ·/);
});

test('the login judgement keeps the pieces of job-list rows out (R5.90)', () => {
  const title = '#694 · shape Approve the Cloudflare sign-in: ABCD-1234 Running hostB · offline · Waits for this host to come back';
  const c = new Check();
  judgeDashboardLogin(c, { output: 'ok', pieces: [title, title.replace('#694 · ', '')], rows: [row('Scripted 1 Idle'), row(title)] });
  deepEqual(c.problems, []);
  const d = new Check();
  judgeDashboardLogin(d, { output: 'ok', pieces: ['Approve the Cloudflare sign-in: ABCD-1234'], rows: [row('Scripted 1 Idle')] });
  equal(d.problems.length, 1);
});
