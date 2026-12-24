import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { computeCoverage, crossCheck, loadMap, parseRuleId, validateMap, validateRegistry } from '../src/coverage.ts';
import { provisioning, scenarios as registered } from '../src/registry.ts';
import { isExcluded } from '../src/types.ts';
import type { Scenario } from '../src/types.ts';
import { map, passed, scenario, scenarioA, scenarios, step } from './fixtures.ts';

test('parseRuleId accepts R<section>.<n> only', () => {
  deepEqual(parseRuleId('R5.12'), { section: 5, n: 12 });
  deepEqual(parseRuleId('R0.1'), { section: 0, n: 1 });
  for (const bad of ['R5', 'R5.0', 'R05.1', 'r5.1', 'R5.1 ', 'R-1.2', 5])
    equal(parseRuleId(bad), undefined, String(bad));
});

test('validateMap accepts a well-formed map', () => {
  deepEqual(validateMap(map), { entries: map, errors: [] });
});

test('validateMap reports each malformed entry', () => {
  const cases: [unknown, RegExp][] = [
    [{}, /must be an array/],
    [[{ id: 'R1', platforms: ['linux'], scenarios: [] }], /id must match/],
    [
      [
        { id: 'R1.1', platforms: ['linux'], scenarios: [] },
        { id: 'R1.1', notE2e: 'x' },
      ],
      /duplicate id/,
    ],
    [[{ id: 'R1.1', platforms: [], scenarios: [] }], /platforms must be a non-empty array/],
    [[{ id: 'R1.1', platforms: ['bsd'], scenarios: [] }], /unknown platform "bsd"/],
    [[{ id: 'R1.1', platforms: ['linux'] }], /exactly one of/],
    [[{ id: 'R1.1', platforms: ['linux'], scenarios: [], notE2e: 'x' }], /unexpected key "platforms"/],
    [[{ id: 'R1.1', notE2e: ' ' }], /non-empty reason/],
    [[{ id: 'R1.1', platforms: ['linux'], scenarios: ['a', 'a'] }], /duplicate scenario id/],
    [['R1.1'], /must be an object/],
  ];
  for (const [raw, expected] of cases) {
    const { entries, errors } = validateMap(raw);
    deepEqual(entries, []);
    ok(
      errors.some((e) => expected.test(e)),
      `${JSON.stringify(raw)} -> ${errors.join('; ')}`,
    );
  }
});

test('validateRegistry reports duplicates, bad rule ids and unknown steps', () => {
  deepEqual(validateRegistry(scenarios, []), []);
  const errors = validateRegistry(
    [scenario('a', ['R3.1'], ['linux'], passed, ['missing']), scenario('a', ['bad'], [], passed)],
    [step('s', passed), step('s', passed)],
  );
  for (const expected of [
    /step s: duplicate id/,
    /scenario a: duplicate id/,
    /malformed rule id "bad"/,
    /at least one platform/,
    /unknown provisioning step missing/,
  ]) {
    ok(
      errors.some((e) => expected.test(e)),
      `${expected} in ${errors.join('; ')}`,
    );
  }
});

test('validateRegistry reports order declarations naming unknown scenarios, cycles and a list order that breaks them', () => {
  const s = (id: string, order: Scenario['order']) => ({ ...scenario(id, ['R3.1'], ['linux'], passed), order });
  deepEqual(
    validateRegistry([s('a', { first: true }), s('b', { after: ['a'] }), s('c', { rightAfter: 'b' }), s('z', { last: true })], []),
    [],
  );
  const cases: [Scenario[], RegExp][] = [
    [[s('a', { after: ['gone'] })], /scenario a: order names unknown scenario gone/],
    [[s('a', { rightAfter: 'gone' })], /scenario a: order names unknown scenario gone/],
    [[s('a', { after: ['b'] }), s('b', { after: ['a'] })], /form a cycle among a, b/],
    [[s('a', { after: ['b'] }), s('b', undefined)], /scenario a: must run after b, but the registry lists it before/],
    [[s('a', undefined), s('x', undefined), s('b', { rightAfter: 'a' })], /scenario b: must run right after a, but the registry does not list it directly after/],
    [[s('a', undefined), s('f', { first: true })], /scenario f: runs first, but the registry lists a before it/],
    [[s('z', { last: true }), s('a', undefined)], /scenario z: runs last, but the registry lists a after it/],
    [[s('a', { first: true, last: true }), s('b', undefined)], /form a cycle among a, b/],
  ];
  for (const [list, expected] of cases) {
    const errors = validateRegistry(list, []);
    ok(
      errors.some((e) => expected.test(e)),
      `${expected} in ${errors.join('; ')}`,
    );
  }
});

test('crossCheck passes when map and registry agree', () => {
  deepEqual(crossCheck(map, scenarios), []);
});

test('crossCheck reports every inconsistency', () => {
  const errors = crossCheck(
    [
      { id: 'R0.1', notE2e: '文件定位' },
      { id: 'R3.1', platforms: ['linux'], scenarios: ['ghost', 'b'] },
      { id: 'R3.2', platforms: ['linux'], scenarios: [] },
    ],
    [scenario('a', ['R3.2', 'R0.1', 'R9.9'], ['linux'], passed), scenario('b', ['R3.2'], ['linux'], passed)],
  );
  for (const expected of [
    /R3.1: lists unknown scenario ghost/,
    /R3.1: scenario b does not declare R3.1/,
    /scenario a: declares R3.2, but the map does not list it/,
    /scenario a: declares R0.1, which the coverage map does not test: 文件定位/,
    /scenario a: declares R9.9, which is not in the coverage map/,
  ]) {
    ok(
      errors.some((e) => expected.test(e)),
      `${expected} in ${errors.join('; ')}`,
    );
  }
});

test('computeCoverage counts a rule only when every required platform has a scenario', () => {
  deepEqual(computeCoverage(map, scenarios), {
    covered: 3,
    total: 4,
    percent: 75,
    uncovered: [{ id: 'R5.14', missingPlatforms: ['macos'] }],
  });
  const linuxOnly = computeCoverage(map, [scenarioA]);
  deepEqual(
    linuxOnly.uncovered.map((u) => [u.id, u.missingPlatforms]),
    [
      ['R3.2', ['windows']],
      ['R5.13', ['windows']],
      ['R5.14', ['macos']],
    ],
  );
  equal(computeCoverage([{ id: 'R0.1', notE2e: 'x' }], []).percent, 100);
});

test('the real coverage map is valid and consistent with the real registry', () => {
  const { entries, errors } = loadMap(new URL('../coverage-map.json', import.meta.url));
  deepEqual(errors, []);
  ok(entries.length > 0);
  deepEqual(validateRegistry(registered, provisioning), []);
  deepEqual(crossCheck(entries, registered), []);
});

test('the real coverage map requires no macOS coverage (Proposal R8.24)', () => {
  const { entries } = loadMap(new URL('../coverage-map.json', import.meta.url));
  const onMacos = entries.filter((e) => !isExcluded(e) && e.platforms.includes('macos')).map((e) => e.id);
  deepEqual(onMacos, [], `Proposal R8.24: e2e does not verify macOS, but these entries list it: ${onMacos.join(', ')}`);
  for (const id of ['R5.14', 'R8.24']) {
    const e = entries.find((x) => x.id === id);
    ok(e && isExcluded(e), `Proposal R8.24: ${id} must be a notE2e entry`);
  }
});

test('the real coverage map marks R8.26, R8.27, R8.28, R8.40 and R8.48–R8.50 not tested by e2e (Proposal R8.26, R8.27, R8.28, R8.40, R8.48, R8.49, R8.50)', () => {
  const { entries } = loadMap(new URL('../coverage-map.json', import.meta.url));
  const expected: [string, string][] = [
    ['R8.26', 'e2e 自身使用的測試機制'],
    ['R8.27', 'e2e 自身'],
    ['R8.28', 'e2e 自身'],
    ['R8.40', 'e2e 自身'],
    ['R8.48', 'e2e 自身'],
    ['R8.49', 'e2e 自身'],
    ['R8.50', 'e2e 自身'],
  ];
  for (const [id, reason] of expected) {
    const e = entries.find((x) => x.id === id);
    ok(e && isExcluded(e), `Proposal ${id}: ${id} must be a notE2e entry`);
    equal(e.notE2e, reason, `Proposal ${id}: the coverage map gives this reason`);
  }
});

test('loadMap reports an unreadable file', () => {
  match(loadMap(new URL('./missing.json', import.meta.url)).errors[0] ?? '', /cannot read/);
});

test('a provisioning step may require only earlier steps', () => {
  const steps = [step('b', passed, undefined, { requires: ['a'] }), step('a', passed)];
  deepEqual(validateRegistry([], steps), ['provisioning step b: requires a, which is not an earlier step']);
  deepEqual(validateRegistry([], [...steps].reverse()), []);
});
