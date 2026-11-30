// The repo view's graph edge check (Proposal R9.3, R1.14): an edge counts when a drawn segment
// joins the two Issues' node boxes, in either direction, or when an accessible name names exactly
// the two Issues of the pair, in either order and with any wording. A failure names the node
// boxes, the segments read and the ends that missed, and the edge-like elements and their names.
import { equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import {
  EDGE_END_TOLERANCE_PX,
  EDGE_ENDS_MAX,
  EDGE_NAMES_MAX,
  edgeEndsDetail,
  edgeLikeDetail,
  edgeNamesPair,
  fixtureTitle,
  segmentJoins,
} from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphBox, GraphIssue, GraphSegment } from '../../scenarios/dashboard/checks.ts';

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

// Node boxes laid out left to right with 100 px between them: B, then A, then P.
const BOX_B: GraphBox = { x: 0, y: 0, width: 100, height: 40 };
const BOX_A: GraphBox = { x: 200, y: 0, width: 100, height: 40 };
const BOX_P: GraphBox = { x: 400, y: 0, width: 100, height: 40 };
const BOXES = new Map([
  [B.number, BOX_B],
  [A.number, BOX_A],
  [P.number, BOX_P],
]);
const seg = (x1: number, y1: number, x2: number, y2: number, tag = 'path'): GraphSegment => ({
  tag,
  from: { x: x1, y: y1 },
  to: { x: x2, y: y2 },
});
const joinsBA = (s: GraphSegment, boxes = BOXES) => segmentJoins(s, [B.number, A.number], boxes);

test('a segment from one node box to the other joins the pair, in either direction', () => {
  equal(joinsBA(seg(100, 20, 200, 20)), true);
  equal(joinsBA(seg(200, 20, 100, 20)), true);
  equal(joinsBA(seg(50, 20, 250, 20, 'line')), true);
});

test('a segment that reaches only one node box does not join the pair', () => {
  equal(joinsBA(seg(100, 20, 150, 20)), false);
  equal(joinsBA(seg(150, 100, 250, 20)), false);
});

test('a segment drawn inside one node box, such as a stage track, joins nothing', () => {
  equal(joinsBA(seg(10, 30, 90, 30)), false);
  // B's box is touched by both ends even though one end also lies within reach of A's box.
  const wide: GraphBox = { x: 0, y: 0, width: 195, height: 40 };
  equal(joinsBA(seg(5, 20, 190, 20), new Map([...BOXES, [B.number, wide]])), false);
});

test('an end may stop up to the tolerance short of a node box, but no further', () => {
  const t = EDGE_END_TOLERANCE_PX;
  equal(joinsBA(seg(100 + t, 20, 200 - t, 20)), true);
  equal(joinsBA(seg(100 + t + 1, 20, 200 - t, 20)), false);
  equal(joinsBA(seg(100 + t, 20, 200 - t - 1, 20)), false);
  // Off a corner, the distance is measured to the corner, not along one axis.
  const d = t / Math.SQRT2;
  equal(joinsBA(seg(100 + d - 0.1, 40 + d - 0.1, 200, 20)), true);
  equal(joinsBA(seg(100 + d + 0.5, 40 + d + 0.5, 200, 20)), false);
});

test('a segment whose ends also reach a third node box is not the pair edge', () => {
  // A's end also lies within reach of a box drawn right against A.
  const near: GraphBox = { x: 305, y: 0, width: 100, height: 40 };
  equal(joinsBA(seg(100, 20, 300, 20), new Map([...BOXES, [P.number, near]])), false);
  // A segment from B through A on to P joins B and P, not B and A.
  equal(joinsBA(seg(100, 20, 400, 20)), false);
  equal(segmentJoins(seg(100, 20, 400, 20), [B.number, P.number], BOXES), true);
});

test('a segment cannot join a pair whose node box is missing', () => {
  equal(joinsBA(seg(100, 20, 200, 20), new Map([[B.number, BOX_B]])), false);
  equal(joinsBA(seg(100, 20, 200, 20), new Map()), false);
});

test('the geometry detail names both node boxes, rounded, and counts the segments read', () => {
  const box: GraphBox = { x: 10.4, y: 20.6, width: 99.5, height: 40.2 };
  const text = edgeEndsDetail([box, BOX_A], [seg(100, 20, 200, 20)]);
  match(text, /^node boxes 10,21 100×40 and 200,0 100×40; 1 segment read; /);
});

test('the geometry detail lists only the segments that miss a node box, rounded', () => {
  const text = edgeEndsDetail(
    [BOX_B, BOX_A],
    [seg(100, 20, 200, 20), seg(10.4, 30.6, 90.2, 30, 'line'), seg(600, 0, 700, 0, 'polyline')],
  );
  equal(
    text,
    `node boxes 0,0 100×40 and 200,0 100×40; 3 segments read; ends missing a node box (±${EDGE_END_TOLERANCE_PX} px): ` +
      'line (10,31)→(90,30), polyline (600,0)→(700,0)',
  );
});

test('the geometry detail caps the segments it lists and counts the rest', () => {
  const many = Array.from({ length: EDGE_ENDS_MAX + 3 }, (_, i) => seg(1000 + i, 0, 1100 + i, 0));
  const text = edgeEndsDetail([BOX_B, BOX_A], many);
  match(text, new RegExp(`; ${EDGE_ENDS_MAX + 3} segments read; `));
  match(text, / …\(3 more\)$/);
  equal((text.match(/→/g) ?? []).length, EDGE_ENDS_MAX);
  equal(text.includes(`(${1000 + EDGE_ENDS_MAX},0)`), false);
});

test('the geometry detail says when a node box is missing or no segment was read', () => {
  equal(edgeEndsDetail([BOX_B, undefined], []), 'node boxes 0,0 100×40 and no node box; no segments read');
  match(edgeEndsDetail([undefined, BOX_A], [seg(100, 20, 200, 20)]), /^node boxes no node box and 200,0 100×40; 1 segment read; .*path \(100,20\)→\(200,20\)$/);
});

test('the geometry detail says how each node box was chosen, or why one is missing, when given', () => {
  const how = '<article>, grown from its <h3> mark by title, 2 marks of which 0 mentions, in the graph; stopped below <div> holding #1043 (not a blocker)';
  equal(
    edgeEndsDetail([{ ...BOX_B, how }, undefined], [], EDGE_END_TOLERANCE_PX, [undefined, `only mentioned inside #${B.number}'s card`]),
    `node boxes 0,0 100×40 (${how}) and no node box (only mentioned inside #${B.number}'s card); no segments read`,
  );
  // Without a reason, a missing box reads as before.
  equal(edgeEndsDetail([{ ...BOX_B, how }, undefined], [], EDGE_END_TOLERANCE_PX, [undefined, undefined]), `node boxes 0,0 100×40 (${how}) and no node box; no segments read`);
});
