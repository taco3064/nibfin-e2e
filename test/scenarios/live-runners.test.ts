// live-page's judgement of the Runner data (Proposal R9.57) and of a busy Runner on the page (R9.11).
// The snapshots and rows here are made up.
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import type { RunnerRow } from '../../scenarios/dashboard/runner-checks.ts';
import { NIBFIN_REPOS, withoutWork } from '../../scenarios/site/live-page.ts';
import {
  dataProblems,
  jobName,
  pageJobs,
  pageMissing,
  pageProblems,
  pageStep,
  runnerSummary,
  watchJobs,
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
const data = (s: unknown) => dataProblems(s, NIBFIN_REPOS);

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
    data(snapshot([slot('claude', 3, 3)])).join(),
    /claude has 3 busy slot\(s\) and 0 jobs entry\(s\).*Repository, Issue number, Issue title and stage/,
  );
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
