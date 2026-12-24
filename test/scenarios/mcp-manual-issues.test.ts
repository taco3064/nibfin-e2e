// The manual Issues of mcp-status (Proposal R14.38): the judges, the wait for GitHub's search and the
// reads that decide which fixtures are judged.
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import type { Kit } from '../../scenarios/lib/kit.ts';
import type { Issue } from '../../scenarios/lib/analysis.ts';
import { awaitSearch, readManualState } from '../../scenarios/mcp/manual-issues.ts';
import { manualIssueProblems, openBlockerProblems } from '../../scenarios/mcp/manual-issues-checks.ts';
import type { ManualExpected } from '../../scenarios/mcp/manual-issues-checks.ts';
import { context, routes } from './fake.ts';

type Json = Record<string, unknown>;

const url = (n: number) => `https://github.com/o/r/issues/${n}`;
const a: ManualExpected = {
  key: 'blocking', repo: 'o/r', number: 1, title: 'A', url: url(1), openBlockers: 0, blocking: 2, ready: true, searched: true,
};
const b: ManualExpected = {
  key: 'sections', repo: 'o/r', number: 2, title: 'B', url: url(2), openBlockers: 1, blocking: 0, ready: false, searched: true,
};
const absent = [{ key: 'none', repo: 'o/r', number: 9 }];
const entryOf = (f: ManualExpected, more: Json = {}): Json => ({
  repo: 'O/R', number: f.number, title: f.title, url: f.url, labels: [], pause: false, pending: false,
  openBlockers: f.openBlockers, blocking: f.blocking, ready: f.ready, ...more,
});
const view = (manualIssues: unknown = [entryOf(a), entryOf(b)], more: Json = {}): Json => ({
  repos: [],
  summary: { issues: [] },
  manualIssues,
  ...more,
});
const judge = (answer: Json, expected = [a, b]) => manualIssueProblems(answer, expected, absent);

test('the two manual fixtures listed with their data, ready first, pass', () => {
  deepEqual(judge(view()), { problems: [], notReached: [] });
  // Another manual Issue of the user may be listed too.
  const other = entryOf({ ...a, number: 30 }, { repo: 'o/private' });
  deepEqual(judge(view([entryOf(a), other, entryOf(b)])), { problems: [], notReached: [] });
});

test('a missing, duplicated or extra manual Issue fails', () => {
  match(judge(view([entryOf(a)])).problems.join(), /does not list the sections fixture o\/r#2/);
  match(judge(view([entryOf(a), entryOf(a), entryOf(b)])).problems.join(), /lists the blocking fixture o\/r#1 2 times/);
  match(judge(view([entryOf(a), entryOf({ ...a, number: 9 }), entryOf(b)])).problems.join(), /lists the none fixture o\/r#9/);
  match(judge(view([entryOf(a), entryOf(b), 1])).problems.join(), /not an object/);
});

test('a wrong title, URL, count or ready fails', () => {
  for (const [key, value] of [['title', 'x'], ['url', url(3)], ['blocking', 3], ['openBlockers', 2]] as const)
    match(judge(view([entryOf(a), entryOf(b, { [key]: value })])).problems.join(), new RegExp(`o/r#2 ${key} `), key);
  match(judge(view([entryOf(a, { ready: false }), entryOf(b)])).problems.join(), /o\/r#1 ready false/);
  match(judge(view([entryOf(a, { pause: true }), entryOf(b)])).problems.join(), /ready true with openBlockers 0.*pause true/);
});

test('a ready entry after one that is not ready fails, as do the excluded labels', () => {
  match(judge(view([entryOf(b), entryOf(a)])).problems.join(), /lists the ready O\/R#1 after O\/R#2/);
  match(judge(view([entryOf(a, { labels: ['Scope'] }), entryOf(b)])).problems.join(), /with the labels \["Scope"\]/);
});

test('a manual Issue among the automatic ones fails', () => {
  const listed = view(undefined, { repos: [{ repo: 'o/r', issues: [{ number: 1 }] }] });
  match(judge(listed).problems.join(), /O\/R#1 also under repos/);
  const summed = view(undefined, { summary: { issues: [{ repo: 'o/r', number: 2 }] } });
  match(judge(summed).problems.join(), /O\/R#2 also in summary\.issues/);
});

test('an unread or cut list is not reached, an absent one fails', () => {
  const unread = judge(view(null, { manualIssuesError: { code: 'X' } }));
  deepEqual(unread.problems, []);
  equal(unread.notReached.length, 1);
  equal(judge(view(null)).problems.length, 1);
  equal(judge({ repos: [] }).problems.length, 1);
  const cut = judge(view([entryOf(a)], { manualIssuesTruncated: true }));
  deepEqual(cut.problems, []);
  match(cut.notReached.join(), /o\/r#2 is not listed and manualIssuesTruncated/);
});

test('a fixture search never found says nothing by being absent, but is checked when listed', () => {
  const unfound = [a, { ...b, searched: false }];
  deepEqual(judge(view([entryOf(a)]), unfound), { problems: [], notReached: [] });
  match(judge(view([entryOf(a), entryOf(b, { blocking: 5 })]), unfound).problems.join(), /blocking 5/);
});

test('the deliver fixture names only its open blocker', () => {
  const of = (blockedBy: Json[]) =>
    openBlockerProblems({ repos: [{ repo: 'o/r', issues: [{ number: 5, blockedBy }] }] }, { key: 'deliver', repo: 'o/r', number: 5 }, 1);
  deepEqual(of([{ number: 1, state: 'OPEN' }]), []);
  equal(of([{ number: 1, state: 'OPEN' }, { number: 3, state: 'CLOSED' }]).length, 1);
  equal(of([]).length, 1);
});

const fixtures = { a: { number: 1 } as Issue, b: { number: 2 } as Issue, notReached: [] };
/** A clock that only the wait's own sleeps move. */
const clock = () => {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) } as unknown as Kit;
};

test('the search wait ends when both fixtures are found, and reports those never found', async () => {
  let reads = 0;
  const found = routes({
    'GET /search/issues': (_body: unknown, u: URL) => {
      equal(u.searchParams.get('advanced_search'), 'true');
      match(u.searchParams.get('q') ?? '', /is:blocking OR "Why a person" in:body/);
      reads++;
      // Another Issue the search matches is not waited for.
      return { items: reads > 1 ? [{ number: 1 }, { number: 2 }, { number: 8 }] : [{ number: 1 }, { number: 8 }] };
    },
  });
  const got = await awaitSearch(clock(), found.github, 'o/r', 'me', fixtures, 60_000, 15_000);
  deepEqual([[...got.found], got.notReached, reads], [[1, 2], [], 2]);

  const never = routes({ 'GET /search/issues': { items: [] } });
  const none = await awaitSearch(clock(), never.github, 'o/r', 'me', fixtures, 60_000, 15_000);
  equal(none.notReached.length, 2);
  match(none.notReached.join(), /did not return it within 1 min/);

  const failing = await awaitSearch(clock(), routes({}).github, 'o/r', 'me', fixtures, 60_000, 15_000);
  match(failing.notReached.join(), /GitHub's search failed/);
});

test('a fixture that changed during the run is not judged', async () => {
  const issue = (n: number, labels: string[] = []) => ({
    number: n, title: `T${n}`, html_url: url(n), state: 'open', labels: labels.map((name) => ({ name })),
  });
  const open = (...numbers: number[]) => numbers.map((number) => ({ number, state: 'open' }));
  const table = (bLabels: string[], cState = 'closed') => ({
    'GET /repos/o/r/issues/3': { ...issue(3), state: cState },
    'GET /repos/o/r/issues/1': issue(1),
    'GET /repos/o/r/issues/2': issue(2, bLabels),
    'GET /repos/o/r/issues/1/dependencies/blocked_by': [],
    'GET /repos/o/r/issues/1/dependencies/blocking': open(2, 5),
    'GET /repos/o/r/issues/2/dependencies/blocked_by': [...open(1), { number: 3, state: 'closed' }],
    'GET /repos/o/r/issues/2/dependencies/blocking': [],
    'GET /repos/o/r/issues/5/dependencies/blocked_by': [...open(1), { number: 3, state: 'closed' }],
  });
  const all = { ...fixtures, c: { number: 3 } as Issue };
  const deliver = [{ key: 'deliver', repo: 'o/r', number: 5 }];
  const read = (bLabels: string[], cState?: string) =>
    readManualState(context(routes(table(bLabels, cState)).github), 'o/r', all, new Set([1]), deliver);

  const same = await read([]);
  deepEqual(same.expected.map((f) => [f.number, f.title, f.searched]), [[1, 'T1', true], [2, 'T2', false]]);
  deepEqual(same.absent.map((f) => f.number), [5, 3]);
  deepEqual([same.openBlocker, same.notReached], [1, []]);

  const changed = await read(['pause']);
  deepEqual(changed.expected.map((f) => f.number), [1]);
  match(changed.notReached.join(), /sections fixture o\/r#2 is not as set up: open, labels \[pause\]/);

  // Left open, the closed blocker is a manual Issue, so listing it is not judged.
  const unclosed = await read([], 'open');
  deepEqual(unclosed.absent.map((f) => f.number), [5]);
  match(unclosed.notReached.join(), /closed blocker fixture o\/r#3 is not as set up: open/);
});
