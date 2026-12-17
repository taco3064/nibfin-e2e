import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { report } from '../../src/gate/report.ts';
import type { ResultFile } from '../../src/gate/report.ts';
import type { RequestsFile } from '../../src/gate/requests.ts';
import { map, passed, scenario, step } from '../fixtures.ts';
import { FakeGate } from './fake.ts';
import type { FakeJob } from './fake.ts';

const E2E = 'taco3064/nibfin-e2e';
const env = { runId: '7', serverUrl: 'https://github.com', repository: E2E };
const registry = {
  entries: map,
  scenarios: [scenario('a', ['R3.1'], ['linux'], passed, ['nibfin']), scenario('b', ['R5.13'], ['windows'], passed)],
  steps: [step('host', passed), step('nibfin', passed, undefined, { requires: ['host'] })],
};
const stop = { where: 'gh nibfin run', recovery: 'at 2026-12-18T00:00:00Z', message: 'm', reason: 'r' };

const result = (platform: string, runner: string, body: Record<string, unknown> = {}) =>
  JSON.stringify({ meta: { platform, runner }, provisioning: [], scenarios: [], teardown: [], ...body });

const job = (name: string, conclusion: string, runner: string): FakeJob => ({
  name,
  status: 'completed',
  conclusion,
  runner_name: runner,
  html_url: `https://github.com/${E2E}/actions/runs/7/job/${name}`,
  steps: [{ name: 'Run e2e', conclusion: 'failure' }],
});

const plan = {
  text: JSON.stringify({
    selection: { all: false, rules: [] },
    gaps: [{ id: 'R5.13', missing: ['windows'] }],
    unselectedGaps: [],
    coverage: { passed: true, covered: 3, total: 3 },
    source: null,
  }),
};

async function run(results: ResultFile[], jobs: FakeJob[], leg?: { runner: string }) {
  const gh = new FakeGate();
  gh.runs.set('7', { created_at: '2026-12-17T09:00:00Z', run_attempt: 1 });
  gh.jobs.set('7', jobs);
  let doc: RequestsFile | undefined;
  const out = await report({ gh, env, plan, results, registry, ...(leg ? { leg } : {}), requestsOut: (d) => (doc = d) });
  deepEqual(gh.writes, []);
  return { ...out, doc, gh };
}

const failing = {
  scenarios: [{ id: 'a', rules: ['R3.1'], status: 'failed', reason: 'stopped: quota' }],
  teardown: [{ id: 'host', status: 'failed', reason: 'runner left' }],
};

test('a final report with a quota stop files nothing and fails with the quota and recovery time (Proposal R8.40)', async () => {
  const { output, failed, doc, gh } = await run(
    [
      { path: 'results/linux/result.json', text: result('linux', 'host-l', { ...failing, quotaStop: stop }) },
      { path: 'results/windows/result.json', text: '' },
    ],
    [job('run (ubuntu)', 'failure', 'host-l'), job('run (windows)', 'failure', 'host-w')],
  );
  equal(failed, true);
  deepEqual(doc, { version: 2, requests: [] });
  match(
    output.summary,
    /\| Cloudflare quota \| stopped: nothing filed \| the Cloudflare quota is used up; it recovers at 2026-12-18T00:00:00Z \(reported by gh nibfin run on linux\) \(Proposal R8\.40\) \|/,
  );
  for (const subject of ['Scenario failed: a', 'Teardown failed: host', 'Job failed: run \\(windows\\)', 'Coverage gap: R5.13'])
    match(output.summary, new RegExp(`\\| ${subject} \\| not filed: Cloudflare quota used up \\(Proposal R8\\.40\\) \\|`));
  equal(/failure: request|coverage gap: request|covered, to be commented/.test(output.summary), false);
  match(output.summary, /\| requests file \| written \| 0 requests: the Cloudflare quota stopped this run \(Proposal R8\.40\); 4 not filed \|/);
  deepEqual(
    gh.reads.filter((r) => r.includes('/issues') || r.includes('/search')),
    [],
  );
});

test('one quota-stopped leg among several keeps the whole run from filing', async () => {
  const { failed, doc } = await run(
    [
      { path: 'results/linux/result.json', text: result('linux', 'host-l', { ...failing }) },
      { path: 'results/windows/result.json', text: result('windows', 'host-w', { quotaStop: stop }) },
    ],
    [job('run (ubuntu)', 'failure', 'host-l')],
  );
  equal(failed, true);
  deepEqual(doc?.requests, []);
});

test('a leg report files nothing, quota stop or not, and keeps its decisions and exit code', async () => {
  for (const extra of [{}, { quotaStop: stop }]) {
    const { output, failed, doc } = await run(
      [{ path: 'leg/result.json', text: result('linux', 'host-l', { ...failing, ...extra }) }],
      [{ ...job('run (ubuntu)', 'failure', 'host-l'), status: 'in_progress', conclusion: null }],
      { runner: 'host-l' },
    );
    equal(failed, true);
    deepEqual(doc, { version: 2, requests: [] });
    match(output.summary, /\| Scenario failed: a \| failure: request \|/);
    match(output.summary, /\| requests file \| written \| 0 requests: a leg files nothing;/);
    equal(output.summary.includes('Cloudflare quota'), false);
  }
});

test('a malformed quotaStop makes the result unusable in the report, final or leg', async () => {
  const text = result('linux', 'host-l', { quotaStop: { where: 1 } });
  const final = await run([{ path: 'results/linux/result.json', text }], []);
  match(final.output.summary, /\| results\/linux\/result\.json \| no result \| quotaStop must be \{where, recovery, …\} \|/);
  equal(final.output.summary.includes('Cloudflare quota'), false);
  const leg = await run([{ path: 'leg/result.json', text }], [], { runner: 'host-l' });
  match(leg.output.summary, /\| leg\/result\.json \| no result \| quotaStop must be/);
});

test('a final report without a quota stop files as before', async () => {
  const { doc, failed } = await run(
    [{ path: 'results/linux/result.json', text: result('linux', 'host-l', failing) }],
    [job('run (ubuntu)', 'failure', 'host-l')],
  );
  equal(failed, true);
  deepEqual(
    doc?.requests.map((r) => r.title),
    ['Scenario failed: a', 'Teardown failed: host', 'Coverage gap: R5.13'],
  );
});
