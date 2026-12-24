// How dashboard-views compares the person view with GitHub's search (Proposal R9.14): the bounded
// re-reads and the verdict, without a page.
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { comparePersonView } from '../../scenarios/dashboard/person-compare.ts';
import type { CompareDeps, DrawnList } from '../../scenarios/dashboard/person-compare.ts';
import type { Issue } from '../../scenarios/dashboard/github.ts';

const issue = (number: number, more: Partial<Issue> = {}): Issue => ({
  id: number,
  node_id: `n${number}`,
  number,
  title: `Issue ${number}`,
  state: 'open',
  html_url: `https://github.com/o/exec/issues/${number}`,
  repo: 'o/exec',
  labels: ['scope'],
  ...more,
});

const A = issue(1);
const B = issue(2, { labels: ['request'] });
const other = issue(3, { repo: 'o/other' });

interface Step {
  listed: Issue[];
  /** The search results before and after this read; an Error makes that search fail. */
  before?: Issue[] | Error;
  after?: Issue[] | Error;
  unreliable?: string[];
  truncated?: string[];
  refresh?: string;
}

/** A comparison over scripted reads; `live` overrides what GitHub returns for an Issue now. */
function run(steps: Step[], { live = [], searched = [A, B] }: { live?: Issue[]; searched?: Issue[] } = {}) {
  let read = 0;
  let searches = 0;
  const counts = { reads: 0, refreshes: 0, waits: [] as number[] };
  const deps: CompareDeps = {
    sandboxes: ['o/exec', 'o/peer'],
    searched,
    async search() {
      // One search after the first read, then one before and one after each further read.
      const n = searches++;
      const step = steps[n === 0 ? 0 : Math.ceil(n / 2)] as Step;
      const result = (n % 2 === 1 ? step.before : step.after) ?? [A, B];
      if (result instanceof Error) throw result;
      return result;
    },
    async read(): Promise<DrawnList> {
      counts.reads++;
      const step = steps[read++] as Step;
      return { listed: step.listed, unreliable: step.unreliable ?? [], truncated: step.truncated ?? [] };
    },
    async issue(repo, number) {
      return [...live, A, B, other].find((i) => i.repo === repo && i.number === number) as Issue;
    },
    async refresh() {
      counts.refreshes++;
      return steps[read]?.refresh;
    },
    async wait(ms) {
      counts.waits.push(ms);
    },
  };
  return { result: comparePersonView(deps), counts };
}

const message = async (result: Promise<unknown>) => {
  let text = '';
  await rejects(result, (e: Error) => ((text = e.message), true));
  return text;
};

const thrice = (step: Step): Step[] => [step, step, step];

test('a list equal to the search ends at once, without a refresh', async () => {
  const { result, counts } = run([{ listed: [A, B] }]);
  deepEqual(await result, [A, B]);
  deepEqual(counts, { reads: 1, refreshes: 0, waits: [] });
});

test('an Issue missing once and then listed is no failure', async () => {
  const { result, counts } = run([{ listed: [A] }, { listed: [A, B] }]);
  deepEqual(await result, [A, B]);
  deepEqual(counts, { reads: 2, refreshes: 1, waits: [15_000] });
});

test('the same Issue missing in all three reads fails R9.14', async () => {
  const { result, counts } = run(thrice({ listed: [A] }));
  const text = await message(result);
  ok(text.startsWith('R9.14: '), text);
  ok(text.includes('o/exec#2 missing from the view'), text);
  ok(text.includes('in all 3 reads'), text);
  ok(text.includes('before the read returned it, the one after it returned it'), text);
  ok(!text.includes('precondition'), text);
  equal(counts.reads, 3);
  equal(counts.refreshes, 2);
});

test('an Issue missing in the last read only, or a different one in each read, is not reached', async () => {
  const lastOnly = await message(run([{ listed: [B] }, { listed: [B] }, { listed: [A] }]).result);
  ok(lastOnly.startsWith('precondition not reached: o/exec#2 missing'), lastOnly);
  ok(lastOnly.includes('not proven in every read'), lastOnly);
  const each = await message(run([{ listed: [A] }, { listed: [B] }, { listed: [A] }]).result);
  ok(each.startsWith('precondition not reached: '), each);
});

test('a proven fault comes before what was not judged', async () => {
  const text = await message(run([{ listed: [] }, { listed: [] }, { listed: [], before: [B] }]).result);
  ok(text.startsWith('R9.14: '), text);
  ok(text.indexOf('o/exec#2') < text.indexOf('precondition not reached: o/exec#1'), text);
  ok(text.includes('only one of the searches returned it'), text);
});

test('an Issue the search drops as well is not judged', async () => {
  const text = await message(run(thrice({ listed: [A], after: [A] })).result);
  ok(text.startsWith('precondition not reached: o/exec#2'), text);
});

test('an Issue closed or relabelled meanwhile is not reported', async () => {
  for (const now of [issue(2, { state: 'closed' }), issue(2, { labels: ['pause'] })]) {
    const { result, counts } = run([{ listed: [A] }], { live: [now] });
    deepEqual(await result, [A]);
    equal(counts.refreshes, 0);
  }
});

test('a listed Issue that no longer belongs but is still searched is not reported', async () => {
  const closed = issue(2, { state: 'closed', labels: ['request'] });
  const { result, counts } = run([{ listed: [A, closed] }], { live: [closed] });
  deepEqual(await result, [A, closed]);
  equal(counts.refreshes, 0);
});

test('a listed Issue that does not belong and is in no search in all three reads fails R9.14', async () => {
  const stray = issue(4, { labels: ['pause'] });
  const text = await message(run(thrice({ listed: [A, B, stray] })).result);
  ok(text.startsWith('R9.14: '), text);
  ok(text.includes('o/exec#4 listed in the view, although it is closed or has neither label'), text);
  ok(text.includes('did not return it'), text);
});

test('Issues of other repositories are not compared', async () => {
  const stray = issue(5, { repo: 'o/other', labels: [] });
  const { result, counts } = run([{ listed: [A, B, stray], after: [A, B, other] }], { searched: [A, B, other] });
  deepEqual(await result, [A, B, stray]);
  equal(counts.refreshes, 0);
});

test('a read that cannot be relied on proves nothing', async () => {
  const cases: [string, Step, string][] = [
    ['failed search', { listed: [A], after: new Error('boom') }, 'the Issue search failed: boom'],
    ['failed refresh', { listed: [A], refresh: 'the refresh did not end within 90 s' }, 'did not end within 90 s'],
    ['still being read', { listed: [A], unreliable: ['the page says that the Issues are still being read'] }, 'still being read'],
    ['changed', { listed: [A], unreliable: ['the list changed while it was read'] }, 'changed while it was read'],
    ['truncated', { listed: [A], truncated: ['the page says that the list is truncated'] }, 'truncated'],
  ];
  for (const [name, step, why] of cases) {
    // Only the third read is flawed, so the two proven reads before it must not make a fault.
    const text = await message(run([{ listed: [A] }, { listed: [A] }, step]).result);
    ok(text.startsWith('precondition not reached: '), `${name}: ${text}`);
    ok(text.includes(why), `${name}: ${text}`);
  }
});

test('a truncated list still proves a listed Issue that does not belong', async () => {
  const stray = issue(4, { labels: [] });
  const text = await message(run(thrice({ listed: [A, B, stray], truncated: ['cut'] })).result);
  ok(text.startsWith('R9.14: '), text);
});

test('a failed search without any difference does not end the comparison', async () => {
  const { result, counts } = run([{ listed: [A, B], after: new Error('boom') }, { listed: [A, B] }]);
  deepEqual(await result, [A, B]);
  equal(counts.reads, 2);
});
