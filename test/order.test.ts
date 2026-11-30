import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { orderScenarios, ordered, scenarioGroups } from '../src/order.ts';
import type { Scenario, ScenarioOrder } from '../src/types.ts';
import { passed, scenario } from './fixtures.ts';

const s = (id: string, order?: ScenarioOrder, concurrent?: boolean): Scenario => {
  const base = { ...scenario(id, ['R1.1'], ['linux'], passed), ...(concurrent ? { concurrent } : {}) };
  return order ? ordered(base, order) : base;
};
const scores = (o: Record<string, number>) => new Map(Object.entries(o));
const ids = (list: Scenario[], sc?: Record<string, number>) =>
  orderScenarios(list, sc && scores(sc))
    .groups.map((g) => g.map((x) => x.id).join('+'))
    .join(' ');

test('with no scores, or none positive, the registry groups come back as they are', () => {
  const list = [s('a'), s('b', undefined, true), s('c', undefined, true), s('d')];
  for (const sc of [undefined, new Map<string, number>(), scores({ a: 0, d: 0 })]) {
    const r = orderScenarios(list, sc);
    deepEqual(r.groups, scenarioGroups(list));
    deepEqual(
      r.placements.map((p) => [p.id, p.from, p.to]),
      [
        ['a', 0, 0],
        ['b', 1, 1],
        ['c', 2, 2],
        ['d', 3, 3],
      ],
    );
    equal(r.fallback, undefined);
  }
});

test('higher scores run earlier; ties and unscored scenarios keep registry order', () => {
  equal(ids([s('a'), s('b'), s('c'), s('d')], { c: 5, d: 5, b: 1 }), 'c d b a');
  const r = orderScenarios([s('a'), s('b'), s('c')], scores({ c: 2 }));
  deepEqual(r.placements, [
    { id: 'c', from: 2, to: 0, score: 2 },
    { id: 'a', from: 0, to: 1 },
    { id: 'b', from: 1, to: 2 },
  ]);
});

test('an after holds a high score back, and lifting pulls its prerequisite forward with it', () => {
  const list = [s('a'), s('p'), s('b'), s('x', { after: ['p'] })];
  equal(ids(list, { x: 9 }), 'p x a b');
  const r = orderScenarios(list, scores({ x: 9 }));
  deepEqual(r.placements[0], { id: 'p', from: 1, to: 0, liftedBy: 'x' });
  // A higher-scoring scenario no declaration orders still goes first.
  equal(ids(list, { x: 9, b: 10 }), 'b p x a');
});

test('of two prerequisites sharing a lifted priority, the higher own score runs first, whatever their registry order', () => {
  const list = [s('p1'), s('p2'), s('x', { after: ['p1', 'p2'] })];
  equal(ids(list, { x: 9, p2: 3 }), 'p2 p1 x');
  equal(ids(list, { x: 9, p1: 3 }), 'p1 p2 x');
});

test('a last scenario with the highest score stays last and does not flatten the others', () => {
  const list = [s('a'), s('b'), s('c'), s('z', { last: true })];
  equal(ids(list, { z: 100, c: 2, b: 1 }), 'c b a z');
});

test('a first scenario stays first and is not lifted by later scenarios', () => {
  const list = [s('f1', { first: true }), s('f2', { first: true }), s('a'), s('b')];
  equal(ids(list, { b: 9 }), 'f1 f2 b a');
  equal(ids(list, { f2: 1, b: 9 }), 'f2 f1 b a');
  equal(orderScenarios(list, scores({ b: 9 })).placements[0]?.liftedBy, undefined);
  // Within the first block, its own after still holds and lifts.
  const chain = [s('f1', { first: true }), s('f2', { first: true, after: ['f1'] }), s('a')];
  equal(ids(chain, { f2: 9 }), 'f1 f2 a');
});

test('a concurrent group moves as a unit and never merges with another concurrent scenario', () => {
  const list = [s('c1', undefined, true), s('a'), s('g1', undefined, true), s('g2', undefined, true), s('b')];
  equal(ids(list, { g2: 5 }), 'g1+g2 c1 a b');
  equal(ids(list, { g2: 5, c1: 5 }), 'c1 g1+g2 a b');
  const r = orderScenarios(list, scores({ g2: 5 }));
  deepEqual(
    r.placements.map((p) => [p.id, p.to]),
    [
      ['g1', 0],
      ['g2', 1],
      ['c1', 2],
      ['a', 3],
      ['b', 4],
    ],
  );
});

test('rightAfter keeps the two adjacent, moving as one unit', () => {
  const list = [s('a'), s('u'), s('i', { rightAfter: 'u' }), s('b')];
  equal(ids(list, { i: 4 }), 'u i a b');
  equal(ids(list, { b: 4 }), 'b a u i');
  equal(ids(list, { a: 1, b: 4, u: 2 }), 'b u i a');
});

test('an after, rightAfter, first or last naming an absent scenario imposes nothing', () => {
  const list = [s('a'), s('b', { after: ['gone'] }), s('c', { rightAfter: 'gone' })];
  equal(ids(list, { c: 2, b: 1 }), 'c b a');
  // first and last only bind the scenarios present: without any first or last scenario, nothing is fixed.
  equal(ids([s('a'), s('b'), s('c', { after: ['f'] })], { c: 1 }), 'c a b');
});

test('a cycle falls back to registry order and names the scenarios involved', () => {
  const list = [s('a', { after: ['b'] }), s('b', { after: ['a'] }), s('c')];
  const r = orderScenarios(list, scores({ c: 3 }));
  deepEqual(r.groups, scenarioGroups(list));
  match(r.fallback ?? '', /cycle among a, b$/);
  equal(
    r.placements.every((p) => p.from === p.to),
    true,
  );
});
