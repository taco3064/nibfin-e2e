// The repo view graph's edge names (Proposal R9.3, R1.14): an edge counts only by an accessible
// name naming exactly the dependent and the blocker, told by repository and number, in either order
// and with any wording. A title never counts as naming its Issue. A failure lists the names found.
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import {
  edgeNamesPair,
  FIXTURES,
  fixtureTitle,
  GRAPH_NAMES_MAX,
  graphFixtures,
  graphNames,
  graphRef,
  namesDetail,
  readName,
} from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphFixture, GraphIssues, NameEntry } from '../../scenarios/dashboard/checks.ts';

const VIEWED = 'o/r';
const PEER = 'o/peer-298';
type Key = Exclude<FixtureKey, 'E'>;
const NUMBERS: Record<Key, number> = { A: 1040, C: 1041, B: 1042, D: 1043, F: 1044, N: 1045, P: 1046 };

/** The fixtures as the scenario builds them from the created Issues, with P in the peer repository. */
function issues(numbers: Partial<Record<Key, number>> = {}, titles: Partial<Record<Key, string>> = {}): GraphIssues {
  const created = Object.fromEntries(
    FIXTURES.map((spec) => {
      const key = spec.key as Key;
      const repo = spec.repo === 'peer' ? PEER : VIEWED;
      const number = numbers[key] ?? NUMBERS[key];
      return [key, { repo, number, title: titles[key] ?? fixtureTitle(key), html_url: `https://github.com/${repo}/issues/${number}` }];
    }),
  ) as Parameters<typeof graphFixtures>[0];
  return { fixtures: graphFixtures(created), viewed: VIEWED };
}
const ISSUES = issues();
const of = (set: GraphIssues, key: Key) => set.fixtures.find((f) => f.key === key) as GraphFixture;
const edge = (name: string, from: Key = 'B', to: Key = 'A', set = ISSUES) =>
  edgeNamesPair(name, [of(set, from), of(set, to)], set);

test('the fixtures carry their repository, URL, blockers by key and closed state', () => {
  deepEqual(of(ISSUES, 'B').blockedBy, ['A', 'C', 'P']);
  equal(of(ISSUES, 'C').closed, true);
  equal(of(ISSUES, 'P').repo, PEER);
  equal(of(ISSUES, 'P').url, `https://github.com/${PEER}/issues/1046`);
  equal(graphRef(of(ISSUES, 'A'), VIEWED), '#1040');
  equal(graphRef(of(ISSUES, 'P'), VIEWED), `${PEER}#1046`);
});

test('an edge name matches its pair in either order, with or without connector words', () => {
  for (const name of [
    '#1042 → #1040',
    '#1042 blocked by #1040',
    '#1040 blocks #1042',
    '1042 1040',
    '1040-1042',
    '#1042-#1040',
    'edge #1040 #1042',
    'o/r#1042 → r#1040',
    'O/R#1042 → O/r#1040',
    `${fixtureTitle('B')} #1042 depends on ${fixtureTitle('A')} #1040`,
  ])
    equal(edge(name), true, name);
});

test('a title never counts as naming its Issue', () => {
  for (const name of [
    `${fixtureTitle('B')} depends on ${fixtureTitle('A')}`,
    `${fixtureTitle('A').toUpperCase()} → ${fixtureTitle('B')}`,
    `#1042 waits on ${fixtureTitle('A')}`,
    `${fixtureTitle('A')} blocks #1042`,
    '[e2e #298] Dashboard fi… → #1042',
  ])
    equal(edge(name), false, name);
  // The number inside a full or shortened title is not another number of the name.
  equal(edge(`#1042 ${fixtureTitle('B')} → #1040 [E2E #298] Dashb…`), true);
  // A title that is another's prefix is removed after the longer one.
  const longer = issues({}, { D: `${fixtureTitle('A')}B` });
  deepEqual(readName(`${fixtureTitle('A')}B and #1042`, longer).issues, [of(longer, 'B')]);
});

test('a name with only one Issue of the pair, a third Issue or an unknown one is not the edge', () => {
  for (const name of [
    '#1042',
    '1042',
    '#1042 → #1046',
    '#1042 → #1040 → #1044',
    '1042 1040 1044',
    '#1042 → #9999',
    '#1042 → #1040 #9999',
    '#10420 → #1040',
    '#1042 → other/repo#1040',
    '#1042 → other#1040',
    '',
  ])
    equal(edge(name), false, name);
});

test('beside a #n, another whole number is a plain number and not an Issue of the edge', () => {
  equal(edge('#1042 blocked by 1040'), false);
  equal(edge('#1042 → #1040 (1)'), false);
  const small = issues({ A: 1 });
  deepEqual(readName('#1042: 1 closed', small).issues, [of(small, 'B')]);
  deepEqual(readName('#1042: 1 closed', small).numbers, [1]);
});

test('one element naming several edges is none of them', () => {
  const name = 'edges #1042 → #1040, #1044 → #1040';
  equal(edge(name), false);
  equal(edge(name, 'F'), false);
});

test('digits inside a repository name are not numbers, and the peer Issue needs no more than its repository', () => {
  equal(edge(`#1042 → ${PEER}#1046`, 'B', 'P'), true);
  equal(edge('#1042 → peer-298#1046', 'B', 'P'), true);
  equal(edge('#1042 → #1046', 'B', 'P'), true);
  equal(edge('1042 1046', 'B', 'P'), true);
  equal(edge(`1042 1046 in ${PEER}`, 'B', 'P'), true);
  equal(edge('#1042 → o/r#1046', 'B', 'P'), false);
});

test('a same-numbered Issue of the other sandbox is never taken for the one meant', () => {
  const same = issues({ P: NUMBERS.A });
  equal(edge('#1042 → #1040', 'B', 'A', same), true);
  equal(edge('#1042 → #1040', 'B', 'P', same), false);
  equal(edge(`#1042 → ${PEER}#1040`, 'B', 'P', same), true);
  equal(edge(`#1042 → ${PEER}#1040`, 'B', 'A', same), false);
  equal(edge('#1042 → peer-298#1040', 'B', 'P', same), true);
});

const entry = (role: string, name: string): NameEntry => ({ role, name, control: role === 'button' });
const detail = (entries: NameEntry[]) => namesDetail(graphNames(entries, ISSUES), [of(ISSUES, 'B'), of(ISSUES, 'A')]);

test('a failure lists the names found with their roles, those naming an expected Issue first', () => {
  const text = detail([
    entry('RootWebArea', 'Dashboard #1042'),
    entry('StaticText', '#1042'),
    entry('button', 'Pause'),
    entry('link', '#9999'),
    entry('link', '#1040'),
    entry('image', '#1042 waits'),
    entry('generic', ''),
  ]);
  equal(text, 'accessible names found: link "#1040", image "#1042 waits", button "Pause"');
  equal(detail([entry('StaticText', '#1042'), entry('link', '#9999')]), 'no accessible names found');
});

test('a failure cuts each name and counts the names past its cap', () => {
  const text = detail(Array.from({ length: GRAPH_NAMES_MAX + 5 }, (_, i) => entry('image', `${i} ${'x'.repeat(200)}`)));
  match(text, /^accessible names found: image "0 x+", image "1 x+", /);
  match(text, / …\(5 more\)$/);
  equal(text.includes('x'.repeat(61)), false);
});
