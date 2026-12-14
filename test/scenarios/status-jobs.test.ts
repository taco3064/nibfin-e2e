// status-jobs over a fake host, Worker and GitHub: how the queued and running jobs are read from
// `status`, what each situation expects of them, and what the scenario leaves behind.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { holdTitle } from '../../scenarios/lib/hold.ts';
import { Check } from '../../scenarios/lib/check.ts';
import {
  judgeOffline,
  judgeQueued,
  judgeRunning,
  placeUnlisted,
  readTextJobs,
  readWorkerJobs,
} from '../../scenarios/management/status-job-checks.ts';
import type { Seen, TextNames, UnlistedFacts, WantedJob } from '../../scenarios/management/status-job-checks.ts';
import { WAITING_TITLE, runStatusJobs } from '../../scenarios/management/status-jobs.ts';
import { EXEC, PEER, contextOf, setup } from './kit.ts';
import { WORKER, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

const HOST = 'desk-1a2b3c4d';
const NAMES: TextNames = { titles: [holdTitle(600), WAITING_TITLE], repos: [EXEC, PEER], host: HOST };
const SHAPE: WantedJob = { repo: EXEC, issue: 12, stage: 'shape' };

type Item = Record<string, unknown>;

const stdout = (jobs: Item[] | undefined, worker: Item = {}, online = false) =>
  JSON.stringify({
    host: {},
    nibfin: {
      path: 'worker', source: 'host', host: 'present',
      workers: [{ url: `${WORKER}/`, hosts: [{ name: HOST, online }], repos: [], ...(jobs ? { jobs } : {}), ...worker }],
    },
  });

const seen = (jobs: Item[] | undefined, text: string, online = false): Seen => ({
  json: { value: readWorkerJobs(stdout(jobs, {}, online), WORKER) },
  text: { value: text },
});

const problems = (judge: typeof judgeRunning, s: Seen, want: WantedJob = SHAPE) => {
  const c = new Check();
  judge(c, s, want, NAMES);
  return c.problems.join('\n');
};

const running: Item = { repo: EXEC, issue: 12, stage: 'shape', state: 'running', host: HOST, online: true };
const queuedJob: Item = { repo: EXEC, issue: 12, stage: 'shape', state: 'queued', waiting: 'NO_SLOT' };
const left: Item = { ...running, online: false, waiting: 'HOST_OFFLINE' };
const routeJob: Item = { repo: EXEC, issue: 12, stage: 'route', state: 'queued', waiting: 'EARLIER_JOB' };

const RUNNING_TEXT = `${EXEC}#12 shape running on ${HOST}`;
const QUEUED_TEXT = `${EXEC}#12 shape queued: no free slot`;
const OFFLINE_TEXT = `${EXEC}#12 shape running on ${HOST}, waits for its host to come back`;

test('each situation passes with its facts in JSON and in text', () => {
  equal(problems(judgeRunning, seen([running], RUNNING_TEXT, true)), '');
  equal(problems(judgeQueued, seen([queuedJob], QUEUED_TEXT, true)), '');
  equal(problems(judgeOffline, seen([left], OFFLINE_TEXT)), '');
  // A job of a commit is accepted and ignored, as are jobs of other Repositories with the same number.
  const others = [{ repo: EXEC, sha: 'abc1234', stage: 'review', state: 'queued' }, { ...running, repo: PEER, host: 'elsewhere' }];
  equal(problems(judgeRunning, seen([...others, running], `${PEER}#12 shape running on elsewhere\n${RUNNING_TEXT}`, true)), '');
});

test('JSON: a missing job, Repository, Issue, stage, host or reason fails, and so does a host on a queued job', () => {
  const json = (judge: typeof judgeRunning, jobs: Item[] | undefined, text: string) => problems(judge, seen(jobs, text));
  match(json(judgeRunning, undefined, RUNNING_TEXT), /^R5\.43: .*gh nibfin status --json: expected the shape job of o\/exec#12 .*it is not listed: the Worker's entry in nibfin\.workers has no `jobs` field$/);
  match(json(judgeRunning, [], RUNNING_TEXT), /not listed: the Worker's job list has no job of o\/exec#12$/);
  for (const other of [{ repo: PEER }, { issue: 13 }])
    match(json(judgeRunning, [{ ...running, ...other }], RUNNING_TEXT), /not listed: the Worker's job list has no job of o\/exec#12$/);
  match(json(judgeRunning, [routeJob], RUNNING_TEXT), /not listed: the Worker's job list has only the stage\(s\) route of o\/exec#12$/);
  match(json(judgeRunning, [{ ...running, host: 'other' }], RUNNING_TEXT), /the host desk-1a2b3c4d; its entry in the Worker's job list is \{.*"host":"other"/);
  match(json(judgeRunning, [{ ...running, host: undefined }], RUNNING_TEXT), /its entry in the Worker's job list is/);
  match(json(judgeQueued, [{ ...queuedJob, waiting: '' }], QUEUED_TEXT), /no host, a waiting reason; its entry/);
  match(json(judgeQueued, [{ ...queuedJob, host: HOST }], QUEUED_TEXT), /no host, a waiting reason; its entry/);
  match(json(judgeOffline, [{ ...left, waiting: undefined }], OFFLINE_TEXT), /a waiting reason; its entry/);
  equal(json(judgeQueued, [{ repo: EXEC, issue: 12, stage: 'shape', waitingReason: { code: 'X' } }], QUEUED_TEXT), '');
  match(problems(judgeOffline, seen([left], OFFLINE_TEXT, true)), /^R5\.43: .*nibfin\.workers\[\]\.hosts shows desk-1a2b3c4d online, expected offline$/);
});

test('the Worker that status could not read fails with the original error', () => {
  const read = (worker: Item) => () => readWorkerJobs(stdout([running], worker), WORKER);
  rejectsWith(read({ statusError: { code: 'worker_unreachable', message: 'HTTP 500' } }), /could not be read: worker_unreachable: HTTP 500/);
  rejectsWith(read({ url: 'https://other.test' }), /nibfin\.workers does not list https:\/\/nibfin-1\.test\.workers\.dev/);
  const c = new Check();
  judgeRunning(c, { json: { error: 'status exited 1: boom' }, text: { value: RUNNING_TEXT } }, SHAPE, NAMES);
  deepEqual(c.problems, ['R5.43: a job running on this host: gh nibfin status --json: status exited 1: boom']);
});

test('the Worker entry tells a missing job list from an empty one and from one with items', () => {
  const read = (jobs: Item[] | undefined, worker: Item = {}) => readWorkerJobs(stdout(jobs, worker), WORKER);
  const queue = { queued: 2, running: 1, hostsOnline: 1, hostsTotal: 1 };
  const absent = read(undefined, { queue, diagnostics: [{ repo: EXEC, stage: 'shape' }] });
  deepEqual([absent.list, absent.jobs, absent.queue], ['absent', [], { queued: 2, running: 1 }]);
  equal(read(undefined, { jobs: null }).list, 'absent');
  deepEqual([read([]).list, read([]).jobs], ['empty', []]);
  deepEqual([read([running]).list, read([running]).jobs.length], ['items', 1]);
  deepEqual(read(undefined, { queueError: { code: 'q', message: 'HTTP 500' } }).queue, { error: 'q: HTTP 500' });
  deepEqual(read(undefined).queue, { error: 'status prints no queue and no queueError' });
  const dropped = read([], { jobsError: { code: 'bad_entry', message: '1 left out' } });
  equal(dropped.jobsError, 'bad_entry: 1 left out');
  const judged = (value: ReturnType<typeof read>, unlisted?: string) =>
    problems(judgeRunning, { json: { value }, text: { value: RUNNING_TEXT }, unlisted });
  match(judged(dropped), /job list has no job of o\/exec#12; jobsError bad_entry: 1 left out$/);
  match(judged(read(undefined, { jobs: 'soon' })), /has a `jobs` field that is no list but a string$/);
  match(judged(absent, 'THE FACTS'), /has no `jobs` field; THE FACTS$/);
  match(problems(judgeRunning, { json: { value: absent }, text: { value: '' }, unlisted: 'THE FACTS' }), /--json: .*; THE FACTS\n.*it has no lines of that job; THE FACTS$/);
});

const OLD = '1'.repeat(40);
const NEW = '2'.repeat(40);
const NEWER = '3'.repeat(40);
const DIGEST = 'sha256:' + 'd'.repeat(64);

test('a Worker without a job list is run state only when its build is behind the latest image', () => {
  const image = { digest: DIGEST, newSha: NEW, commits: [NEWER, NEW, OLD] };
  const place = (facts: Partial<UnlistedFacts>) => placeUnlisted({ build: { commit: OLD }, image, queue: { queued: 2, running: 1 }, ...facts });
  const behind = place({});
  equal(behind.behind, true);
  for (const fact of [OLD, NEW, DIGEST, "the Worker's place: behind", 'shows 2 queued and 1 running']) ok(behind.text.includes(fact), fact);
  const current = place({ build: { commit: NEW } });
  equal(current.behind, false);
  match(current.text, new RegExp(`names the commit ${NEW}; .*of the commit ${NEW}; the Worker's place: current;`));
  for (const [facts, why] of [
    [{ build: { commit: null } }, /names no commit; .*unmatched: it names no commit/],
    [{ build: { commit: 'abc' } }, /unmatched: "abc" is not a full commit SHA/],
    [{ build: { commit: NEWER } }, /unmatched: 3+ is newer than/],
    [{ build: { error: 'GET /live returned 500: boom' } }, /could not be read: GET \/live returned 500: boom; .*of the commit 2+; .*unmatched/],
    [{ image: { digest: DIGEST, error: 'GHCR token request returned 503' } }, /names the commit 1+; .*sha256:d+ could not be found: GHCR token request returned 503; .*unmatched/],
  ] as const) {
    const out = place(facts);
    equal(out.behind, false);
    match(out.text, why);
    match(out.text, /shows 2 queued and 1 running/);
  }
  match(place({ queue: { error: 'q: HTTP 500' } }).text, /queue counts .*could not be read: q: HTTP 500$/);
});

function rejectsWith(run: () => unknown, pattern: RegExp) {
  let error: unknown;
  try {
    run();
  } catch (e) {
    error = e;
  }
  match(String(error), pattern);
}

test('text: a missing Repository, Issue, stage, host or reason fails', () => {
  const text = (judge: typeof judgeRunning, jobs: Item, t: string) => problems(judge, seen([jobs], t));
  const none = /gh nibfin status: the text output was expected to show .*it has no lines of that job/;
  match(text(judgeRunning, running, `${PEER}#12 shape running on ${HOST}`), none);
  match(text(judgeRunning, running, `${EXEC}#120 shape running on ${HOST}`), none);
  match(text(judgeRunning, running, `${EXEC}#12 running on ${HOST}`), none);
  match(text(judgeRunning, running, `${EXEC}#12 route queued on ${HOST}`), /only job lines of the stage\(s\) route for o\/exec#12/);
  match(text(judgeRunning, running, `${EXEC}#12 shape running on other`), /lack the host desk-1a2b3c4d: "o\/exec#12 shape running on other"/);
  for (const bare of [
    `${EXEC}#12 shape queued`,
    `job ${EXEC}#12 shape scripted queued since 2026-12-04T10:00:00Z (job ${jobId(2)}), 5m ago`,
    `${EXEC}#12 shape waiting since 10:00:05`,
    `${EXEC}#12 shape queued, no host yet\n  waiting:`,
  ])
    match(text(judgeQueued, queuedJob, bare), /the job's lines lack a waiting reason/, bare);
  for (const why of ['no free slot', 'NO_SLOT', 'waiting for the route job', 'waiting on route', 'waits for the shape job'])
    equal(text(judgeQueued, queuedJob, `${EXEC}#12 shape queued, ${why}`), '', why);
  match(text(judgeOffline, left, `${EXEC}#12 shape running on ${HOST} (offline)`), /lack a waiting reason/);
  // The reason must stand on the job's own lines, never only on a heading.
  match(text(judgeQueued, queuedJob, `no free slot for ${EXEC}\n  #12 shape queued`), /lack a waiting reason/);
});

test('text: any layout that ties the facts to one job passes, and facts spread over jobs do not', () => {
  const offline = (t: string) => problems(judgeOffline, seen([left], t));
  equal(offline(`Host ${HOST} offline\n  ${EXEC}\n    #12 ${holdTitle(600)}\n      shape running: its host is offline`), '');
  equal(offline(`${EXEC}#12 ${holdTitle(600)}\n  stage: shape\n  host: ${HOST}\n  waiting: its host is offline`), '');
  equal(offline(`${EXEC}#12 [scope, pause]\n  shape running on ${HOST}\n    waiting: the host is offline`), '');
  // The title of the fixture Issue is no reason.
  match(offline(`${EXEC}#12 ${holdTitle(600)}\n  shape running on ${HOST}`), /lack a waiting reason/);
  match(offline(`${EXEC}#12 shape running on ${HOST}\n${EXEC}#12 shape running, its host is gone`), /lack a waiting reason/);
  // A review in a Repository's name is no stage.
  const repo = 'june/review-sandbox';
  const parts = readTextJobs(`${repo}#12 shape queued: busy`, { repo, issue: 12, stage: 'shape' }, NAMES);
  deepEqual(parts.stages, ['shape']);
});

test('only the shape job is judged beside a queued route job of the same Issue, in either order', () => {
  const layouts: Record<string, (shape: string | undefined, route: string) => string[]> = {
    flat: (shape, route) => [...(shape === undefined ? [] : [`  ${EXEC}#12 ${shape}`]), `  ${EXEC}#12 ${route}`],
    grouped: (shape, route) => [`  ${EXEC}#12`, ...(shape === undefined ? [] : [`    ${shape}`]), `    ${route}`],
    nested: (shape, route) => [`  ${EXEC}#12`, ...(shape === undefined ? [] : [`    ${shape}`]), `    ${route.replace(', ', '\n      waits for ')}`],
  };
  const withReason = `shape running on ${HOST}, waiting: its host is offline`;
  const without = `shape running on ${HOST}`;
  for (const [layout, lines] of Object.entries(layouts))
    for (const reversed of [false, true])
      for (const reason of ['an earlier job runs first', 'waits behind the shape job']) {
        const route = `route queued, ${reason} on ${HOST}`;
        const run = (shape: string | undefined, item: Item | undefined) => {
          const text = lines(shape, route);
          if (reversed && shape !== undefined) {
            const head = layout === 'flat' ? [] : text.splice(0, 1);
            const at = text.findIndex((l) => l.includes('route queued'));
            text.unshift(...text.splice(at));
            text.unshift(...head);
          }
          const jobs = [...(item ? [item] : []), routeJob];
          return problems(judgeOffline, seen(reversed ? jobs.reverse() : jobs, text.join('\n')));
        };
        const at = `${layout}, ${reversed ? 'route first' : 'shape first'}, ${reason}`;
        equal(run(withReason, left), '', at);
        const missing = run(without, { ...left, waiting: undefined });
        match(missing, /--json: .*a waiting reason; its entry/, at);
        match(missing, /text output .*lack a waiting reason/, at);
        const gone = run(undefined, undefined);
        match(gone, /--json: .*not listed: the Worker's job list has only the stage\(s\) route/, at);
        match(gone, /text output .*it has no lines of that job/, at);
      }
  equal(problems(judgeOffline, seen([left, { ...routeJob, waiting: undefined }], `${OFFLINE_TEXT}\n${EXEC}#12 route queued`)), '');
});

test('a line below another job belongs to that job, whatever its reason says', () => {
  const route = { ...routeJob, host: HOST };
  const reasons = ['an earlier shape job runs first', 'behind the shape job', 'blocked by shape', 'because: the shape job runs', `shape of ${EXEC}#12 runs first on ${HOST}`];
  const layouts: Record<string, (shape: boolean, reason: string) => string[]> = {
    flat: (shape, reason) => [...(shape ? [`${EXEC}#12 shape running on ${HOST}`] : []), `${EXEC}#12 route queued on ${HOST}`, `  ${reason}`],
    grouped: (shape, reason) => [`${EXEC}#12`, ...(shape ? [`  shape running on ${HOST}`] : []), `  route queued on ${HOST}`, `    ${reason}`],
    byHost: (shape, reason) => [`Host ${HOST} offline`, `  ${EXEC}#12`, ...(shape ? ['    shape running'] : []), '    route queued', `      ${reason}`],
    otherIssue: (shape, reason) => [...(shape ? [`${EXEC}#12 shape running on ${HOST}`] : []), `${EXEC}#13 route queued on ${HOST}`, `  #12: ${reason}`],
  };
  for (const [layout, lines] of Object.entries(layouts))
    for (const reason of reasons) {
      const at = `${layout}, ${reason}`;
      const without = problems(judgeOffline, seen([{ ...left, waiting: undefined }, route], lines(true, reason).join('\n')));
      match(without, /text output .*lack a waiting reason/, at);
      const gone = problems(judgeOffline, seen([route], lines(false, reason).join('\n')));
      match(gone, /text output .*it has no lines of that job/, at);
      for (const judge of [judgeQueued, judgeRunning])
        match(problems(judge, seen([route], lines(false, reason).join('\n'))), /text output .*it has no lines of that job/, at);
    }
  // A line below the Shape job that names another stage is still the Shape job's reason.
  equal(problems(judgeOffline, seen([left], `${OFFLINE_TEXT.split(',')[0]}\n  behind the route job`)), '');
});

test('a job line is identified by its own subject, not by an Issue its reason names', () => {
  const outputs = {
    'another Repository': [`${EXEC}#12 route queued, waits for an earlier job`, `${PEER}#7 shape queued, waits for ${EXEC}#12 on ${HOST}`],
    'a bare number of another Repository': [`${PEER}#12 shape queued, waits for ${EXEC}#12 on ${HOST}`],
    'another Repository as heading': [PEER, `  #12 shape queued, waits for ${EXEC}#12 on ${HOST}`],
    'another Repository on an Issue heading': [`${PEER}#7`, `  shape queued, waits for ${EXEC}#12 on ${HOST}`],
    'a hidden Repository': [`<owner>/another-repository#7 shape queued, waits for ${EXEC}#12 on ${HOST}`],
    'another Issue': [`${EXEC}#13 shape queued, waits for #12 on ${HOST}`],
    'another Issue under its Repository': [EXEC, `  #13 shape queued, waits for #12 on ${HOST}`],
    'another Issue as heading': [`${EXEC}#13`, `  shape queued, waits for #12 on ${HOST}`],
    'another Issue as heading, written without #': [`${EXEC} 13`, `  shape queued, waits for #12 on ${HOST}`],
    'another Issue, written without #': [`${EXEC} 13 shape queued, waits for ${EXEC} 12 on ${HOST}`],
  };
  for (const [what, lines] of Object.entries(outputs))
    match(problems(judgeOffline, seen([left], lines.join('\n'))), /text output .*it has no lines of that job/, what);
  const without = [`${EXEC}#12 shape running on ${HOST}`, `${EXEC}#13 shape queued, waits for #12 on ${HOST}`];
  match(problems(judgeOffline, seen([left], without.join('\n'))), /text output .*lack a waiting reason/);
  // The expected job may itself name another Issue or Repository in its reason, in any of these layouts.
  for (const text of [
    `${EXEC}#12 shape running on ${HOST}, waits for ${PEER}#7`,
    `${EXEC}\n  #12 shape running on ${HOST}, waits for ${PEER}#7`,
    `${EXEC}#12\n  shape running on ${HOST}, waits for #13`,
    `${EXEC}: 2 jobs\n  #12 shape running on ${HOST}, waits for its host`,
    `Host ${HOST} offline: 2 jobs\n  shape ${EXEC} 12 waits for its host`,
    `#12 shape ${EXEC} running on ${HOST}, waits for its host`,
  ])
    equal(problems(judgeOffline, seen([left], text)), '', text);
});

test('the for of a duration gives no waiting reason', () => {
  const queued = (t: string) => problems(judgeQueued, seen([queuedJob], `${EXEC}#12 shape ${t}`));
  for (const bare of [
    'queued for 5m',
    'waiting for 5m',
    'queued, waiting for 2 minutes',
    'queued for about 1h 5m',
    'queued for 1 hour and 5 minutes',
    'waiting for 00:05:00',
    'queued for about 5 minutes',
    'queued about 5 minutes ago',
    'queued less than a minute ago',
    'queued for less than a minute',
    'queued for a minute',
    'queued for half an hour',
    'queued for an hour and a half',
    'queued a few seconds ago',
    'waiting about 5m',
    'waiting for a minute',
    'waiting for an hour',
  ])
    match(queued(bare), /text output .*lack a waiting reason/, bare);
  for (const bare of ['for 5m', ', started about 5 minutes ago', ', started 5m ago', 'for less than a minute'])
    match(problems(judgeOffline, seen([left], `${EXEC}#12 shape running on ${HOST} ${bare}`)), /text output .*lack a waiting reason/, bare);
  for (const why of [
    `waits for ${HOST}`,
    'waiting for the route job',
    'waiting for a free slot',
    'waiting for a free slot for about a minute',
    `waiting for ${HOST} for 5m`,
    `waiting for ${HOST} about 5m`,
    'queued for 5m: no free slot',
  ])
    equal(queued(why), '', why);
});

test('words that only join the facts of a job give no waiting reason', () => {
  const queued = (t: string) => problems(judgeQueued, seen([queuedJob], t));
  const offline = (t: string) => problems(judgeOffline, seen([left], t));
  const waiting = [
    `shape of ${EXEC}#12 queued`,
    `shape job of ${EXEC}#12 queued`,
    `shape for ${EXEC}#12 queued`,
    `${EXEC}#12 shape is queued`,
    `${EXEC}#12 shape job is currently queued`,
    `${EXEC}#12 shape is still waiting`,
    `${EXEC}#12 (shape) is queued`,
    `shape job for Issue #12 in ${EXEC} queued`,
    `shape job of the Issue 12 of ${EXEC} is queued`,
    `${EXEC}#12 shape queued for ${EXEC}#12`,
  ];
  for (const bare of waiting) {
    match(queued(bare), /text output .*lack a waiting reason/, bare);
    equal(queued(`${bare}: no free slot`), '', bare);
  }
  for (const bare of [
    `shape of ${EXEC}#12 running on ${HOST}`,
    `shape job of ${EXEC}#12 running on ${HOST} (offline)`,
    `${EXEC}#12 shape is running on ${HOST}`,
    `${EXEC}#12 shape is on ${HOST}`,
  ]) {
    match(offline(bare), /text output .*lack a waiting reason/, bare);
    equal(offline(`${bare}, its host is offline`), '', bare);
  }
  for (const why of ['waits for ${HOST}', 'waiting for the route job', 'its host is offline', 'is behind an earlier job'])
    equal(offline(`shape of ${EXEC}#12 running on ${HOST}: ${why.replace('${HOST}', HOST)}`), '', why);
});

test('articles, auxiliaries and prepositions around the facts give no waiting reason', () => {
  const queued = (t: string) => problems(judgeQueued, seen([queuedJob], t));
  const offline = (t: string) => problems(judgeOffline, seen([left], t));
  for (const bare of [
    `the shape job of ${EXEC}#12 is queued`,
    `${EXEC}#12 in stage shape is queued`,
    `${EXEC}#12 in the stage shape is queued`,
    `${EXEC}#12 is in stage shape, queued`,
    `${EXEC}#12 shape was queued 5m ago`,
    `${EXEC}#12 shape has been queued for 5m`,
    `${EXEC}#12 shape has now been waiting for 5m`,
    `${EXEC}#12 shape: is already queued`,
    `${EXEC}#12 shape queued and has been for 5m`,
    `this job is queued: ${EXEC}#12 shape`,
    `${EXEC}#12 shape is waiting in the stage shape`,
  ]) {
    match(queued(bare), /text output .*lack a waiting reason/, bare);
    equal(queued(`${bare}: no free slot`), '', bare);
  }
  for (const bare of [
    `the shape job of ${EXEC}#12 is running on ${HOST}`,
    `shape job of ${EXEC}#12 running on the host ${HOST}`,
    `shape job of ${EXEC}#12 running on its host ${HOST}`,
    `${EXEC}#12 shape was running on ${HOST}`,
    `${EXEC}#12 shape has been running on the host ${HOST} for an hour`,
  ]) {
    match(offline(bare), /text output .*lack a waiting reason/, bare);
    for (const why of ['its host is offline', 'the host is offline', 'waits for the host', `waits for ${HOST}`, 'waiting for the route job', 'waiting: host offline', `waiting on ${HOST}`, 'no free slot'])
      equal(offline(`${bare}: ${why}`), '', `${bare}: ${why}`);
  }
});

test('the labels of an Issue make its line no job line and give no waiting reason', () => {
  for (const labels of ['[scope]', '[scope, pause]', '(pause, scope)', 'labels: scope, pause', 'scope, pause']) {
    const grouped = (shape: string) => problems(judgeOffline, seen([left], `${EXEC}#12 ${labels}\n  ${shape}`));
    equal(grouped(`shape running on ${HOST}: its host is gone`), '', labels);
    match(grouped(`shape running on ${HOST}`), /text output .*lack a waiting reason/, labels);
    match(problems(judgeOffline, seen([left], `${EXEC}#12 ${labels} shape running on ${HOST}`)), /text output .*lack a waiting reason/, labels);
  }
});

// --- The scenario ----------------------------------------------------------------------------

interface World {
  /** Changes the Worker's list as status gives it. */
  jobs(list: Item[]): Item[];
  /** Changes one line of the text output. */
  line(text: string, item: Item): string;
  /** Runs at every sleep of the scenario. */
  onSleep(): void;
  /** Whether the hold's Shape job and the second Issue's route job ever start. */
  starts: { hold: boolean; route: boolean };
}

const SECRET = 'o/secret-plan';

/** A host that starts the hold's job, runs the second Issue's route job and keeps its Shape job queued. */
function scenario(opts: { list?: boolean } = {}) {
  const h = setup();
  const n = h.nibfin;
  const world: World = { jobs: (l) => l, line: (t) => t, onSleep: () => {}, starts: { hold: true, route: true } };
  const issue = (repo: string, title: string) => h.repo(repo).issues.find((i) => i.title === title);
  let hold: FakeContainer | undefined;
  const list = (): Item[] => {
    const items: Item[] = [{ repo: SECRET, issue: 3, stage: 'deliver', state: 'queued', waiting: 'NO_SLOT' }];
    if (hold && hold.endedAt === undefined) {
      const online = n.service === 'active';
      items.push(
        { repo: EXEC, issue: hold.issue, stage: 'shape', state: 'running', host: n.name, online, ...(online ? {} : { waiting: 'HOST_OFFLINE' }) },
        { repo: EXEC, issue: hold.issue, stage: 'route', state: 'queued', waiting: 'EARLIER_JOB' },
      );
    }
    const second = issue(PEER, WAITING_TITLE);
    if (second?.state === 'open') items.push({ repo: PEER, issue: second.number, stage: 'shape', state: 'queued', waiting: 'NO_SLOT' });
    return world.jobs(items);
  };
  const textLine = (j: Item) =>
    `  ${String(j.repo)}#${String(j.issue)} ${String(j.stage)} ${String(j.state)}${j.host ? ` on ${String(j.host)}` : ''}${j.waiting ? `, waiting: ${String(j.waiting)}` : ''}`;
  if (opts.list !== false) {
    n.workerJobs = list;
    n.text = () => [`Worker ${n.worker}`, ...list().map((j) => world.line(textLine(j), j))].join('\n');
  } else {
    // The text of a product that shows only the jobs of this host.
    n.text = () => [`nibfin-host: ${n.name}`, ...n.jobs.map((j) => `  job ${j.repo}#${j.issue} ${j.stage} ${String(j.provider)} ${j.state}`)].join('\n');
  }
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    await sleep(ms);
    const first = issue(EXEC, holdTitle(600));
    if (first && !hold && world.starts.hold) {
      hold = { id: 'hold1', repo: EXEC, issue: first.number, job: jobId(2), stage: 'shape', provider: 'scripted', startedAt: h.kit.now() };
      n.containers.push(hold);
      n.logs.set(hold.job, 'Round 1: Shape Author\n');
      n.jobs = [{ id: hold.job, repo: EXEC, issue: first.number, stage: 'shape', provider: 'scripted', state: 'running', startedAt: new Date(hold.startedAt).toISOString() }];
    }
    if (hold && first?.state === 'closed') {
      hold.endedAt ??= h.kit.now();
      hold.exitCode ??= 0;
      n.jobs = [];
    }
    const second = issue(PEER, WAITING_TITLE);
    if (second && world.starts.route && !n.containers.some((c) => c.repo === PEER))
      n.containers.push({ id: 'route1', repo: PEER, issue: second.number, job: jobId(3), stage: 'route', startedAt: h.kit.now(), endedAt: h.kit.now(), exitCode: 0 });
    world.onSleep();
  };
  const ctx = contextOf(h);
  mkdirSync(ctx.workPath('gh-nibfin', 'schema'), { recursive: true });
  const schema = (s: unknown) => writeFileSync(join(ctx.workPath('gh-nibfin', 'schema'), 'status.schema.json'), JSON.stringify(s));
  schema({ type: 'object' });
  const cleanups: (() => Promise<unknown>)[] = [];
  ctx.defer = (f) => void cleanups.push(f);
  const before = n.settings();
  /** The commit `/live` names and the image tag of each listed nibfin-core commit, newest first; the extra reads are recorded. */
  const live: { build: unknown; tags: Record<string, string>; reads: string[] } = {
    build: NEW,
    tags: { [NEW]: DIGEST, [OLD]: 'sha256:' + 'e'.repeat(64) },
    reads: [],
  };
  const github = h.kit.github;
  const rest: typeof github.rest = <T>(...args: Parameters<typeof github.rest>) => {
    const path = args[1];
    if (!path.startsWith('/repos/taco3064/nibfin-core/commits')) return github.rest<T>(...args);
    live.reads.push(path);
    return Promise.resolve({ status: 200, data: Object.keys(live.tags).map((sha) => ({ sha })) as T });
  };
  h.kit.github = { ...github, rest };
  ctx.github = h.kit.github;
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    live.reads.push(url);
    if (url === `${WORKER}/live`) return Response.json({ build: live.build });
    if (url.startsWith('https://ghcr.io/token')) return Response.json({ token: 'anonymous' });
    const digest = live.tags[url.split('/').at(-1) as string];
    return digest ? new Response(null, { headers: { 'docker-content-digest': digest } }) : new Response(null, { status: 404 });
  };
  const run = async () => {
    const out = await runStatusJobs(ctx, h.kit, fetchFn);
    for (const said of [out.reason, ...h.logs]) ok(!said.includes('secret-plan'), said);
    return out;
  };
  /** nibfin-host runs with its settings as before, and every fixture Issue is closed. */
  const clean = async () => {
    for (const f of cleanups) await f();
    equal(n.service, 'active');
    deepEqual(n.settings(), before);
    deepEqual([EXEC, PEER].flatMap((r) => h.repo(r).issues.filter((i) => i.state === 'open')), []);
  };
  const commands = () => h.calls.map((c) => c.argv.join(' ')).filter((c) => /^systemctl --user (stop|start|restart) /.test(c));
  /** Runs as the registered scenario does, where the only fetch given is the run's watched one. */
  const runWatched = () => {
    ctx.quota = { fetch: fetchFn, ghNibfin: () => {} };
    return runStatusJobs(ctx, h.kit);
  };
  return { h, n, ctx, world, schema, live, run, runWatched, clean, cleanups, commands, hold: () => hold };
}

test('R8.40: /live is read through the watched fetch, so a used-up quota there is seen', async () => {
  const t = scenario({ list: false });
  await t.runWatched();
  equal(t.live.reads.filter((r) => r.endsWith('/live')).length, 3);
  await t.clean();
});

test('the scenario passes when all three jobs are listed, and leaves the host as it was', async () => {
  const t = scenario();
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  deepEqual(t.live.reads, []);
  deepEqual(t.commands().map((c) => c.split(' ')[2]), ['restart', 'stop', 'restart']);
  deepEqual([t.n.restarts[0]?.slots, t.n.restarts[0]?.providers], [1, { scripted: {} }]);
  await t.clean();
  deepEqual(t.commands().map((c) => c.split(' ')[2]), ['restart', 'stop', 'restart', 'start']);
});

test('a product without the list of jobs fails and names each fixture job', async () => {
  const t = scenario({ list: false });
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /a job queued because no slot is free: .*expected the shape job of o\/peer#\d+ .*has no `jobs` field; the Worker's \/live names the commit 2+; .*the Worker's place: current; .*shows 0 queued and 0 running/);
  match(out.reason, /a job left on the stopped nibfin-host: .*expected the shape job of o\/exec#\d+ .*has no `jobs` field/);
  match(out.reason, /gh nibfin status: the text output .*it has no lines of that job; the Worker's \/live names the commit/);
  // The image's commit is found once, and /live is read for each of the three situations.
  equal(t.live.reads.filter((r) => r.startsWith('/repos/')).length, 1);
  equal(t.live.reads.filter((r) => r.endsWith('/live')).length, 3);
  match(out.reason, /a job running on this host: .*expected the shape job of o\/exec#\d+/);
  ok(!out.reason.includes('precondition'), out.reason);
  await t.clean();
});

test('a Worker without a job list that is behind the latest image leaves every situation not reached', async () => {
  const t = scenario({ list: false });
  t.live.build = OLD;
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: a job running on this host: the Worker runs a build behind the latest image/);
  for (const when of ['a job queued because no slot is free', 'a job left on the stopped nibfin-host'])
    ok(out.reason.includes(`${when}: the Worker runs a build behind`), out.reason);
  match(out.reason, /names the commit 1+; the latest image sha256:d+ is of the commit 2+; the Worker's place: behind; .*0 queued and 0 running/);
  ok(!out.reason.includes('R5.43:'), out.reason);
  await t.clean();

  // A failed status command stays a product fact beside it.
  const down = scenario({ list: false });
  down.live.build = OLD;
  const exec = down.h.kit.ghNibfin;
  down.h.kit.ghNibfin = async (args) => (args.length === 1 ? { code: 1, stdout: '', stderr: 'boom' } : exec(args));
  match((await down.run()).reason, /^R5\.43: a job running on this host: gh nibfin status: .*exited 1: stderr: boom.*; precondition not reached: /);
});

test('a Worker without a job list stays an R5.43 failure when its build cannot be placed', async () => {
  const none = scenario({ list: false });
  none.live.build = undefined;
  match((await none.run()).reason, /^R5\.43: .*names no commit; .*unmatched: it names no commit/);

  const untagged = scenario({ list: false });
  untagged.live.tags = { [OLD]: 'sha256:' + 'e'.repeat(64) };
  const out = await untagged.run();
  match(out.reason, /^R5\.43: .*could not be found: no nibfin-core main commit tag among the 1 read points at sha256:d+; .*unmatched/);
  ok(!out.reason.includes('precondition'), out.reason);
  await untagged.clean();
});

test('the re-reads go on while only the route job of the Issue has a reason', async () => {
  const t = scenario();
  /** When each shape job that waits was first listed as waiting. */
  const since = new Map<string, number>();
  const delayed: string[] = [];
  // Each waiting shape job gets its reason only a minute later; the route job has one from the start.
  t.world.jobs = (l) =>
    l.map((j) => {
      if (j.stage !== 'shape' || !j.waiting) return j;
      const key = String(j.repo);
      const first = since.get(key) ?? t.h.kit.now();
      since.set(key, first);
      if (t.h.kit.now() - first >= 60_000) return j;
      delayed.push(key);
      return { ...j, waiting: undefined };
    });
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  deepEqual([...new Set(delayed)].sort(), [EXEC, PEER]);

  const never = scenario();
  never.world.jobs = (l) => l.map((j) => (j.stage === 'shape' ? { ...j, waiting: undefined } : j));
  const start = never.h.kit.now();
  const failed = await never.run();
  match(failed.reason, /a job queued because no slot is free: .*a waiting reason; its entry/);
  match(failed.reason, /a job left on the stopped nibfin-host: .*a waiting reason; its entry/);
  ok(never.h.kit.now() - start >= 5 * 60_000);
  await never.clean();
});

test('a schema mismatch fails under R5.43 and names R5.47; a failed status command fails with its error', async () => {
  const t = scenario();
  t.schema({ type: 'object', properties: { schemaOfTomorrow: {} }, required: ['schemaOfTomorrow'] });
  match((await t.run()).reason, /^R5\.43: gh nibfin status --json does not match status\.schema\.json \(Proposal R5\.47\)/);

  const down = scenario();
  const exec = down.h.kit.ghNibfin;
  down.h.kit.ghNibfin = async (args) =>
    args.length === 1 && down.n.service !== 'active' ? { code: 1, stdout: '', stderr: `worker_unreachable: ${SECRET}` } : exec(args);
  const out = await down.run();
  match(out.reason, /^R5\.43: a job left on the stopped nibfin-host: gh nibfin status: gh nibfin status exited 1: stderr: worker_unreachable: <owner>\/another-repository/);
  await down.clean();
});

test('a situation that was not created is reported and never passes', async () => {
  const other = scenario();
  other.n.others = [{ name: 'laptop', online: true }];
  match((await other.run()).reason, /^precondition not reached: another host could take the jobs: host\(s\) laptop online/);
  deepEqual(other.commands(), []);

  const noHold = scenario();
  noHold.world.starts.hold = false;
  match((await noHold.run()).reason, /^precondition not reached: none of the three situations was created: timed out/);
  await noHold.clean();

  const noRoute = scenario();
  noRoute.world.starts.route = false;
  const out = await noRoute.run();
  match(out.reason, /^precondition not reached: a job queued because no slot is free: timed out after 300 s .*last seen: no route container$/);
  ok(noRoute.commands().some((c) => c.includes(' stop ')), 'the offline situation still runs');
  await noRoute.clean();

  const tookSlot = scenario();
  tookSlot.world.onSleep = () => {
    if (tookSlot.n.containers.some((c) => c.id === 'route1') && !tookSlot.n.containers.some((c) => c.id === 'shape2'))
      tookSlot.n.containers.push({ id: 'shape2', repo: PEER, issue: tookSlot.h.repo(PEER).issues.at(-1)?.number, job: jobId(4), stage: 'shape', startedAt: tookSlot.h.kit.now() });
  };
  tookSlot.world.jobs = (l) => l.filter((j) => j.repo !== PEER);
  match((await tookSlot.run()).reason, /^precondition not reached: a job queued because no slot is free: o\/peer#\d+ had a shape container/);

  const ended = scenario();
  ended.world.onSleep = () => {
    const c = ended.hold();
    if (c && ended.n.containers.some((x) => x.id === 'route1')) Object.assign(c, { endedAt: c.endedAt ?? ended.h.kit.now(), exitCode: 0 });
  };
  const late = await ended.run();
  match(late.reason, /a job queued because no slot is free: the hold job of o\/exec#\d+ had ended with success; a job left on the stopped nibfin-host: the hold job/);
  ok(!ended.commands().some((c) => c.includes(' stop ')));

  const finished = scenario();
  finished.world.jobs = (l) => {
    const c = finished.hold();
    if (c && finished.n.service !== 'active' && !finished.n.records.length)
      finished.n.records = [{ repo: EXEC, issue: c.issue, stage: 'shape', host: HOST, startedAt: new Date(c.startedAt).toISOString(), endedAt: new Date(finished.h.kit.now()).toISOString(), result: 'success' }];
    return finished.n.service === 'active' ? l : [];
  };
  match((await finished.run()).reason, /^precondition not reached: a job left on the stopped nibfin-host: not exercised: the Worker has a finished record of the shape job of o\/exec#\d+/);
  await finished.clean();
});

test('a stop that fails or leaves the service active is not reached, and the host is restored', async () => {
  for (const [answer, why] of [
    [{ code: 1, stdout: '', stderr: 'Unit is masked' }, /systemctl --user stop nibfin-host-1-e2e\.service exited 1: Unit is masked$/],
    [{ code: 0, stdout: '', stderr: '' }, /after the stop, systemctl --user is-active nibfin-host-1-e2e\.service exited 0 with active$/],
  ] as const) {
    const t = scenario();
    const exec = t.h.kit.exec;
    t.h.kit.exec = async (argv, o) => (argv.join(' ') === `systemctl --user stop ${t.n.unit}` ? answer : exec(argv, o));
    const out = await t.run();
    match(out.reason, /^precondition not reached: a job left on the stopped nibfin-host: /);
    match(out.reason, why);
    await t.clean();
  }
});

test('an Issue that cannot be closed is run state beside the result, and the other one is still closed', async () => {
  const t = scenario();
  const github = t.h.kit.github;
  const rest: typeof github.rest = (method, path, ...more) => {
    if (method === 'PATCH' && path.startsWith(`/repos/${EXEC}/issues/`)) return Promise.reject(new Error('HTTP 502'));
    return github.rest(method, path, ...more);
  };
  t.h.kit.github = { ...github, rest };
  // The slot is freed all the same, as a hold ends by itself.
  t.world.onSleep = () => {
    const c = t.hold();
    if (c && t.n.restarts.length > 1) {
      Object.assign(c, { endedAt: t.h.kit.now(), exitCode: 0 });
      t.n.jobs = [];
    }
  };
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^run state: closing o\/exec#\d+ failed: HTTP 502; the scenario had also passed: /);
  equal(t.h.repo(PEER).issues[0]?.state, 'closed');
});

test('an abort while nibfin-host is stopped closes the Issues, restores the settings and starts the host', async () => {
  const t = scenario();
  t.world.jobs = (l) => l.map((j) => ({ ...j, waiting: j.repo === PEER ? j.waiting : undefined }));
  t.world.onSleep = () => {
    if (t.n.service !== 'active') t.h.abort();
  };
  await rejects(t.run());
  await t.clean();
});

test('when the restore fails before its restart, the deferred start leaves the host running', async () => {
  const t = scenario();
  const exec = t.h.kit.exec;
  t.h.kit.exec = async (argv, o) =>
    argv.join(' ') === `systemctl --user restart ${t.n.unit}` && t.n.service !== 'active'
      ? { code: 1, stdout: '', stderr: 'bus gone' }
      : exec(argv, o);
  await rejects(t.run().then((o) => Promise.reject(new Error(o.reason))), /run state: restoring nibfin-host's settings failed: systemctl --user restart \S+ exited 1: bus gone/);
  equal(t.n.service, 'inactive');
  for (const f of t.cleanups) await f();
  equal(t.n.service, 'active');
});

test('a Worker outside the listed window is run state when the ancestry places it behind', () => {
  const far = 'f'.repeat(40);
  const image = { digest: DIGEST, newSha: NEW, commits: [NEWER, NEW, OLD] };
  const facts = { build: { commit: far }, image, queue: { queued: 2, running: 1 } };
  const alone = placeUnlisted(facts);
  equal(alone.behind, false);
  match(alone.text, /unmatched: f+ is not among the latest 3/);
  const placed = placeUnlisted({ ...facts, place: { at: 'behind' } });
  equal(placed.behind, true);
  match(placed.text, new RegExp(`names the commit ${far}; .*the Worker's place: behind; .*shows 2 queued`));
  const diverged = placeUnlisted({ ...facts, place: { at: 'unmatched', reason: 'the commits have diverged' } });
  equal(diverged.behind, false);
  match(diverged.text, /unmatched: the commits have diverged/);
});
