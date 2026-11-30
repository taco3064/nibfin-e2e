import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../src/plan-file.ts';

const base = { selection: { all: false, rules: ['R3.1'] }, waiting: [] };
const read = {
  window: { runs: 12, since: '2026-11-01T00:00:00Z' },
  scenarios: { a: { failures: 3, score: 2.5 }, b: { failures: 0, score: 0 } },
};

test('a plan without history parses without one', () => {
  const plan = parsePlan(base);
  equal('error' in plan, false);
  equal('history' in plan, false);
});

test('a read history and a failed read both parse, with any selection', () => {
  deepEqual(parsePlan({ ...base, history: read }), {
    selection: { all: false, rules: ['R3.1'], sections: [] },
    waiting: [],
    realAi: false,
    history: read,
  });
  const failed = parsePlan({ selection: { all: true }, waiting: [], history: { reason: 'GitHub said 502' } });
  deepEqual('history' in failed && failed.history, { reason: 'GitHub said 502' });
});

test('an id such as __proto__ stays a plain entry', () => {
  const raw = JSON.parse(
    '{"selection":{"all":true},"waiting":[],"history":{"window":{"runs":1,"since":"x"},"scenarios":{"__proto__":{"failures":1,"score":1}}}}',
  );
  const plan = parsePlan(raw);
  const h = 'history' in plan ? plan.history : undefined;
  deepEqual(h && 'scenarios' in h ? Object.keys(h.scenarios) : [], ['__proto__']);
});

test('a malformed history is an error', () => {
  const bad: unknown[] = [
    null,
    [],
    'x',
    {},
    { reason: 3 },
    { reason: 'r', window: read.window, scenarios: {} },
    { window: read.window },
    { scenarios: {} },
    { ...read, extra: 1 },
    { window: { runs: -1, since: 'x' }, scenarios: {} },
    { window: { runs: 1.5, since: 'x' }, scenarios: {} },
    { window: { runs: 1, since: 2 }, scenarios: {} },
    { window: { runs: 1 }, scenarios: {} },
    { window: read.window, scenarios: [] },
    { window: read.window, scenarios: { a: { failures: 1 } } },
    { window: read.window, scenarios: { a: { failures: -1, score: 1 } } },
    { window: read.window, scenarios: { a: { failures: 1, score: -1 } } },
    { window: read.window, scenarios: { a: { failures: 1, score: '1' } } },
    { window: read.window, scenarios: { a: { failures: 1, score: 1, note: 'x' } } },
  ];
  for (const history of bad) {
    const plan = parsePlan({ ...base, history });
    match('error' in plan ? plan.error : '', /^history must be /, JSON.stringify(history));
  }
  // JSON has no Infinity, but a plan object built in code can.
  const inf = parsePlan({ ...base, history: { window: read.window, scenarios: { a: { failures: 1, score: Infinity } } } });
  equal('error' in inf, true);
});
