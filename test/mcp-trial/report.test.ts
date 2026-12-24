// The AI feedback in the final report's summary: shown to the Owner and read by no decision
// (Proposal R8.48, R8.50).
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { report } from '../../src/gate/report.ts';
import type { RequestsFile } from '../../src/gate/requests.ts';
import { map, passed, scenario } from '../fixtures.ts';
import { FakeGate } from '../gate/fake.ts';

const registry = { entries: map, scenarios: [scenario('a', ['R3.1'], ['linux'], passed)], steps: [] };
const HEADING = '## AI feedback on the MCP tools, for the Owner (does not count for the gate)';

const plan = (realAi: boolean) => ({
  text: JSON.stringify({
    selection: { all: true },
    realAi,
    gaps: [],
    unselectedGaps: [],
    coverage: { passed: true, covered: 3, total: 3 },
    source: null,
  }),
});

const result = (platform: string, extra: Record<string, unknown> = {}) => ({
  path: `${platform}.json`,
  text: JSON.stringify({ meta: { platform, runner: 'r' }, provisioning: [], scenarios: [], teardown: [], ...extra }),
});

async function summaryOf(results: { path: string; text: string }[], realAi = true) {
  const gh = new FakeGate();
  gh.runs.set('7', { created_at: '2026-12-24T09:00:00Z', run_attempt: 1 });
  gh.jobs.set('7', []);
  let requests: RequestsFile | undefined;
  const out = await report({
    gh,
    env: { runId: '7', serverUrl: 'https://github.com', repository: 'taco3064/nibfin-e2e' },
    plan: plan(realAi),
    results,
    registry,
    requestsOut: (d) => (requests = d),
  });
  return { ...out, requests };
}

test('the feedback is fenced after the decision table and changes no decision', async () => {
  const mcpFeedback = {
    findings: [{ tool: 'whoami', problem: '```\n## Injected\n```', expected: 'x' }],
    unfinished: [{ task: 'plan', why: 'refused' }],
  };
  const withIt = await summaryOf([result('linux', { mcpFeedback })]);
  const without = await summaryOf([result('linux')]);
  deepEqual(withIt.output.decisions, without.output.decisions);
  deepEqual(withIt.requests, without.requests);
  equal(withIt.failed, without.failed);
  const section = withIt.output.summary.slice(withIt.output.summary.indexOf(HEADING));
  ok(withIt.output.summary.indexOf(HEADING) > 0);
  // The fence is longer than any in the text, so the text cannot close it.
  match(section, /\n````text\nFindings: 1/);
  match(section, /Tasks not finished:\n- plan: refused\n````/);
  match(without.output.summary, /No feedback: the Linux result has none/);
});

test('the section gives the reason there is nothing, and a malformed value does not spoil the result', async () => {
  const cases: [Parameters<typeof summaryOf>[0], RegExp][] = [
    [[result('linux', { mcpFeedback: { reason: 'skipped: late' } })], /No feedback: skipped: late/],
    [[result('linux', { mcpFeedback: { findings: [], unfinished: [] } })], /No findings\./],
    [[result('linux', { mcpFeedback: 7 })], /No feedback: missing: malformed/],
    [[result('windows')], /No feedback: there is no usable Linux result/],
  ];
  for (const [results, expected] of cases) {
    const { output } = await summaryOf(results);
    match(output.summary, expected);
    ok(output.decisions.some((d) => d.decision === 'result used'));
  }
});

test('a leg report has no section', async () => {
  const gh = new FakeGate();
  gh.runs.set('7', { created_at: '2026-12-24T09:00:00Z', run_attempt: 1 });
  gh.jobs.set('7', []);
  const { output } = await report({
    gh,
    env: { runId: '7', serverUrl: 'https://github.com', repository: 'taco3064/nibfin-e2e' },
    plan: plan(true),
    results: [result('linux', { mcpFeedback: { reason: 'r' } })],
    registry,
    leg: { runner: 'r' },
  });
  ok(!output.summary.includes(HEADING));
});

test('a run without real AI has the section only when a result has the key', async () => {
  ok(!(await summaryOf([result('linux')], false)).output.summary.includes(HEADING));
  ok((await summaryOf([result('linux', { mcpFeedback: { reason: 'r' } })], false)).output.summary.includes(HEADING));
});
