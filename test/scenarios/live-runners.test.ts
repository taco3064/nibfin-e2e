// live-page's judgement of the station data and grid (Proposal R9.57) and of a busy cell on the page
// (R9.11). The snapshots have the station form of the Live data: the shared count, the per-provider
// slots that repeat it and the jobs in list order. Their values and the rows are made up.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { RunnerRow } from '../../scenarios/dashboard/runner-checks.ts';
import { placeBuild } from '../../scenarios/lib/image.ts';
import { NIBFIN_REPOS, failureReason, judgeData } from '../../scenarios/site/live-page.ts';
import type { PlaceReads } from '../../scenarios/site/live-page.ts';
import {
  GRID_NOT_JUDGED,
  dataProblems,
  gridMismatch,
  jobName,
  judgeUnlisted,
  liveRunners,
  pageJobs,
  pageMissing,
  pageProblems,
  pageStep,
  runnerSummary,
  watchJobs,
  withoutWork,
  workerUrlOf,
} from '../../scenarios/site/live-runners.ts';
import type { LiveJob } from '../../scenarios/site/live-runners.ts';

const TITLE = 'Take a job back from an idle host that stays offline during review (#12)';
const job: LiveJob = { provider: 'claude', repo: 'taco3064/nibfin-core', issue: 891, title: TITLE, stage: 'deliver' };
const commit: LiveJob = { provider: 'claude', repo: 'taco3064/gh-nibfin', sha: 'abc1234', stage: 'cd-failure' };
const second: LiveJob = { ...job, provider: 'codex', issue: 892, title: 'Show the grid' };
/** A station of `total` concurrent jobs shared by two providers, each of which repeats the count. */
const station = (total: unknown, busy: unknown, jobs?: unknown, rest: object = { queued: 0, running: 1 }) => ({
  event: 'snapshot',
  result: {
    runners: {
      online: 1,
      total: 1,
      slots: ['claude', 'codex'].map((provider) => ({ provider, total, busy })),
      shared: { total, busy },
      jobs,
      ...rest,
    },
  },
});
/** A snapshot without `shared`, as an older Worker build sends it. */
const older = (jobs?: unknown) => ({
  event: 'snapshot',
  result: { runners: { slots: [{ provider: 'claude', total: 3, busy: 3 }], jobs, queued: 0, running: 3 } },
});
const row = (text: string, stage = ''): RunnerRow => ({ text, stage });
const card = row(`Job 1 Busy taco3064/nibfin-core#891 ${TITLE} Stage: deliver (claude)`);
const idle = row('Job 2 Idle');
const data = (s: unknown) => dataProblems(s, NIBFIN_REPOS).problems;
const unlisted = (s: unknown) => dataProblems(s, NIBFIN_REPOS).unlisted;

test('complete station data has no problem, and its providers are not added up', () => {
  const s = station(5, 2, [job, second]);
  deepEqual(dataProblems(s, NIBFIN_REPOS), { problems: [], unlisted: [] });
  match(runnerSummary([s], false, true), /^5 concurrent job\(s\), 2 busy, /);
  deepEqual(data(station(0, 0)), []);
  deepEqual(data(station(2, 2, [job, commit])), []);
});

test('more busy than total, or more jobs than busy cells, is no problem', () => {
  deepEqual(data(station(1, 3, [job])), []);
  deepEqual(data(station(5, 1, [job, second])), []);
  deepEqual(data(station(0, 1)), []);
});

test('a missing or malformed shared count and missing numbers are named', () => {
  match(data({ event: 'snapshot', result: {} }).join(), /result\.runners\) is missing/);
  for (const jobs of [[], [job]])
    deepEqual(dataProblems(older(jobs), NIBFIN_REPOS), {
      problems: [],
      unlisted: ["the station's concurrent jobs (runners.shared) are missing"],
    });
  match(data({ event: 'snapshot', result: { runners: { shared: [], queued: 0, running: 0 } } }).join(), /not an object/);
  const bad = data(station(1.5, undefined, [], { queued: -1 })).join('; ');
  for (const part of [/no total/, /no busy/, /runners\.queued/, /runners\.running/]) match(bad, part);
});

test('a busy cell needs its job and a job needs each of its facts', () => {
  match(data(station(3, 3, [])).join(), /^3 busy cell\(s\) and an empty job list.*Repository, Issue number, Issue title and stage/);
  match(data(station(3, 3, [job])).join(), /^3 busy cell\(s\) and 1 jobs entry\(s\)/);
  deepEqual(data(station(1, 1, [{ provider: 'claude', title: ' ' }])), [
    'a job of another Repository lacks its Repository, Issue number, Issue title, stage',
  ]);
  deepEqual(data(station(1, 1, [{ ...job, title: undefined }])), ['the job of taco3064/nibfin-core#891 lacks its Issue title']);
  // An entry beyond the busy cells is still judged for its facts.
  match(data(station(1, 0, [{ ...job, stage: '' }])).join(), /lacks its stage/);
});

test('an absent job list is told apart from an empty one and from a value that is no list', () => {
  for (const jobs of [undefined, null]) {
    equal(liveRunners(station(1, 0, jobs))?.jobsList, 'absent');
    const out = dataProblems(station(3, 3, jobs), NIBFIN_REPOS);
    deepEqual(out.problems, []);
    match(out.unlisted.join(), /^3 busy cell\(s\) and no job list \(runners\.jobs is absent\)/);
  }
  for (const jobs of [{}, 'x', 0]) equal(liveRunners(station(1, 0, jobs))?.jobsList, 'malformed');
  for (const jobs of [[], [job]]) deepEqual(unlisted(station(3, 3, jobs)), []);
  const malformed = data(station(1, 1, 'soon'));
  equal(malformed[0], 'runners.jobs is not a list');
  match(malformed[1] ?? '', /no job list \(runners\.jobs is not a list\)/);
  deepEqual(data(station(1, 0, 'soon')), ['runners.jobs is not a list']);
});

test('the page is judged for the complete jobs of the first busy cells, whatever their provider', () => {
  const numbers = (s: unknown) => pageJobs(s).map((j) => j.issue);
  deepEqual(numbers(station(5, 2, [job, second, commit])), [891, 892]);
  deepEqual(numbers(station(1, 3, [job, second])), [891]);
  deepEqual(numbers(station(5, 2, [{ ...job, stage: undefined }, second, commit])), [892]);
  deepEqual(numbers(older([job])), []);
});

test("the page's grid has one cell per concurrent job, as many busy as the data says", () => {
  const s = station(3, 1, [job]);
  equal(gridMismatch([card, idle, idle], s), undefined);
  equal(gridMismatch([card, idle], s), 'the page shows 2 cell(s), 1 busy; the data has 3, 1 busy');
  equal(gridMismatch([card, idle, idle, idle], s), 'the page shows 4 cell(s), 1 busy; the data has 3, 1 busy');
  equal(gridMismatch([idle, idle, idle], s), 'the page shows 3 cell(s), 0 busy; the data has 3, 1 busy');
  equal(gridMismatch([card, idle, row('Job 3 Offline')], s), 'the page shows 3 cell(s), 1 busy, 1 offline; the data has 3, 1 busy');
  // The title's "idle" and "offline" are no state of its cell.
  equal(gridMismatch([card], station(1, 1, [job])), undefined);
  equal(gridMismatch([], station(0, 0)), undefined);
  // A host lowered its count below what still runs.
  equal(gridMismatch([card], station(1, 3, [job])), undefined);
  equal(gridMismatch([card], older([job])), GRID_NOT_JUDGED);
});

test('a title with state words, stage words and #N does not disturb its card', () => {
  equal(pageMissing(job, [idle, card]), undefined);
  equal(pageMissing(job, [row(`Job 1 Busy taco3064/nibfin-core #891 ${TITLE}`, 'Deliver')]), undefined);
  // The title's own "review", "#12" and "idle" stand for nothing.
  match(pageMissing({ ...job, stage: 'review', issue: 12 }, [card]) ?? '', /lacks the Issue number, stage$/);
  match(pageMissing(job, [row(`claude busy nibfin-core #891 ${TITLE} Deliver`, 'Shape')]) ?? '', /lacks the stage$/);
  match(pageMissing(job, [row('claude busy nibfin-core-x #891 Deliver')]) ?? '', /lacks the Repository, Issue title$/);
  equal(pageMissing(job, [idle, row(`claude ${TITLE}`)]), 'no busy cell was found');
});

test('a commit job needs only its Repository and stage on the page', () => {
  equal(pageMissing(commit, [row('claude busy gh-nibfin CD failure')]), undefined);
  match(pageMissing(commit, [row('claude busy CD failure')]) ?? '', /lacks the Repository$/);
});

test('a job that leaves between reads is dropped, one that stays unshown is a problem', () => {
  const full = station(1, 1, [job]);
  const stays = pageStep(watchJobs([job]), [idle], full);
  equal(stays.shown, 0);
  deepEqual(pageProblems(stays, NIBFIN_REPOS), [`the job of taco3064/nibfin-core#891 "${TITLE}": no busy cell was found`]);
  for (const later of [
    station(1, 0, []),
    station(1, 1, [{ ...job, stage: 'accept' }]),
    station(1, 1, [{ ...job, issue: 892 }]),
    // Another job takes the only busy cell, or the host lowers its count, during the poll.
    station(1, 1, [commit, job]),
    station(0, 1, [job]),
  ])
    deepEqual(pageStep(stays, [idle], later), { waiting: [], shown: 0 });
  deepEqual(pageStep(stays, [card], station(1, 0, [])), { waiting: [], shown: 1 });
});

test('a failure names only jobs of the three public Repositories', () => {
  const other: LiveJob = { ...job, repo: 'someone/secret', title: 'Hidden' };
  equal(jobName(other, NIBFIN_REPOS), 'a job of another Repository');
  equal(jobName({ ...job, repo: 'other/nibfin-core' }, NIBFIN_REPOS), 'a job of another Repository');
  equal(jobName({ ...commit, repo: 'github.com/taco3064/gh-nibfin' }, NIBFIN_REPOS), 'a commit job of taco3064/gh-nibfin');
  const said = [
    ...data(station(1, 1, [{ ...other, stage: undefined }])),
    ...pageProblems(pageStep(watchJobs([other]), [], station(1, 1, [other])), NIBFIN_REPOS),
  ].join('; ');
  equal(/secret|Hidden/.test(said), false, said);
});

test('the result says whether the grid was matched and a busy cell was judged', () => {
  const quiet = station(5, 0, [], { queued: 2, running: 0 });
  match(runnerSummary([quiet], false, true), /^5 concurrent job\(s\), 0 busy, 2 queued and 0 running.*grid matched.*no cell was busy/);
  match(runnerSummary([station(1, 0, [job]), quiet], false, false), /grid was not matched; a job was seen in the data/);
  match(runnerSummary([quiet], true, true), /judged in the data and on the page/);
});

test('titles and Repositories are taken out of the page text before it is searched for names', () => {
  const messages = [station(1, 1, [{ ...job, repo: 'o/runner-one', title: 'Fix  runner-one\nnow' }])];
  equal(withoutWork('busy o/runner-one Fix runner-one now', messages).includes('runner-one'), false);
  equal(withoutWork('Fix runner-one now on runner-one', messages).includes('runner-one'), true);
});

const OLD = '1'.repeat(40);
const NEW = '2'.repeat(40);
const NEWER = '3'.repeat(40);
const DIGEST = 'sha256:' + 'd'.repeat(64);
const SHORT = '3 busy cell(s) and no job list (runners.jobs is absent)';
const image = { digest: DIGEST, newSha: NEW, commits: [NEWER, NEW, OLD] };

test('what an older build does not send is run state only when the Worker is behind the latest image', () => {
  const behind = judgeUnlisted([SHORT, SHORT], placeBuild({ build: { commit: OLD }, image }));
  deepEqual(behind.problems, []);
  equal(behind.notReached.length, 1);
  const [reason = ''] = behind.notReached;
  match(reason, /^R9\.57 not judged: .*behind the latest image.*R5\.93/);
  for (const fact of [`/live names the commit ${OLD}`, `${DIGEST} is of the commit ${NEW}`, "the Worker's place: behind", `observed ${SHORT}`])
    ok(reason.includes(fact), fact);
  equal(reason.split(SHORT).length, 2);
  for (const [facts, why] of [
    [{ build: { commit: NEW } }, /place: current$/],
    [{ build: { commit: null } }, /names no commit; .*unmatched: it names no commit$/],
    [{ build: { commit: 'abc' } }, /unmatched: "abc" is not a full commit SHA$/],
    [{ build: { commit: '4'.repeat(40) } }, /unmatched: 4+ is not among the latest 3/],
    [{ build: { commit: NEWER } }, /unmatched: 3+ is newer than/],
    [{ build: { error: 'GET /live returned 500: boom' } }, /could not be read: GET \/live returned 500: boom; .*unmatched/],
    [{ image: { error: 'GHCR token request returned 503' } }, /could not be found: GHCR token request returned 503; .*unmatched/],
  ] as const) {
    const out = judgeUnlisted([SHORT], placeBuild({ build: { commit: OLD }, image, ...facts }));
    deepEqual(out.notReached, []);
    equal(out.problems.length, 1);
    ok(out.problems[0]?.startsWith(`${SHORT}; `), out.problems[0]);
    match(out.problems[0] ?? '', why);
  }
});

test("the Owner's Worker URL is derived from the workers.dev subdomain of the Live socket", () => {
  const own = 'https://nibfin-7.sub.workers.dev';
  equal(workerUrlOf('wss://nibfin-live.sub.workers.dev/live', 7), own);
  equal(workerUrlOf('wss://nibfin-7.sub.workers.dev/live', 7), own);
  for (const socket of ['wss://live.example.com/live', 'wss://sub.workers.dev/live', 'wss://a.b.sub.workers.dev/live', 'nonsense'])
    equal(workerUrlOf(socket, 7), undefined, socket);
});

/** Reads over a made-up GitHub, GHCR and Worker, which record the calls made. */
function reads(over: { build?: string; live?: number; user?: boolean } = {}) {
  const calls: string[] = [];
  const github: PlaceReads['github'] = {
    rest: async <T>(method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (path.startsWith('/users/') && over.user === false) throw new Error('GitHub returned 502');
      const found = path.startsWith('/users/') ? { id: 7 } : [{ sha: NEW }, { sha: OLD }];
      return { status: 200, data: found as T, headers: new Headers() };
    },
  };
  const fake = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://ghcr.io/token')) return Response.json({ token: 'anonymous' });
    if (url.startsWith('https://ghcr.io/v2/')) {
      const tag = url.split('/').at(-1);
      const digest = tag === 'main' || tag === NEW ? DIGEST : 'sha256:' + 'e'.repeat(64);
      return new Response(null, { headers: { 'docker-content-digest': digest } });
    }
    equal(new Headers(init?.headers).has('authorization'), false);
    return Response.json({ build: over.build ?? OLD }, { status: over.live ?? 200 });
  }) as typeof fetch;
  return { calls, reads: { github, fetch: fake, signal: new AbortController().signal } };
}

const SOCKET = 'wss://nibfin-live.sub.workers.dev/live';
const busy = station(3, 3);

test("the Owner's Worker is placed once, and only for what an older build does not send", async () => {
  const quiet = reads();
  const listedOnly = await judgeData([station(1, 1, []), station(1, 0)], SOCKET, quiet.reads);
  equal(listedOnly.problems.length, 1);
  deepEqual(listedOnly.notReached, []);
  deepEqual(quiet.calls, []);

  const behind = reads();
  const out = await judgeData([busy, busy, older(), station(1, 1, [])], SOCKET, behind.reads);
  match(out.problems.join(), /^1 busy cell\(s\) and an empty job list[^;]*$/);
  match(out.notReached.join(), /place: behind; observed 3 busy cell.*runners\.shared\) are missing/);
  equal(behind.calls.filter((c) => c === 'https://nibfin-7.sub.workers.dev/live').length, 1);
  equal(behind.calls.filter((c) => c === 'GET /users/taco3064').length, 1);

  match((await judgeData([older()], SOCKET, reads({ build: NEW }).reads)).problems.join(), /shared.*place: current/);

  for (const [over, socket, why] of [
    [{ build: NEW }, SOCKET, /place: current/],
    [{ live: 500 }, SOCKET, /GET https:\/\/nibfin-7\.sub\.workers\.dev\/live returned 500.*unmatched/],
    [{ user: false }, SOCKET, /could not be read: GitHub returned 502.*unmatched/],
    [{}, 'wss://live.example.com/live', /no Worker URL can be derived.*the socket host live\.example\.com.*unmatched/],
    [{}, undefined, /no Worker URL can be derived.*no socket.*unmatched/],
  ] as const) {
    const failed = await judgeData([busy], socket, reads(over).reads);
    deepEqual(failed.notReached, []);
    match(failed.problems.join(), why);
  }
});

test('an abort during the placement ends the run', async () => {
  const stop = new AbortController();
  stop.abort(new Error('stopped'));
  await rejects(judgeData([busy], SOCKET, { ...reads().reads, signal: stop.signal, github: { rest: async () => Promise.reject(new Error('stopped')) } }), /stopped/);
});

test('failures come first and what was not judged follows as a precondition not reached', () => {
  equal(failureReason([], []), undefined);
  equal(failureReason(['R9.11: a', 'R9.57: b'], []), 'R9.11: a | R9.57: b');
  equal(failureReason([], ['c', 'd']), 'precondition not reached: c; d');
  equal(failureReason(['R9.11: a'], ['c']), 'R9.11: a; precondition not reached: c');
});
