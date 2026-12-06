// live-page's judgement of the Runner data (Proposal R9.57) and of a busy Runner on the page (R9.11).
// The snapshots and rows here are made up.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { RunnerRow } from '../../scenarios/dashboard/runner-checks.ts';
import { placeBuild } from '../../scenarios/lib/image.ts';
import { NIBFIN_REPOS, failureReason, judgeData, withoutWork } from '../../scenarios/site/live-page.ts';
import type { PlaceReads } from '../../scenarios/site/live-page.ts';
import {
  dataProblems,
  jobName,
  judgeUnlisted,
  liveRunners,
  pageJobs,
  pageMissing,
  pageProblems,
  pageStep,
  runnerSummary,
  watchJobs,
  workerUrlOf,
} from '../../scenarios/site/live-runners.ts';
import type { LiveJob } from '../../scenarios/site/live-runners.ts';

const TITLE = 'Take a job back from an idle host that stays offline during review (#12)';
const job: LiveJob = { provider: 'claude', repo: 'taco3064/nibfin-core', issue: 891, title: TITLE, stage: 'deliver' };
const commit: LiveJob = { provider: 'claude', repo: 'taco3064/gh-nibfin', sha: 'abc1234', stage: 'cd-failure' };
const slot = (provider: string, total: number, busy: number) => ({ provider, total, busy });
const snapshot = (slots: unknown, jobs?: unknown, rest: object = { queued: 0, running: 1 }) => ({
  event: 'snapshot',
  result: { runners: { slots, jobs, ...rest } },
});
const row = (text: string, stage = ''): RunnerRow => ({ text, stage });
const card = row(`claude busy nibfin-core #891 ${TITLE} Deliver`);
const idle = row('claude idle');
const data = (s: unknown) => dataProblems(s, NIBFIN_REPOS).problems;
const unlisted = (s: unknown) => dataProblems(s, NIBFIN_REPOS).unlisted;

test('complete Runner data has no problem, also with no slot, a commit job or more busy than total', () => {
  deepEqual(data(snapshot([slot('claude', 2, 2)], [job, commit])), []);
  deepEqual(data(snapshot([], undefined, { queued: 3, running: 0 })), []);
  deepEqual(data(snapshot([slot('claude', 0, 1)], [job])), []);
  deepEqual(data(snapshot([slot('claude', 2, 0)])), []);
});

test('missing or malformed slots and counts are named', () => {
  match(data({ event: 'snapshot', result: {} }).join(), /result\.runners\) is missing/);
  match(data(snapshot(undefined)).join(), /runners\.slots\) is missing/);
  const bad = data(snapshot([{ provider: 'claude', total: 1.5 }], undefined, { queued: -1 })).join('; ');
  for (const part of [/no total/, /no busy/, /runners\.queued/, /runners\.running/]) match(bad, part);
});

test('a busy slot needs its job and a job needs each of its facts', () => {
  match(
    data(snapshot([slot('claude', 3, 3)], [])).join(),
    /claude has 3 busy slot\(s\) and an empty job list.*Repository, Issue number, Issue title and stage/,
  );
  match(data(snapshot([slot('claude', 3, 3)], [job])).join(), /claude has 3 busy slot\(s\) and 1 jobs entry\(s\)/);
  deepEqual(data(snapshot([slot('claude', 1, 1)], [{ provider: 'claude', title: ' ' }])), [
    'a job of another Repository lacks its Repository, Issue number, Issue title, stage',
  ]);
  deepEqual(data(snapshot([slot('claude', 1, 1)], [{ ...job, title: undefined }])), [
    'the job of taco3064/nibfin-core#891 lacks its Issue title',
  ]);
  deepEqual(data(snapshot([slot('claude', 1, 1)], [{ ...commit, repo: undefined, stage: undefined }])), [
    'a job of another Repository lacks its Repository, stage',
  ]);
});

test('extra jobs are no data problem and do not hide another provider that lacks one', () => {
  for (const slots of [[slot('claude', 1, 1)], [slot('claude', 0, 0)], []]) {
    const s = snapshot([...slots, slot('codex', 1, 1)], [job, job, { ...job, provider: 'codex' }]);
    deepEqual(data(s), []);
    deepEqual(pageJobs(s).map((j) => j.provider), ['codex']);
  }
  const s = snapshot([slot('claude', 1, 1), slot('codex', 1, 1)], [job, job]);
  match(data(s).join(), /^codex has 1 busy slot\(s\) and 0 jobs/);
  // An extra entry is still judged for its facts.
  match(data(snapshot([slot('claude', 0, 0)], [{ ...job, stage: '' }])).join(), /lacks its stage/);
});

test('the page is judged only for complete jobs that are sure to have a card', () => {
  deepEqual(pageJobs(snapshot([slot('claude', 2, 2)], [job, { ...commit, stage: undefined }])).length, 1);
  deepEqual(pageJobs(snapshot([slot('claude', 1, 2)], [job])), []);
  deepEqual(pageJobs(snapshot([slot('codex', 1, 1)], [job])), []);
});

test('a title with state words, stage words and #N does not disturb its card', () => {
  equal(pageMissing(job, [idle, card]), undefined);
  equal(pageMissing(job, [row(`claude busy taco3064/nibfin-core #891 ${TITLE}`, 'Deliver')]), undefined);
  // The title's own "review", "#12" and "idle" stand for nothing.
  match(pageMissing({ ...job, stage: 'review', issue: 12 }, [card]) ?? '', /lacks the Issue number, stage$/);
  match(pageMissing(job, [row(`claude busy nibfin-core #891 ${TITLE} Deliver`, 'Shape')]) ?? '', /lacks the stage$/);
  match(pageMissing(job, [row(`claude busy nibfin-core-x #891 Deliver`)]) ?? '', /lacks the Repository, Issue title$/);
  equal(pageMissing(job, [idle, row(`claude ${TITLE}`)]), 'no busy Runner row was found');
});

test('a commit job needs only its Repository and stage on the page', () => {
  equal(pageMissing(commit, [row('claude busy gh-nibfin CD failure')]), undefined);
  match(pageMissing(commit, [row('claude busy CD failure')]) ?? '', /lacks the Repository$/);
});

test('a job that leaves between reads is dropped, one that stays unshown is a problem', () => {
  const full = snapshot([slot('claude', 1, 1)], [job]);
  const stays = pageStep(watchJobs([job]), [idle], full);
  equal(stays.shown, 0);
  deepEqual(pageProblems(stays, NIBFIN_REPOS), [`the job of taco3064/nibfin-core#891 "${TITLE}": no busy Runner row was found`]);
  for (const later of [
    snapshot([slot('claude', 1, 0)], []),
    snapshot([slot('claude', 1, 1)], [{ ...job, stage: 'accept' }]),
    snapshot([slot('claude', 1, 1)], [{ ...job, issue: 892 }]),
    // The provider gets more jobs than busy slots, or lowers its slots, during the poll.
    snapshot([slot('claude', 1, 1)], [job, commit]),
    snapshot([slot('claude', 0, 1)], [job]),
  ])
    deepEqual(pageStep(stays, [idle], later), { waiting: [], shown: 0 });
  deepEqual(pageStep(stays, [card], snapshot([slot('claude', 1, 0)], [])), { waiting: [], shown: 1 });
});

test('a failure names only jobs of the three public Repositories', () => {
  const other: LiveJob = { ...job, repo: 'someone/secret', title: 'Hidden' };
  equal(jobName(other, NIBFIN_REPOS), 'a job of another Repository');
  equal(jobName({ ...job, repo: 'other/nibfin-core' }, NIBFIN_REPOS), 'a job of another Repository');
  equal(jobName({ ...commit, repo: 'github.com/taco3064/gh-nibfin' }, NIBFIN_REPOS), 'a commit job of taco3064/gh-nibfin');
  const said = [
    ...data(snapshot([slot('claude', 1, 1)], [{ ...other, stage: undefined }])),
    ...pageProblems(pageStep(watchJobs([other]), [], snapshot([slot('claude', 1, 1)], [other])), NIBFIN_REPOS),
  ].join('; ');
  equal(/secret|Hidden/.test(said), false, said);
});

test('the result says whether a busy Runner was judged', () => {
  const quiet = snapshot([slot('claude', 5, 0)], [], { queued: 2, running: 0 });
  match(runnerSummary([quiet], false), /^5 Runner slot\(s\), 2 queued and 0 running.*no Runner was busy/);
  match(runnerSummary([snapshot([slot('claude', 0, 0)], [job]), quiet], false), /a job was seen in the data/);
  match(runnerSummary([quiet], true), /judged in the data and on the page/);
});

test('titles and Repositories are taken out of the page text before it is searched for names', () => {
  const messages = [snapshot([], [{ ...job, repo: 'o/runner-one', title: 'Fix  runner-one\nnow' }])];
  equal(withoutWork('busy o/runner-one Fix runner-one now', messages).includes('runner-one'), false);
  equal(withoutWork('Fix runner-one now on runner-one', messages).includes('runner-one'), true);
});

test('an absent job list is told apart from an empty one and from a value that is no list', () => {
  for (const jobs of [undefined, null]) equal(liveRunners(snapshot([], jobs))?.jobsList, 'absent');
  for (const jobs of [{}, 'x', 0]) equal(liveRunners(snapshot([], jobs))?.jobsList, 'malformed');
  for (const jobs of [[], [job]]) equal(liveRunners(snapshot([], jobs))?.jobsList, 'list');
});

test('only busy slots without any job list are held back for the placement of the Worker', () => {
  for (const jobs of [undefined, null]) {
    const out = dataProblems(snapshot([slot('claude', 3, 3), slot('codex', 1, 0)], jobs, { running: 3 }), NIBFIN_REPOS);
    equal(out.unlisted.length, 1);
    match(out.unlisted.join(), /^claude has 3 busy slot\(s\) and no job list \(runners\.jobs is absent\)/);
    deepEqual(out.problems, ['the number of queued jobs (runners.queued) is missing or no non-negative integer']);
  }
  for (const jobs of [[], [job], {}]) deepEqual(unlisted(snapshot([slot('claude', 3, 3)], jobs)), []);
  const malformed = data(snapshot([slot('claude', 1, 1)], 'soon'));
  equal(malformed[0], 'runners.jobs is not a list');
  match(malformed[1] ?? '', /no job list \(runners\.jobs is not a list\)/);
  deepEqual(data(snapshot([slot('claude', 1, 0)], 'soon')), ['runners.jobs is not a list']);
});

const OLD = '1'.repeat(40);
const NEW = '2'.repeat(40);
const NEWER = '3'.repeat(40);
const DIGEST = 'sha256:' + 'd'.repeat(64);
const SHORT = 'claude has 3 busy slot(s) and no job list (runners.jobs is absent)';
const image = { digest: DIGEST, newSha: NEW, commits: [NEWER, NEW, OLD] };

test('busy slots without a job list are run state only when the Worker is behind the latest image', () => {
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
const busy = snapshot([slot('claude', 3, 3)]);

test("the Owner's Worker is placed once, and only when busy slots came without a job list", async () => {
  const quiet = reads();
  const listedOnly = await judgeData([snapshot([slot('claude', 1, 1)], []), snapshot([slot('claude', 1, 0)])], SOCKET, quiet.reads);
  equal(listedOnly.problems.length, 1);
  deepEqual(listedOnly.notReached, []);
  deepEqual(quiet.calls, []);

  const behind = reads();
  const out = await judgeData([busy, busy, snapshot([slot('claude', 1, 1)], [])], SOCKET, behind.reads);
  match(out.problems.join(), /^claude has 1 busy slot\(s\) and an empty job list[^;]*$/);
  match(out.notReached.join(), /place: behind; observed claude has 3 busy/);
  equal(behind.calls.filter((c) => c === 'https://nibfin-7.sub.workers.dev/live').length, 1);
  equal(behind.calls.filter((c) => c === 'GET /users/taco3064').length, 1);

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
