import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { report, validateResult } from '../../src/gate/report.ts';
import type { RequestsFile } from '../../src/gate/requests.ts';
import { map, passed, scenario, step } from '../fixtures.ts';
import { FakeGate } from './fake.ts';

const env = { runId: '7', serverUrl: 'https://github.com', repository: 'taco3064/nibfin-e2e' };
const registry = {
  entries: map,
  scenarios: [
    scenario('a', ['R3.1', 'R3.2'], ['linux'], passed),
    scenario('b', ['R3.2', 'R5.13'], ['linux'], passed),
  ],
  steps: [step('host', passed)],
};
const planText = JSON.stringify({
  selection: { all: false, rules: [] },
  gaps: [],
  unselectedGaps: [],
  coverage: { passed: true, covered: 3, total: 3 },
  source: null,
});
const text = (scenarios: unknown[]) =>
  JSON.stringify({ meta: { platform: 'linux', runner: 'h' }, provisioning: [], scenarios, teardown: [] });
const entry = (over: Record<string, unknown>) => ({ id: 'a', rules: ['R3.1'], status: 'failed', reason: 'x', ...over });

async function decide(scenarios: unknown[]) {
  const gh = new FakeGate();
  gh.runs.set('7', { created_at: '2026-11-27T09:00:00Z', run_attempt: 1 });
  gh.jobs.set('7', []);
  let doc: RequestsFile | undefined;
  const out = await report({
    gh,
    env,
    registry,
    plan: { text: planText },
    results: [{ path: 'r.json', text: text(scenarios) }],
    requestsOut: (d) => (doc = d),
  });
  return { ...out, titles: (doc?.requests ?? []).map((r) => r.title) };
}

test('a scenario that ran and is waiting is listed with its observations and not filed', async () => {
  const { output, failed, titles } = await decide([
    entry({ status: 'waiting', reason: 'rule R3.1 is waiting on u; observed: y', failedRules: ['R3.1'] }),
  ]);
  equal(failed, false);
  deepEqual(titles, []);
  deepEqual(
    output.decisions.find((d) => d.subject === 'scenario a (linux)'),
    {
      subject: 'scenario a (linux)',
      decision: 'waiting after it ran, listed only',
      reason: 'rule R3.1 is waiting on u; observed: y',
    },
  );
  match(output.summary, /waiting after it ran, listed only/);
});

test('a dependent whose cause is only marked waiting is filed under its own title', async () => {
  const { titles } = await decide([
    entry({ status: 'waiting', failedRules: ['R3.1'] }),
    entry({ id: 'b', rules: ['R5.13'], causedBy: 'a' }),
  ]);
  deepEqual(titles, ['Scenario failed: b']);
});

test('a result file may omit failedRules; an invalid one is refused', () => {
  const usable = (e: Record<string, unknown>) => !('error' in validateResult('r.json', text([entry(e)]), registry));
  equal(usable({}), true);
  equal(usable({ failedRules: ['R3.1'] }), true);
  // Ids missing from the coverage map do not discard the file.
  equal(usable({ failedRules: ['R9.99'] }), true);
  for (const e of [
    { failedRules: [] },
    { failedRules: 'R3.1' },
    { failedRules: ['run state'] },
    { failedRules: ['R3.1, R3.2'] },
    { failedRules: ['R3.1'], status: 'passed' },
    { failedRules: ['R3.1'], blockedBy: 'host' },
  ])
    equal(usable(e), false, JSON.stringify(e));
});
