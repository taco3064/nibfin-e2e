// The repo view's nodes and collapsed closed-blocker marker by accessible name (Proposal R9.3,
// R9.19, R9.21): a node names its Issue first and holds its Issue link; B's marker has its own name
// with B's number and the collapsed count, and is never a node, a holder of one, a link, or a pause
// or resume control. A failure lists the accessible names found.
import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import {
  closedBlockers,
  FIXTURES,
  fixtureTitle,
  graphFixtures,
  graphNames,
  namesDetail,
} from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphFixture, GraphIssues, NameEntry } from '../../scenarios/dashboard/checks.ts';

type Key = Exclude<FixtureKey, 'E'>;
const NUMBERS: Record<Key, number> = { A: 1040, C: 1041, B: 1042, D: 1043, F: 1044, N: 1045, P: 1046 };
const repoOf = (key: Key) => (key === 'P' ? 'o/peer' : 'o/r');
const url = (key: Key) => `https://github.com/${repoOf(key)}/issues/${NUMBERS[key]}`;

function issues(numbers: Partial<Record<Key, number>> = {}): GraphIssues {
  const created = Object.fromEntries(
    FIXTURES.map((spec) => {
      const key = spec.key as Key;
      return [key, { repo: repoOf(key), number: numbers[key] ?? NUMBERS[key], title: fixtureTitle(key), html_url: url(key) }];
    }),
  ) as Parameters<typeof graphFixtures>[0];
  return { fixtures: graphFixtures(created), viewed: 'o/r' };
}
const ISSUES = issues();
const of = (key: Key, set = ISSUES) => set.fixtures.find((f) => f.key === key) as GraphFixture;

/** One element and what it holds, flattened into the entries the accessibility tree gives. */
interface Tree {
  role: string;
  name: string;
  control?: boolean;
  url?: string;
  children?: Tree[];
}
function entries(...trees: Tree[]): NameEntry[] {
  const out: NameEntry[] = [{ role: 'RootWebArea', name: '#1042 1 closed', control: false }];
  const walk = ({ role, name, control, url: target, children }: Tree, parent: number) => {
    const at = out.push({ role, name, parent, control: control ?? role === 'button', ...(target ? { url: target } : {}) }) - 1;
    for (const c of children ?? []) walk(c, at);
  };
  for (const t of trees) walk(t, 0);
  return out;
}
const link = (key: Key, suffix = ''): Tree => ({ role: 'link', name: `#${NUMBERS[key]}`, url: url(key) + suffix, control: true });
const markerNames = (set: GraphIssues, ...trees: Tree[]) => {
  const list = entries(...trees);
  return graphNames(list, set).markers(of('B', set)).map((i) => list[i]?.name);
};
const markers = (...trees: Tree[]) => markerNames(ISSUES, ...trees);
const nodes = (key: Key, ...trees: Tree[]) => {
  const list = entries(...trees);
  return graphNames(list, ISSUES).nodes(of(key)).map((i) => list[i]?.name);
};

test('the collapsed count is the number of closed blockers of the dependent', () => {
  deepEqual(closedBlockers(of('B'), ISSUES.fixtures).map((f) => f.key), ['C']);
});

test('a node names its Issue first and holds its Issue link, in any role but link or heading', () => {
  for (const role of ['article', 'group', 'button', 'image', 'graphics-symbol'])
    deepEqual(nodes('B', { role, name: '#1042, waits on #1040, 1 closed', children: [link('B')] }), [
      '#1042, waits on #1040, 1 closed',
    ]);
  deepEqual(nodes('B', { role: 'group', name: '1042', children: [{ role: 'generic', name: '', children: [link('B', '#top')] }] }), ['1042']);
  deepEqual(nodes('B', { role: 'group', name: '1042', children: [link('B', '?tab=1')] }), ['1042']);
});

test('a mention, a heading, a link or a card without its link is never a node', () => {
  for (const tree of [
    { role: 'listitem', name: 'Waiting on #1042' },
    { role: 'heading', name: '#1042', children: [link('B')] },
    { ...link('B'), children: [link('B')] },
    { role: 'article', name: 'Waits #1040 then #1042', children: [link('B')] },
    { role: 'article', name: fixtureTitle('B'), children: [link('B')] },
    { role: 'article', name: '#1042', children: [link('A')] },
    { role: 'article', name: '#1042', children: [{ ...link('B'), url: `${url('B')}9` }] },
    { role: 'article', name: 'other/repo#1042', children: [link('B')] },
  ])
    deepEqual(nodes('B', tree), [], tree.name);
});

test("B's marker names B and the count, in any wording and anywhere", () => {
  for (const name of ['#1042, 1 closed blocker', '1 hidden under #1042', '1042: 1', 'o/r#1042 +1', '#1042 1 closed (#1041)', '1 run of #1042'])
    deepEqual(markers({ role: 'image', name }), [name]);
  const inner = { role: 'button', name: '#1042 +1' };
  deepEqual(markers({ role: 'article', name: '#1042, 1 closed blocker', children: [link('B'), inner] }), [inner.name]);
});

test('a name missing the number or the count, or naming another Issue, is no marker', () => {
  for (const name of [
    '1 closed blocker',
    '#1042 closed blockers',
    '#1042 2 closed',
    '#1042 #1',
    '#1040: 1 closed',
    '#1042 and #1040: 1 closed',
    '#1042, 1 closed, #9999',
    '1042 closed',
    '1042 1 7',
    `${fixtureTitle('B')}: 1 closed`,
    'o/peer#1042: 1 closed',
  ])
    deepEqual(markers({ role: 'button', name }), [], name);
});

test("B's node with the count in its name, and an element holding it, are never the marker", () => {
  const node = { role: 'button', name: '#1042, 1 closed blocker', children: [link('B')] };
  deepEqual(markers(node), []);
  deepEqual(markers({ role: 'group', name: 'graph of #1042: 1 closed', children: [node] }), []);
});

test("a card holding an open fixture's link, a link, a heading and what a link holds are never the marker", () => {
  const name = '#1042, 1 closed';
  deepEqual(markers({ role: 'article', name: `Card ${name}`, children: [link('A')] }), []);
  deepEqual(markers({ role: 'link', name }), []);
  deepEqual(markers({ role: 'heading', name }), []);
  deepEqual(markers({ ...link('C'), children: [{ role: 'image', name }] }), []);
  // The closed blocker's own link may be inside the marker.
  deepEqual(markers({ role: 'group', name, children: [link('C')] }), [name]);
});

test('a pause or resume control, wherever the word stands, and what it holds are never the marker', () => {
  for (const name of ['Pause #1042 (1 closed)', '#1042 1 closed: pause', 'Issue #1042, resume, 1']) {
    deepEqual(markers({ role: 'button', name }), [], name);
    deepEqual(markers({ role: 'button', name, children: [{ role: 'image', name: '#1042 1' }] }), [], name);
  }
});

test('without any #n, a name fitting both an edge and the marker is the marker on a control, else the edge', () => {
  const set = issues({ A: 1 });
  for (const control of [true, false]) {
    const list = entries({ role: control ? 'button' : 'image', name: '1042 1', control });
    const graph = graphNames(list, set);
    deepEqual(graph.markers(of('B', set)), control ? [1] : []);
    deepEqual(graph.edges(of('B', set), of('A', set)), control ? [] : [1]);
  }
  deepEqual(markerNames(set, { role: 'image', name: '#1042: 1' }), ['#1042: 1']);
});

test('an edge is never a node or inside one', () => {
  const edge = { role: 'image', name: '#1042 → #1040' };
  const list = entries({ role: 'article', name: '#1042 blocked by #1040', children: [link('B'), edge] }, edge);
  deepEqual(graphNames(list, ISSUES).edges(of('B'), of('A')), [4]);
});

test('a missing marker fails with the names found, with the dependent named first', () => {
  const graph = graphNames(entries({ role: 'button', name: 'Show closed' }, { role: 'button', name: '#1042 closed' }), ISSUES);
  equal(namesDetail(graph, [of('B'), of('C')]), 'accessible names found: button "#1042 closed", button "Show closed"');
});
