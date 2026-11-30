// The repo view's R9.3 collapsed closed-blocker marker (Proposal R9.3, R1.14): the marker is
// chosen among the dependent's items by role and accessible name or drawn text, a control is
// clicked only at a point that hits no link and anything else is only hovered, and when no marker
// is found the failure names the dependent's box and how it was chosen, what its node holds and
// where the closed blocker appears, or only the read's error when the page could not be read.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { chooseClosedMarker, closedMarkerFailure, MARKER_NAME } from '../../scenarios/dashboard/checks.ts';
import type { MarkerItem, MarkerRead } from '../../scenarios/dashboard/checks.ts';

const B = { key: 'B', number: 1042, repo: 'o/r' };
const C = { key: 'C', number: 1041, repo: 'o/r' };
const BOX = { x: 20, y: 300, width: 200, height: 120, how: '<article>, grown from its <h3> mark by title' };

const item = (over: Partial<MarkerItem>): MarkerItem => ({
  role: '<span>',
  name: '',
  text: '',
  control: false,
  place: 'inside',
  centre: [100, 360],
  ...over,
});
const read = (over: Partial<MarkerRead>): MarkerRead => ({ box: BOX, items: [], text: '', c: [], sig: '', ...over });

test('a control named for closed blockers is chosen by its accessible name and clicked', () => {
  const marker = item({ role: 'button', name: '1 closed blocker', text: '+1', control: true, at: [120, 400] });
  const got = chooseClosedMarker([item({ role: 'link', text: '#1040', link: true }), marker]);
  deepEqual(got, { item: marker, act: 'click' });
});

test('a control is chosen by its drawn text alone', () => {
  const marker = item({ role: 'button', text: '1 closed', control: true, at: [120, 400] });
  deepEqual(chooseClosedMarker([marker]), { item: marker, act: 'click' });
});

test('wording is matched by pattern, not one exact string', () => {
  for (const t of ['1 closed', 'Closed blockers', '+1', '+ 2', '3 more', 'hidden', 'collapsed']) ok(MARKER_NAME.test(t), t);
  for (const t of ['Waiting on', 'Blocked by', 'Shape Deliver Done', '#1041']) equal(MARKER_NAME.test(t), false, t);
});

test('a non-control marker is chosen and only hovered, never clicked', () => {
  const marker = item({ name: 'closed blocker', at: [100, 360] });
  deepEqual(chooseClosedMarker([marker]), { item: marker, act: 'hover' });
});

test('a control whose every point lands in a link is hovered, not clicked', () => {
  const marker = item({ role: 'button', name: '1 closed', control: true });
  deepEqual(chooseClosedMarker([marker]), { item: marker, act: 'hover' });
});

test('a link is never taken as a control, even if marked as one', () => {
  const link = item({ role: 'link', name: 'closed blocker', control: true, link: true, at: [50, 50] });
  const got = chooseClosedMarker([link]);
  equal(got?.act, 'hover');
});

test('controls come before other elements, inside before attached', () => {
  const span = item({ name: 'closed blocker' });
  const attached = item({ role: 'button', text: '+1', control: true, place: 'attached', at: [230, 300] });
  const inside = item({ role: 'button', text: '1 more', control: true, at: [120, 400] });
  equal(chooseClosedMarker([span, attached, inside])?.item, inside);
  equal(chooseClosedMarker([span, attached])?.item, attached);
});

test('no marker with C shown elsewhere names B, its controls, its text and where C is', () => {
  const r = read({
    items: [
      item({ role: 'button', name: 'Open', control: true, at: [1, 1] }),
      item({ role: 'link', text: '#1042', link: true }),
      item({ role: '<span>', text: 'P1', place: 'attached', why: '<span> 30×16 touching B\'s box' }),
    ],
    text: '[e2e #298] Dashboard fixture B #1042 Shape Deliver Done',
    c: [
      { how: 'drawn text <a> 40×16', where: 'in #1043\'s node' },
      { how: 'hidden text <span> 1×1', where: 'elsewhere' },
    ],
  });
  equal(chooseClosedMarker(r.items), undefined);
  const { expected, detail } = closedMarkerFailure(r, B, C, 'o/r');
  equal(expected, 'a collapsed closed-blocker marker on B (#1042) that lists C (#1041)');
  match(detail, /^B's node 20,300 200×120 \(<article>, grown from its <h3> mark by title\); /);
  match(detail, /controls inside: button "Open"; /);
  match(detail, /attached: <span> "P1" \(<span> 30×16 touching B's box\); /);
  match(detail, /text: "\[e2e #298\] Dashboard fixture B #1042 Shape Deliver Done"; /);
  match(detail, /C \(#1041\): drawn text <a> 40×16 in #1043's node, hidden text <span> 1×1 elsewhere$/);
});

test('no marker and C nowhere says so', () => {
  const { detail } = closedMarkerFailure(read({}), B, C, 'o/r');
  match(detail, /controls inside: none; attached: none; text: none; C \(#1041\): nowhere on the page$/);
});

test('long lists and text are capped', () => {
  const items = Array.from({ length: 25 }, (_, i) => item({ role: 'button', name: `b${i}`, control: true }));
  const { detail } = closedMarkerFailure(read({ items, text: 'x'.repeat(500) }), B, C, 'o/r');
  match(detail, /button "b19" …\(5 more\)/);
  equal(detail.includes('x'.repeat(301)), false);
});

test('a dependent without a node names why', () => {
  const { detail } = closedMarkerFailure(read({ box: undefined, boxMissing: 'only mentioned inside #1044\'s card' }), B, C, 'o/r');
  equal(detail, "B: no node (only mentioned inside #1044's card)");
});

test('an unreadable read names only its error', () => {
  const r = read({ error: 'Execution context was destroyed', items: [item({ role: 'button', name: 'x', control: true })] });
  const { detail } = closedMarkerFailure(r, B, C, 'o/r');
  equal(detail, 'the graph could not be read: "Execution context was destroyed"');
});

test('a blocker of another repository is named with its repository', () => {
  const { expected } = closedMarkerFailure(read({}), B, { key: 'C', number: 7, repo: 'o/peer' }, 'o/r');
  match(expected, /lists C \(o\/peer#7\)$/);
});
