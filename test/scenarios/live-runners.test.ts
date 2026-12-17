// live-page's judgement of the station data and grid (Proposal R9.57) and of a busy cell on the page
// (R9.11). The snapshots have the station form of the Live data: the shared count, the per-provider
// slots that repeat it and the jobs in list order. Their values and the rows are made up.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { RunnerRow } from '../../scenarios/dashboard/runner-checks.ts';
import { placeAgainstImage, placeBuild } from '../../scenarios/lib/image.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import { NIBFIN_REPOS, failureReason, judgeData, judgeStagingData } from '../../scenarios/site/live-page.ts';
import type { PlaceReads } from '../../scenarios/site/live-page.ts';
import {
  GRID_NOT_JUDGED,
  PRODUCTION_WORKER_URL,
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
} from '../../scenarios/site/live-runners.ts';
import type { LiveJob } from '../../scenarios/site/live-runners.ts';

const TITLE = 'Take a job back from an idle host that stays offline during review (#12)';
const job: LiveJob = { provider: 'claude', repo: 'taco3064/nibfin-core', issue: 891, title: TITLE, stage: 'deliver' };
const commit: LiveJob = { provider: 'claude', repo: 'taco3064/gh-nibfin', sha: 'abc1234', stage: 'cd-failure' };
const second: LiveJob = { ...job, provider: 'other', issue: 892, title: 'Show the grid' };
/** A station of `total` concurrent jobs shared by two providers, each of which repeats the count. */
const station = (total: unknown, busy: unknown, jobs?: unknown, rest: object = { queued: 0, running: 1 }) => ({
  event: 'snapshot',
  result: {
    runners: {
      online: 1,
      total: 1,
      slots: ['claude', 'other'].map((provider) => ({ provider, total, busy })),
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
  for (const part of [/no total/, /no busy/, /runners\.queued/]) match(bad, part);
  match(dataProblems(station(1.5, undefined, [], { queued: -1 }), NIBFIN_REPOS).unlisted.join(), /runners\.running\) is missing/);
});

test('a busy cell needs its job and a job needs each of its facts', () => {
  match(data(station(3, 3, [])).join(), /^3 busy cell\(s\) and an empty job list.*Repository, Issue number, Issue title and stage/);
  match(data(station(3, 3, [job])).join(), /^3 busy cell\(s\) and 1 jobs entry\(s\)/);
  deepEqual(data(station(1, 1, [{ provider: 'claude', title: ' ' }])), [
    'a job of another Repository lacks its Repository, Issue number, Issue title, stage',
  ]);
  for (const title of [undefined, null])
    deepEqual(dataProblems(station(1, 1, [{ ...job, title }]), NIBFIN_REPOS), {
      problems: [],
      unlisted: ['the job of taco3064/nibfin-core#891 lacks its Issue title'],
    });
  // A title that is given but blank or no string is malformed data, a problem by itself.
  for (const title of ['', ' ', 7, {}])
    deepEqual(dataProblems(station(1, 1, [{ ...job, title }]), NIBFIN_REPOS), {
      problems: ['the job of taco3064/nibfin-core#891 lacks its Issue title'],
      unlisted: [],
    });
  // The other facts of an untitled job fail by themselves; only the title waits for the placement.
  deepEqual(dataProblems(station(1, 1, [{ ...job, title: undefined, stage: undefined }]), NIBFIN_REPOS), {
    problems: ['the job of taco3064/nibfin-core#891 lacks its stage'],
    unlisted: ['the job of taco3064/nibfin-core#891 lacks its Issue title'],
  });
  deepEqual(dataProblems(station(1, 1, [commit]), NIBFIN_REPOS), { problems: [], unlisted: [] });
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

test('a failure names only jobs of the R9.40 Repositories', () => {
  const other: LiveJob = { ...job, repo: 'someone/secret', title: 'Hidden' };
  equal(jobName(other, NIBFIN_REPOS), 'a job of another Repository');
  equal(jobName({ ...job, repo: 'other/nibfin-core' }, NIBFIN_REPOS), 'a job of another Repository');
  equal(jobName({ ...commit, repo: 'github.com/taco3064/gh-nibfin' }, NIBFIN_REPOS), 'a commit job of taco3064/gh-nibfin');
  deepEqual([...NIBFIN_REPOS].sort(), ['gh-nibfin', 'nibfin-core', 'nibfin-e2e', 'nibfin-plugin']);
  match(jobName({ ...job, repo: 'taco3064/nibfin-plugin' }, NIBFIN_REPOS), /^the job of taco3064\/nibfin-plugin#/);
  equal(jobName({ ...job, repo: 'someone/nibfin-plugin' }, NIBFIN_REPOS), 'a job of another Repository');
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
/** The run state a placement gives judgeUnlisted: only a Worker that is behind. */
const run = ({ behind, text }: { behind: boolean; text: string }) => ({ runState: behind, text });
const image = { digest: DIGEST, newSha: NEW, commits: [NEWER, NEW, OLD] };

test('what an older build does not send is run state only when the Worker is behind the latest image', () => {
  const behind = judgeUnlisted([SHORT, SHORT], run(placeBuild({ build: { commit: OLD }, image })));
  deepEqual(behind.problems, []);
  equal(behind.notReached.length, 1);
  const [reason = ''] = behind.notReached;
  match(reason, /^R9\.57 not judged: the production Worker is behind.*R5\.93, R8\.39/);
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
    const out = judgeUnlisted([SHORT], run(placeBuild({ build: { commit: OLD }, image, ...facts })));
    deepEqual(out.notReached, []);
    equal(out.problems.length, 1);
    ok(out.problems[0]?.startsWith(`${SHORT}; `), out.problems[0]);
    match(out.problems[0] ?? '', why);
  }
});

test('judgeUnlisted: a Worker out of the window but behind by ancestry is run state naming both commits', async () => {
  const far = 'f'.repeat(40);
  const github: PlaceReads['github'] = {
    rest: async <T>(_m: string, path: string) => ({ status: 200, data: { status: 'ahead' } as T, headers: new Headers(), path }),
  };
  const build = { commit: far };
  const place = await placeAgainstImage(github, build, image);
  const out = judgeUnlisted([SHORT], run(placeBuild({ build, image, ...(place && { place }) })));
  deepEqual(out.problems, []);
  const [reason = ''] = out.notReached;
  for (const fact of [far, NEW, "the Worker's place: behind"]) ok(reason.includes(fact), fact);
});

/** Reads over a made-up GitHub, GHCR and Worker, which record the calls made. */
function reads(over: { build?: string; live?: number; compare?: string | Error; staging?: object | Error } = {}) {
  const calls: string[] = [];
  const github: PlaceReads['github'] = {
    rest: async <T>(method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (path.includes('/compare/')) {
        if (over.compare instanceof Error) throw over.compare;
        return { status: 200, data: { status: over.compare ?? 'ahead' } as T, headers: new Headers() };
      }
      return { status: 200, data: [{ sha: NEW }, { sha: OLD }] as T, headers: new Headers() };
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
    if (url.startsWith(STAGING_WORKER_URL)) {
      if (over.staging instanceof Error) throw over.staging;
      return Response.json(over.staging ?? { build: NEW });
    }
    if (over.live === 404) return new Response('<html>Page not found</html>', { status: 404 });
    return Response.json({ build: over.build ?? OLD }, { status: over.live ?? 200 });
  }) as typeof fetch;
  return { calls, reads: { github, fetch: fake, signal: new AbortController().signal } };
}

const busy = station(3, 3);

test('the production Worker is placed once, and only for what an older build does not send', async () => {
  const quiet = reads();
  const listedOnly = await judgeData([station(1, 1, []), station(1, 0)], quiet.reads);
  equal(listedOnly.problems.length, 1);
  deepEqual(listedOnly.notReached, []);
  deepEqual(quiet.calls, []);

  const behind = reads();
  const out = await judgeData([busy, busy, older(), station(1, 1, [])], behind.reads);
  match(out.problems.join(), /^1 busy cell\(s\) and an empty job list[^;]*$/);
  match(out.notReached.join(), /place: behind; observed 3 busy cell.*runners\.shared\) are missing/);
  equal(behind.calls.filter((c) => c === `${PRODUCTION_WORKER_URL}/live`).length, 1);

  // A Worker outside the listed window is placed by nibfin-core's ancestry.
  const far = 'f'.repeat(40);
  const ancestor = reads({ build: far });
  const farOut = await judgeData([older()], ancestor.reads);
  deepEqual(farOut.problems, []);
  match(farOut.notReached.join(), new RegExp(`${far}.*place: behind`));
  ok(ancestor.calls.some((c) => c.includes(`/compare/${far}...${NEW}`)));

  match((await judgeData([older()], reads({ build: NEW }).reads)).problems.join(), /shared.*place: current/);

  for (const [over, why] of [
    [{ build: NEW }, /place: current/],
    [{ live: 500 }, /GET https:\/\/nibfin-worker\.tabacotaco\.workers\.dev\/live returned 500.*unmatched/],
    [{ build: far, compare: 'behind' }, /unmatched: f+ is ahead of 2+/],
    [{ build: far, compare: 'diverged' }, /unmatched: .*diverged/],
    [{ build: far, compare: new Error('GitHub returned 500') }, /failed: GitHub returned 500/],
  ] as const) {
    const failed = await judgeData([busy], reads(over).reads);
    deepEqual(failed.notReached, []);
    match(failed.problems.join(), why);
  }
});

test('a production Worker that answers 404 on /live is not deployed yet: run state, not an R9.57 failure', async () => {
  const absent = reads({ live: 404 });
  const out = await judgeData([busy, older()], absent.reads);
  deepEqual(out.problems.filter((p) => /runners\.shared|busy cell/.test(p)), []);
  const [reason = ''] = out.notReached;
  for (const fact of [PRODUCTION_WORKER_URL, '404', 'not deployed yet', DIGEST, NEW, 'R8.39']) ok(reason.includes(fact), fact);
});

const untitled = { ...job, title: undefined };
const NO_TITLE = 'the job of taco3064/nibfin-core#891 lacks its Issue title';

test('a job without its Issue title is run state while the production Worker is behind or not deployed', async () => {
  for (const [over, why] of [
    [{}, /place: behind/],
    [{ live: 404 }, /answers 404 on \/live; it is not deployed yet/],
  ] as const) {
    const r = reads(over);
    const s = station(1, 1, [untitled]);
    const out = await judgeData([s, s], r.reads);
    deepEqual(out.problems, []);
    equal(out.notReached.length, 1);
    const [reason = ''] = out.notReached;
    match(reason, /^R9\.57 not judged: the production Worker/);
    match(reason, why);
    equal(reason.split(NO_TITLE).length, 2, reason);
    equal(r.calls.filter((c) => c === `${PRODUCTION_WORKER_URL}/live`).length, 1);
  }
});

test('a job without its Issue title fails a production Worker that is current or cannot be placed', async () => {
  for (const [over, why] of [
    [{ build: NEW }, /place: current/],
    [{ live: 500 }, /returned 500.*unmatched/],
  ] as const) {
    const out = await judgeData([station(1, 1, [untitled])], reads(over).reads);
    deepEqual(out.notReached, []);
    equal(out.problems.length, 1);
    ok(out.problems[0]?.startsWith(`${NO_TITLE}; `), out.problems[0]);
    match(out.problems[0] ?? '', why);
  }
});

test('a production Worker that is behind excuses only the absent title', async () => {
  const stageless = await judgeData([station(1, 1, [{ ...untitled, stage: undefined }])], reads().reads);
  deepEqual(stageless.problems, ['the job of taco3064/nibfin-core#891 lacks its stage']);
  match(stageless.notReached.join(), /observed the job of taco3064\/nibfin-core#891 lacks its Issue title$/);

  const quiet = reads();
  const blank = await judgeData([station(1, 1, [{ ...job, title: ' ' }])], quiet.reads);
  deepEqual(blank, { problems: [NO_TITLE], notReached: [] });
  deepEqual(quiet.calls, []);

  const other = await judgeData([station(1, 1, [{ ...untitled, repo: 'someone/secret' }])], reads().reads);
  match(other.notReached.join(), /observed a job of another Repository lacks its Issue title$/);
  equal(/secret|891/.test(other.notReached.join()), false);
});

test('a current staging Worker whose busy job lacks its Issue title fails R9.57', async () => {
  const out = await judgeStagingData(reads({ staging: summary(1, 1, [untitled]) }).reads, []);
  deepEqual(out.notReached, []);
  equal(out.problems.length, 1);
  ok(out.problems[0]?.startsWith(`${NO_TITLE}; `), out.problems[0]);
});

test('every /live read goes to the shared production Worker, never to a derived or socket host', async () => {
  const r = reads();
  await judgeData([busy], r.reads);
  const live = r.calls.filter((c) => c.endsWith('/live'));
  deepEqual(live, ['https://nibfin-worker.tabacotaco.workers.dev/live']);
  equal(PRODUCTION_WORKER_URL, 'https://nibfin-worker.tabacotaco.workers.dev');
  ok(!r.calls.some((c) => /nibfin-\d+\.|nibfin-live|\/users\//.test(c)));
});

test('an absent queued or running count is unlisted; an invalid one is a problem', () => {
  const snap = (rest: object) => station(1, 0, [], rest);
  const gone = dataProblems(snap({ queued: 0 }), NIBFIN_REPOS);
  deepEqual(gone.problems, []);
  match(gone.unlisted.join(), /runners\.running\) is missing/);
  const bad = dataProblems(snap({ queued: -1, running: 0 }), NIBFIN_REPOS);
  deepEqual(bad.unlisted, []);
  match(bad.problems.join(), /runners\.queued\) is no non-negative integer/);
});

test('an abort during the placement ends the run', async () => {
  const stop = new AbortController();
  stop.abort(new Error('stopped'));
  await rejects(judgeData([busy], { ...reads().reads, signal: stop.signal, github: { rest: async () => Promise.reject(new Error('stopped')) } }), /stopped/);
});

test('failures come first and what was not judged follows as a precondition not reached', () => {
  equal(failureReason([], []), undefined);
  equal(failureReason(['R9.11: a', 'R9.57: b'], []), 'R9.11: a | R9.57: b');
  equal(failureReason([], ['c', 'd']), 'precondition not reached: c; d');
  equal(failureReason(['R9.11: a'], ['c']), 'R9.11: a; precondition not reached: c');
});

/** The station summary the Worker adds to /live, at the top level. */
const summary = (total: unknown, busy: unknown, jobs?: unknown, rest: object = { queued: 0, running: 1 }, build = NEW) => ({
  build,
  ...station(total, busy, jobs, rest).result.runners,
  hosts: { online: 1, total: 1 },
});

test('complete staging data is judged while the production Worker answers 404, and no read carries a credential', async () => {
  const r = reads({ live: 404, staging: summary(3, 2, [job, second]) });
  const out = await judgeStagingData(r.reads, []);
  deepEqual([out.problems, out.leaks, out.notReached], [[], [], []]);
  match(out.summary ?? '', /^3 concurrent job\(s\), 2 busy, 0 queued and 1 running/);
  deepEqual(r.calls, [`${STAGING_WORKER_URL}/live`]);
});

test('a current staging build whose summary lacks or malforms fields is an R9.57 failure naming the facts', async () => {
  const noShared: Record<string, unknown> = summary(3, 1, [job]);
  delete noShared.shared;
  for (const staging of [noShared, summary(3, 3, []), summary(3, 1, 'soon'), summary(3, 1, [job], { queued: -1, running: 1 })]) {
    const out = await judgeStagingData(reads({ staging }).reads, []);
    deepEqual(out.notReached, []);
    ok(out.problems.length, JSON.stringify(staging));
    for (const fact of [STAGING_WORKER_URL, '/live: {', NEW, DIGEST, "the Worker's place: current"]) ok(out.problems[0]?.includes(fact), fact);
  }
});

test('a staging build behind the image is run state, not an R9.57 verdict', async () => {
  const noShared: Record<string, unknown> = summary(3, 1, [job], undefined, OLD);
  delete noShared.shared;
  const out = await judgeStagingData(reads({ staging: noShared }).reads, []);
  deepEqual(out.problems, []);
  match(out.notReached.join(), /^R9\.57 not judged: the staging Worker is behind.*place: behind; observed/);
  const bare = await judgeStagingData(reads({ staging: { build: OLD } }).reads, []);
  deepEqual(bare.problems, []);
  match(bare.notReached.join(), /staging Worker .* is behind the latest image, so its Live data has no station summary/);
});

test('a staging /live without a summary names the installation setting as operator setup', async () => {
  const out = await judgeStagingData(reads().reads, []);
  deepEqual(out.problems, []);
  const [reason = ''] = out.notReached;
  for (const fact of [STAGING_WORKER_URL, 'names no Owner installation', 'NIBFIN_LIVE_INSTALLATION', 'operator setup', 'R1.14', NEW, DIGEST, '{"build"'])
    ok(reason.includes(fact), fact);
});

test('an unreadable staging /live is an R9.57 failure naming the lowest cause and the image', async () => {
  const out = await judgeStagingData(reads({ staging: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }).reads, []);
  deepEqual(out.notReached, []);
  const [reason = ''] = out.problems;
  for (const fact of [STAGING_WORKER_URL, 'ENOTFOUND', DIGEST, NEW]) ok(reason.includes(fact), fact);
});

test('a station or host name in the staging summary is an R9.11 leak', async () => {
  const named = { ...summary(1, 0, []), station: 'devbox' };
  const out = await judgeStagingData(reads({ staging: named }).reads, []);
  ok(out.leaks.length);
  const runner = await judgeStagingData(reads({ staging: summary(1, 1, [{ ...job, title: 'on vm-7 now' }]) }).reads, ['vm-7']);
  deepEqual(runner.leaks, []);
});
