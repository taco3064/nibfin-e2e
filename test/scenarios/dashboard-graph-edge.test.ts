// The repo view's graph edge check (Proposal R9.3, R1.14): an accessible name counts as one
// edge when it names exactly the two Issues of the pair, in either order and with any wording,
// and a failure says how many edge-like elements the graph showed and what they were named.
import { equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { EDGE_NAMES_MAX, edgeLikeDetail, edgeNamesPair, fixtureTitle } from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphIssue } from '../../scenarios/dashboard/checks.ts';

const issue = (key: FixtureKey, number: number): GraphIssue => ({ number, title: fixtureTitle(key) });
const A = issue('A', 1040);
const B = issue('B', 1042);
const C = issue('C', 1041);
const P = issue('P', 1046);
const FIXTURES = [A, B, C, P, issue('D', 1043), issue('F', 1044), issue('N', 1045)];
const names = (name: string) => edgeNamesPair(name, [B, A], FIXTURES);

test('an edge name matches its pair in either order, with or without connector words', () => {
  for (const name of [
    '#1042 → #1040',
    '#1042 blocked by #1040',
    '#1040 blocks #1042',
    '1042 1040',
    '1040-1042',
    'edge #1040 #1042',
  ])
    equal(names(name), true, name);
});

test('an edge name may name the Issues by full title, or one by title and one by number', () => {
  equal(names(`${B.title} depends on ${A.title}`), true);
  equal(names(`${A.title.toUpperCase()} → ${B.title}`), true);
  equal(names(`#1042 waits on ${A.title}`), true);
  equal(names(`${A.title} blocks #1042`), true);
});

test('a name with only one Issue of the pair is not an edge', () => {
  equal(names('#1042'), false);
  equal(names(B.title), false);
  equal(names(`${B.title} #1042`), false);
  equal(names('#1042 → #1046'), false);
});

test('a name with more than the pair is not that edge', () => {
  equal(names(`${B.title} depends on ${A.title} #7`), false);
  equal(names(`${B.title} depends on ${A.title} and ${P.title}`), false);
  equal(names('#1042 blocked by #1040, #1046'), false);
  equal(names('#1042 blocked by #1040 and 12 more'), false);
});

test('a title is found only where it is not followed by a word character', () => {
  const AB: GraphIssue = { number: 1050, title: `${A.title}B` };
  const set = [...FIXTURES, AB];
  equal(edgeNamesPair(`${AB.title} → #1042`, [B, A], set), false);
  equal(edgeNamesPair(`${AB.title} → #1042`, [B, AB], set), true);
  // Without the longer title among the fixtures, "fixture AB" holds no title, so only #298 is left.
  equal(edgeNamesPair(`${A.title}B → #1042`, [B, A], FIXTURES), false);
});

test('the failure detail says when the graph has no edge-like elements', () => {
  equal(edgeLikeDetail([]), 'no edge-like elements in the graph');
});

test('the failure detail counts the edge-like elements and lists their names within the cap', () => {
  equal(edgeLikeDetail(['<path>']), '1 edge-like element; names: "<path>"');
  const many = Array.from({ length: EDGE_NAMES_MAX + 5 }, (_, i) => `edge ${i} ${'x'.repeat(100)}`);
  const text = edgeLikeDetail(many);
  match(text, new RegExp(`^${EDGE_NAMES_MAX + 5} edge-like elements; names: "edge 0 x+"`));
  match(text, / …\(5 more\)$/);
  equal(text.includes(`edge ${EDGE_NAMES_MAX} `), false);
  equal((text.match(/"/g) ?? []).length, EDGE_NAMES_MAX * 2);
  equal(text.includes('x'.repeat(60)), false);
});

test('the failure detail names a failed read instead of claiming an empty graph', () => {
  const text = edgeLikeDetail([], 'Execution context was destroyed');
  equal(text, 'the graph could not be read: "Execution context was destroyed"');
  equal(text.includes('no edge-like elements'), false);
  equal(edgeLikeDetail([], 'y'.repeat(500)).includes('y'.repeat(201)), false);
});
