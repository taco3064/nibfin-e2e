import { deepEqual, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { select } from '../src/select.ts';
import { map, scenarios } from './fixtures.ts';

const ids = (r: ReturnType<typeof select>) => ({
  rules: r.selected.entries.map((e) => e.id),
  excluded: r.selected.excluded.map((e) => e.id),
  scenarios: r.selected.scenarios.map((s) => s.id),
  errors: r.errors,
});

test('--all selects every rule and scenario', () => {
  deepEqual(ids(select(map, scenarios, { all: true })), {
    rules: ['R0.1', 'R3.1', 'R3.2', 'R5.13', 'R5.14'],
    excluded: ['R0.1'],
    scenarios: ['a', 'b'],
    errors: [],
  });
});

test('--rule selects a rule and the scenarios declaring it', () => {
  deepEqual(ids(select(map, scenarios, { all: false, rules: ['R5.13'], sections: [] })), {
    rules: ['R5.13'],
    excluded: [],
    scenarios: ['b'],
    errors: [],
  });
});

test('repeated --rule and --section combine as a union in map order', () => {
  deepEqual(ids(select(map, scenarios, { all: false, rules: ['R5.14', 'R3.1', 'R3.1'], sections: ['0'] })), {
    rules: ['R0.1', 'R3.1', 'R5.14'],
    excluded: ['R0.1'],
    scenarios: ['a'],
    errors: [],
  });
  deepEqual(ids(select(map, scenarios, { all: false, rules: [], sections: ['3', '5'] })).rules, [
    'R3.1',
    'R3.2',
    'R5.13',
    'R5.14',
  ]);
});

test('unknown or malformed rule ids and empty sections are errors', () => {
  const { errors } = select(map, scenarios, { all: false, rules: ['R9.1', 'X1'], sections: ['7', '03'] });
  for (const expected of [
    /--rule R9.1: not in the coverage map/,
    /--rule X1: not a rule id/,
    /--section 7: no rules/,
    /--section 03: not a section number/,
  ]) {
    ok(
      errors.some((e) => expected.test(e)),
      `${expected} in ${errors.join('; ')}`,
    );
  }
});

/** R1.1 only a scripted scenario covers, R1.2 only a real-AI one, R1.3 both. */
const modeMap = [
  { id: 'R1.1', platforms: ['linux' as const], scenarios: ['s'] },
  { id: 'R1.2', platforms: ['linux' as const], scenarios: ['ai'] },
  { id: 'R1.3', platforms: ['linux' as const], scenarios: ['s', 'ai'] },
];
const scripted = { id: 's', rules: ['R1.1', 'R1.3'], platforms: ['linux' as const], run: async () => passedOutcome };
const realAi = { ...scripted, id: 'ai', rules: ['R1.2', 'R1.3'], realAi: true };
const passedOutcome = { status: 'passed' as const, reason: 'ok' };

test('without real AI the real-AI scenarios are left out and the rules only they declare are not run in this mode', () => {
  const { selected } = select(modeMap, [scripted, realAi], { all: true });
  deepEqual(
    selected.scenarios.map((s) => s.id),
    ['s'],
  );
  deepEqual(
    selected.leftOut.map((s) => s.id),
    ['ai'],
  );
  // R1.3 is also declared by the scripted scenario, so it still runs.
  deepEqual(selected.notInMode, [
    { id: 'R1.2', reason: 'real-AI smoke rule (Proposal R8.27): runs only in a full run with real AI' },
  ]);
  const one = select(modeMap, [scripted, realAi], { all: false, rules: ['R1.2'], sections: [] }).selected;
  deepEqual([one.scenarios, one.notInMode.map((r) => r.id)], [[], ['R1.2']]);
});

test('with real AI every scenario runs and nothing is left out', () => {
  const { selected } = select(modeMap, [scripted, realAi], { all: true }, { realAi: true });
  deepEqual(
    selected.scenarios.map((s) => s.id),
    ['s', 'ai'],
  );
  deepEqual([selected.leftOut, selected.notInMode], [[], []]);
});
