import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/run.ts';
import { select } from '../src/select.ts';
import type { Selection } from '../src/select.ts';
import type { MapEntry, RunTarget, Scenario, ScenarioOutcome } from '../src/types.ts';
import { ruleList, waitingOutcome } from '../src/waiting-outcome.ts';
import { fakeHostContext as host, scenario } from './fixtures.ts';

const waiting = new Map([
  ['R1.1', ['u1', 'u2']],
  ['R1.2', ['u3']],
]);
const failed = (failedRules?: string[], extra: Partial<ScenarioOutcome> = {}): ScenarioOutcome => ({
  status: 'failed',
  reason: 'observed x',
  ...(failedRules ? { failedRules } : {}),
  ...extra,
});

test('a list of rule ids is non-empty and valid; anything else is none', () => {
  deepEqual(ruleList(['R1.1', 'R1.2']), ['R1.1', 'R1.2']);
  for (const bad of [undefined, 'R1.1', [], [1], ['run state'], ['R1.1, R1.2'], ['R1.1', 'x']])
    equal(ruleList(bad), undefined, JSON.stringify(bad));
});

test('only failures that are all on waiting rules make a failed outcome waiting', () => {
  deepEqual(waitingOutcome(failed(['R1.1', 'R1.2']), waiting), {
    status: 'waiting',
    reason:
      'rule R1.1 is waiting on u1, u2; rule R1.2 is waiting on u3; the scenario ran and failed only on waiting rules, observed: observed x',
    failedRules: ['R1.1', 'R1.2'],
  });
  const kept = [
    failed(['R1.1', 'R1.3']),
    failed(),
    failed([]),
    failed(['R1.1'], { causedBy: 'p' }),
    { status: 'passed' as const, reason: 'ok' },
  ];
  for (const o of kept) deepEqual(waitingOutcome(o, waiting), o);
});

const target: RunTarget = { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false };

async function ran(list: Scenario[], selection: Selection) {
  const entries: MapEntry[] = [...new Set(list.flatMap((s) => s.rules))].sort().map((id) => ({
    id,
    platforms: ['linux'],
    scenarios: list.filter((s) => s.rules.includes(id)).map((s) => s.id),
  }));
  const { selected } = select(entries, list, selection);
  return run({
    selection,
    selected,
    steps: [],
    target,
    host,
    log: () => {},
    waiting: [{ id: 'R1.1', issues: ['u'] }],
  });
}

test('a run marks a scenario that failed only on a waiting rule, also one outside the selection', async () => {
  const list = [
    scenario('only', ['R1.1', 'R1.2'], ['linux'], failed(['R1.1'])),
    scenario('both', ['R1.1', 'R1.2'], ['linux'], failed(['R1.1', 'R1.2'])),
    scenario('untied', ['R1.1', 'R1.2'], ['linux'], failed()),
    scenario('invalid', ['R1.1', 'R1.2'], ['linux'], failed(['run state'])),
    scenario('thrown', ['R1.1', 'R1.2'], ['linux'], new Error('boom')),
    scenario('passed', ['R1.1', 'R1.2'], ['linux'], { status: 'passed', reason: 'ok' }),
  ];
  for (const selection of [{ all: true }, { all: false, rules: ['R1.2'], sections: [] }] as Selection[]) {
    const r = await ran(list, selection);
    deepEqual(
      r.scenarios.map((s) => [s.id, s.status, s.failedRules]),
      [
        ['only', 'waiting', ['R1.1']],
        ['both', 'failed', ['R1.1', 'R1.2']],
        ['untied', 'failed', undefined],
        ['invalid', 'failed', undefined],
        ['thrown', 'failed', undefined],
        ['passed', 'passed', undefined],
      ],
    );
  }
});

test('an --all gate still fails on a scenario marked waiting', async () => {
  const r = await ran([scenario('only', ['R1.1', 'R1.2'], ['linux'], failed(['R1.1']))], { all: true });
  equal(r.scenarios[0]?.status, 'waiting');
  equal(r.gate?.passed, false);
});
