import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { report } from '../../src/gate/report.ts';
import type { ReportInput, ResultFile } from '../../src/gate/report.ts';
import type { ListEntry, RequestsFile } from '../../src/gate/requests.ts';
import { MAX_ORIGIN_HOPS, MAX_TIMELINE_READS } from '../../src/gate/cover.ts';
import { coveredTitle, coverIntro } from '../../src/gate/file.ts';
import { map, passed, scenario, step } from '../fixtures.ts';
import { FakeGate } from './fake.ts';
import type { FakeJob } from './fake.ts';

const E2E = 'taco3064/nibfin-e2e';
const env = { runId: '7', serverUrl: 'https://github.com', repository: E2E };
const scenarios = [
  scenario('a', ['R3.1', 'R3.2'], ['linux'], passed, ['nibfin']),
  scenario('b', ['R3.2', 'R5.13'], ['windows'], passed, ['nibfin']),
];
const steps = [step('host', passed), step('nibfin', passed, undefined, { requires: ['host'] })];
const registry = { entries: map, scenarios, steps };

const plan = (over: Record<string, unknown> = {}) => ({
  text: JSON.stringify({
    selection: { all: false, rules: [] },
    gaps: [],
    unselectedGaps: [],
    coverage: { passed: true, covered: 3, total: 3 },
    source: null,
    ...over,
  }),
});

function result(platform: string, runner: string | null, body: Record<string, unknown>): string {
  return JSON.stringify({ meta: { platform, runner }, provisioning: [], scenarios: [], teardown: [], ...body });
}

function gate(jobs: FakeJob[] = []) {
  const gh = new FakeGate();
  gh.runs.set('7', { created_at: '2026-11-27T09:00:00Z', run_attempt: 2 });
  gh.jobs.set('7', jobs);
  return gh;
}

const job = (name: string, conclusion: string | null, runner: string | null, status = 'completed') => ({
  name,
  status,
  conclusion,
  runner_name: runner,
  html_url: `https://github.com/${E2E}/actions/runs/7/job/${name}`,
  steps: [
    { name: 'checkout', conclusion: 'success' },
    { name: 'Run e2e', conclusion: 'failure' },
    { name: 'after', conclusion: 'skipped' },
  ],
});

/** The titles the decisions mark as requests, in the order they are listed. */
const requested = (output: { decisions: { subject: string; decision: string }[] }) =>
  output.decisions.filter((d) => /^(failure|coverage gap): request$/.test(d.decision)).map((d) => d.subject);

const titles = (requests: readonly ListEntry[]) => [...new Set(requests.map((r) => r.title))];
const platformsOf = (requests: readonly ListEntry[], title: string) =>
  requests.filter((r) => r.title === title).map((r) => r.platform);

/**
 * Runs one report and returns the requests it wrote out. Every run is checked to have made no
 * GitHub write and no `/user` read, no Issue read outside the final report's covering lookup, and
 * to list in its decisions exactly the requests it wrote out, one entry per leg of a failure.
 */
async function decide(input: ReportInput & { gh: FakeGate }) {
  let doc: RequestsFile | undefined;
  const out = await report({ ...input, requestsOut: (d) => (doc = d) });
  deepEqual(input.gh.writes, []);
  deepEqual(
    input.gh.reads.filter((r) => r.startsWith('/user') || (input.leg !== undefined && r.includes('/issues'))),
    [],
  );
  const requests: ListEntry[] = doc?.requests ?? [];
  deepEqual(titles(requests), requested(out.output));
  equal('filed' in out.output, false);
  return { ...out, requests };
}

test('root failures only: one request per failed step or scenario, merged across legs, with rules, runner and job link', async () => {
  const gh = gate([
    job('linux', 'failure', 'host-l'),
    job('windows', 'failure', 'host-w'),
    job('report', null, 'r', 'in_progress'),
  ]);
  const results: ResultFile[] = [
    {
      path: 'results/linux/result.json',
      text: result('linux', 'host-l', {
        provisioning: [
          { id: 'host', status: 'failed', reason: 'no ```podman' },
          { id: 'nibfin', status: 'failed', reason: 'provisioning step host failed', blockedBy: 'host' },
        ],
        scenarios: [
          {
            id: 'a',
            rules: ['R3.1', 'R3.2'],
            status: 'failed',
            reason: 'provisioning step nibfin failed',
            blockedBy: 'nibfin',
          },
        ],
      }),
    },
    {
      path: 'results/windows/result.json',
      text: result('windows', 'host-w', {
        provisioning: [{ id: 'host', status: 'failed', reason: 'no machine' }],
        scenarios: [
          { id: 'b', rules: ['R3.2', 'R5.13'], status: 'waiting', reason: 'not run: rule R5.13 is waiting on u' },
        ],
        teardown: [{ id: 'host', status: 'failed', reason: 'runner left' }],
      }),
    },
  ];
  const { output, failed, requests } = await decide({ gh, env, plan: plan(), results, registry });
  equal(failed, true);
  deepEqual(requested(output), ['Provisioning failed: host', 'Teardown failed: host']);
  const body = requests[0]?.body ?? '';
  match(body, /^The release gate run https:\/\/github.com\/taco3064\/nibfin-e2e\/actions\/runs\/7 \(attempt 2\)/);
  match(
    body,
    /### 1\. linux, runner `host-l`\n\n- Job: https:\/\/github.com\/taco3064\/nibfin-e2e\/actions\/runs\/7\/job\/linux\n- Related rules: R3\.1, R3\.2/,
  );
  match(body, /````text\nno ```podman\n````/);
  deepEqual(platformsOf(requests, 'Provisioning failed: host'), ['linux', 'windows']);
  match(requests[1]?.body ?? '', /### 1\. windows, runner `host-w`/);
  match(requests[2]?.body ?? '', /Related rules: R3\.2, R5\.13/);
  match(output.summary, /waiting, listed only/);
});

test('a failed, cancelled or timed-out job without a result requests "Job failed"; a passing run requests nothing', async () => {
  // Run 7 has no run name, so it is not a retest: its cancelled job is no delivery interruption.
  const gh = gate([
    job('linux', 'cancelled', 'gone'),
    job('select', 'timed_out', null),
    job('ok', 'success', 'x'),
    job('windows', 'failure', 'host-w'),
  ]);
  const results: ResultFile[] = [
    {
      path: 'w.json',
      text: result('windows', 'host-w', { scenarios: [{ id: 'b', rules: ['R3.2'], status: 'passed', reason: 'ok' }] }),
    },
    { path: 'broken.json', error: 'EACCES' },
  ];
  const { output, failed, requests } = await decide({ gh, env, plan: plan(), results, registry });
  equal(failed, true);
  deepEqual(requested(output), ['Job failed: linux', 'Job failed: select']);
  const body = requests[0]?.body ?? '';
  match(body, /conclusion `cancelled`/);
  match(body, /```text\nRun e2e: failure\n```/);
  match(output.summary, /broken\.json \| no result \| EACCES/);
  match(output.summary, /conclusion cancelled; no result from runner gone; cancelled but filed: not a retest run/);

  const quiet = gate([job('linux', 'success', 'host-l')]);
  const ok = await decide({
    gh: quiet,
    env,
    plan: plan(),
    results: [{ path: 'l.json', text: result('linux', 'host-l', {}) }],
    registry,
  });
  equal(ok.failed, false);
  deepEqual(ok.requests, []);
});

test('a forged or malformed result counts as no result', async () => {
  const forged = [
    result('linux', 'host-l', { scenarios: [{ id: 'ghost', rules: ['R3.1'], status: 'failed', reason: 'x' }] }),
    result('linux', 'host-l', { scenarios: [{ id: 'a', rules: ['R9.9'], status: 'failed', reason: 'x' }] }),
    result('linux', 'host-l', { provisioning: [{ id: 'host', status: 'failed', reason: 'x', blockedBy: 'evil' }] }),
    result('solaris', 'host-l', {}),
    JSON.stringify({ error: { kind: 'usage', messages: ['bad'] } }),
    'not json',
  ];
  for (const text of forged) {
    const gh = gate([job('linux', 'failure', 'host-l')]);
    const { output } = await decide({ gh, env, plan: plan(), results: [{ path: 'r.json', text }], registry });
    deepEqual(requested(output), ['Job failed: linux'], text);
    equal(output.decisions[0]?.decision, 'no result');
  }
});

test('selected gaps request "Coverage gap" and fail the run; unselected gaps are only listed outside --all', async () => {
  const gh = gate();
  const p = plan({
    gaps: [
      { id: 'R5.14', missing: ['macos'] },
      { id: 'R9.9', missing: 'not in coverage-map.json' },
    ],
    unselectedGaps: [{ id: 'R3.9', missingPlatforms: ['linux'] }],
    coverage: { passed: false, covered: 2, total: 3 },
    source: { issue: 'taco3064/nibfin-core#1', url: 'https://github.com/taco3064/nibfin-core/issues/1' },
  });
  const { output, failed, requests } = await decide({ gh, env, plan: p, results: [], registry });
  equal(failed, true);
  deepEqual(requested(output), ['Coverage gap: R5.14', 'Coverage gap: R9.9']);
  match(
    requests[0]?.body ?? '',
    /no scenario on macos\. It was selected by https:\/\/github.com\/taco3064\/nibfin-core\/issues\/1/,
  );
  match(requests[1]?.body ?? '', /R9\.9 is not in coverage-map\.json/);
  match(requests[0]?.body ?? '', /Every rule the coverage map does not exempt with a notE2e reason needs a scenario/);
  equal(/不測/.test(requests[0]?.body ?? ''), false);
  match(output.summary, /\| R3\.9 \| listed, not filed \|/);
  match(output.summary, /\| coverage check \| failed \| 2\/3 rules covered; fails the run only for --all/);
  deepEqual(output.coverage, { passed: false, covered: 2, total: 3 });

  const none = await decide({
    gh: gate(),
    env,
    plan: plan({
      unselectedGaps: [{ id: 'R3.9', missingPlatforms: ['linux'] }],
      coverage: { passed: false, covered: 2, total: 3 },
    }),
    results: [],
    registry,
  });
  equal(none.failed, false);
  deepEqual(none.requests, []);
  match(none.output.summary, /\| R3\.9 \| listed, not filed \|/);
  match(none.output.summary, /\| coverage check \| failed \| 2\/3/);

  // A selected gap fails the run by itself, even when the whole map is covered.
  const selected = await decide({
    gh: gate(),
    env,
    plan: plan({ gaps: [{ id: 'R5.13', missing: ['windows'] }] }),
    results: [],
    registry,
  });
  equal(selected.failed, true);
  deepEqual(requested(selected.output), ['Coverage gap: R5.13']);
});

test('a delivered retest whose selected rules are all notE2e passes although other rules are uncovered', async () => {
  const gh = gate();
  const p = plan({
    selection: { all: false, rules: [] },
    unselectedGaps: [
      { id: 'R3.9', missingPlatforms: ['linux'] },
      { id: 'R5.13', missingPlatforms: ['windows'] },
    ],
    coverage: { passed: false, covered: 181, total: 209 },
    source: { issue: 'taco3064/gh-nibfin#457', url: 'https://github.com/taco3064/gh-nibfin/issues/457' },
  });
  const { output, failed, requests } = await decide({ gh, env, plan: p, results: [], registry });
  equal(failed, false);
  deepEqual(requests, []);
  match(output.summary, /\| R3\.9 \| listed, not filed \|/);
  match(output.summary, /\| R5\.13 \| listed, not filed \|/);
  match(output.summary, /\| coverage check \| failed \| 181\/209 rules covered; fails the run only for --all/);
});

test('an --all plan fails on an uncovered rule and passes at 100%', async () => {
  const uncovered = await decide({
    gh: gate(),
    env,
    plan: plan({
      selection: { all: true },
      unselectedGaps: [{ id: 'R3.9', missingPlatforms: ['linux'] }],
      coverage: { passed: false, covered: 2, total: 3 },
    }),
    results: [],
    registry,
  });
  equal(uncovered.failed, true);
  deepEqual(uncovered.requests, []);
  match(uncovered.output.summary, /\| R3\.9 \| listed, not filed \|/);
  match(uncovered.output.summary, /\| coverage check \| failed \| 2\/3 rules covered \|/);

  const full = await decide({ gh: gate(), env, plan: plan({ selection: { all: true } }), results: [], registry });
  equal(full.failed, false);
  match(full.output.summary, /\| coverage check \| passed \| 3\/3 rules covered \|/);
});

test('a missing or unusable plan is a decision and fails the coverage check', async () => {
  for (const p of [
    { error: 'no --plan given' },
    { text: '{"gaps": "x"}' },
    plan({ selection: undefined }),
    plan({ selection: { all: 'yes' } }),
  ]) {
    const { output, failed } = await decide({ gh: gate(), env, plan: p, results: [], registry });
    equal(failed, true);
    equal(output.decisions[0]?.decision, 'no plan');
    equal(output.coverage, null);
  }
});

test('report runs once per leg, then once at the end, each listing its own requests', async () => {
  const windows = job('run (windows-2025)', null, 'host-w', 'in_progress');
  const ubuntu = job('run (ubuntu-24.04)', null, 'host-l', 'in_progress');
  const select = job('select', 'success', 's');
  const winResult = {
    path: 'leg/result.json',
    text: result('windows', 'host-w', {
      provisioning: [{ id: 'host', status: 'failed', reason: 'gh nibfin runner add failed' }],
      teardown: [{ id: 'host', status: 'failed', reason: 'runner left' }],
    }),
  };
  const linResult = {
    path: 'leg/result.json',
    text: result('linux', 'host-l', { provisioning: [{ id: 'host', status: 'failed', reason: 'no podman' }] }),
  };

  // The windows leg ends first and requests its own failures at once.
  const a = await decide({
    gh: gate([select, windows]),
    env,
    plan: { error: 'not read in leg mode' },
    results: [winResult],
    registry,
    leg: { runner: 'host-w' },
  });
  equal(a.failed, true);
  deepEqual(requested(a.output), ['Provisioning failed: host', 'Teardown failed: host']);
  const first = a.requests[0]?.body ?? '';
  match(first, /\*\*Provisioning failed\*\* in 1 leg\./);
  match(first, /- Job: https:\/\/github.com\/taco3064\/nibfin-e2e\/actions\/runs\/7\/job\/run \(windows-2025\)/);
  deepEqual(platformsOf(a.requests, a.requests[0]?.title ?? ''), ['windows']);
  equal(a.output.coverage, null);
  match(a.output.summary, /\| plan \| left to the final report \|/);
  equal(/\| no plan \||\| coverage check \|/.test(a.output.summary), false);

  // The ubuntu leg fails the same step: only its occurrence, no Job failed for windows.
  windows.status = 'completed';
  windows.conclusion = 'failure';
  const b = await decide({
    gh: gate([select, windows, ubuntu]),
    env,
    plan: { error: 'not read in leg mode' },
    results: [linResult],
    registry,
    leg: { runner: 'host-l' },
  });
  equal(b.failed, true);
  deepEqual(requested(b.output), ['Provisioning failed: host']);
  const second = b.requests[0]?.body ?? '';
  match(
    second,
    /\*\*Provisioning failed\*\* in 1 leg\.\n\n### 1\. linux, runner `host-l`\n\n- Job: https:\/\/github.com\/taco3064\/nibfin-e2e\/actions\/runs\/7\/job\/run \(ubuntu-24\.04\)/,
  );
  equal(second.includes('windows'), false);

  // The final report with both results and a plan gap lists them all, merged across legs.
  ubuntu.status = 'completed';
  ubuntu.conclusion = 'failure';
  const c = await decide({
    gh: gate([select, windows, ubuntu, job('report', null, 'r', 'in_progress')]),
    env,
    plan: plan({ gaps: [{ id: 'R5.13', missing: ['windows'] }] }),
    results: [
      { ...winResult, path: 'results/result-windows-2025/result.json' },
      { ...linResult, path: 'results/result-ubuntu-24.04/result.json' },
    ],
    registry,
  });
  equal(c.failed, true);
  deepEqual(requested(c.output), ['Provisioning failed: host', 'Teardown failed: host', 'Coverage gap: R5.13']);
  deepEqual(platformsOf(c.requests, c.requests[0]?.title ?? ''), ['windows', 'linux']);
});

test('a leg without a usable result requests "Job failed" for its own job; the final report does so for every such job', async () => {
  const windows = {
    ...job('run (windows-2025)', null, 'host-w', 'in_progress'),
    steps: [
      { name: 'checkout', conclusion: 'success' },
      { name: 'Run the harness', conclusion: 'failure' },
      { name: 'Upload result', conclusion: 'success' },
      { name: "File this leg's requests", conclusion: null },
    ],
  };
  const empty = { path: 'leg/result.json', text: '' };

  // The leg has no usable result: its own in-progress job is requested, with the steps that failed so far.
  const d = await decide({
    gh: gate([windows]),
    env,
    plan: { error: 'not read in leg mode' },
    results: [empty],
    registry,
    leg: { runner: 'host-w' },
  });
  equal(d.failed, true);
  deepEqual(requested(d.output), ['Job failed: run (windows-2025)']);
  const body = d.requests[0]?.body ?? '';
  match(body, /left no usable result; its leg reported this from its final step/);
  match(body, /- Steps that did not succeed so far:\n\n```text\nRun the harness: failure\n```/);
  match(body, /- Job: https:\/\/github.com\/taco3064\/nibfin-e2e\/actions\/runs\/7\/job\/run \(windows-2025\)/);

  // The final report sees the failed windows job without a result next to the ubuntu failure.
  windows.status = 'completed';
  windows.conclusion = 'failure';
  const e = await decide({
    gh: gate([windows, job('run (ubuntu-24.04)', 'failure', 'host-l'), job('report', null, 'r', 'in_progress')]),
    env,
    plan: plan(),
    results: [
      { path: 'results/result-windows-2025/result.json', text: '' },
      {
        path: 'results/result-ubuntu-24.04/result.json',
        text: result('linux', 'host-l', { provisioning: [{ id: 'host', status: 'failed', reason: 'no podman' }] }),
      },
    ],
    registry,
  });
  equal(e.failed, true);
  deepEqual(requested(e.output), ['Provisioning failed: host', 'Job failed: run (windows-2025)']);

  // A leg whose own job is not in the run requests nothing and leaves it to the final report.
  const lost = await decide({
    gh: gate([]),
    env,
    plan: { error: 'not read in leg mode' },
    results: [empty],
    registry,
    leg: { runner: 'gone' },
  });
  equal(lost.failed, false);
  deepEqual(lost.requests, []);
  match(lost.output.summary, /\| job on runner gone \| not found, left to the final report \|/);
});

test('a gap selected by several delivered Issues names each of them; a bad selectedBy makes no usable plan', async () => {
  const gh = gate();
  const urls = ['https://github.com/taco3064/nibfin-core/issues/1', 'https://github.com/taco3064/gh-nibfin/issues/4'];
  const p = plan({
    gaps: [{ id: 'R5.14', missing: ['macos'], selectedBy: urls }],
    coverage: { passed: false, covered: 2, total: 3 },
    sources: [],
    since: '2026-11-27T00:00:00Z',
  });
  const { output, failed, requests } = await decide({ gh, env, plan: p, results: [], registry });
  equal(failed, true);
  deepEqual(requested(output), ['Coverage gap: R5.14']);
  match(requests[0]?.body ?? '', /no scenario on macos\. It was selected by https:\S+issues\/1, https:\S+issues\/4\./);

  const bad = await decide({
    gh: gate(),
    env,
    plan: plan({ gaps: [{ id: 'R5.14', missing: ['macos'], selectedBy: [7] }] }),
    results: [],
    registry,
  });
  equal(bad.failed, true);
  deepEqual(bad.requests, []);
});

test('not-in-mode rules are listed, never filed; an --all plan without real AI fails the release check, other runs do not', async () => {
  const notInMode = [{ id: 'R3.1', reason: 'real-AI smoke rule (Proposal R8.27): runs only in a full run with real AI' }];
  const retest = await decide({ gh: gate(), env, plan: plan({ notInMode }), results: [], registry });
  equal(retest.failed, false);
  deepEqual(retest.requests, []);
  match(retest.output.summary, /\| R3\.1 \| not run in this mode, listed only \| real-AI smoke rule/);
  equal(/release check/.test(retest.output.summary), false);

  const all = await decide({ gh: gate(), env, plan: plan({ selection: { all: true }, notInMode }), results: [], registry });
  equal(all.failed, true);
  deepEqual(all.requests, []);
  match(all.output.summary, /\| release check \| failed \| 1 real-AI smoke rule is not run without real AI/);

  const real = await report({
    gh: gate(),
    env,
    plan: plan({ selection: { all: true }, realAi: true, notInMode: [] }),
    results: [],
    registry,
  });
  equal(real.failed, false);
});

test('a plan or result written before the real-AI mode reads as without real AI; bad mode fields make it unusable', async () => {
  const old = await report({
    gh: gate(),
    env,
    plan: plan({ selection: { all: true } }),
    results: [{ path: 'r.json', text: result('linux', 'h', {}) }],
    registry,
  });
  equal(old.failed, false);
  equal(old.output.decisions.find((d) => d.subject === 'r.json')?.decision, 'result used');
  for (const over of [{ realAi: 'yes' }, { notInMode: [{ id: 'R3.1' }] }]) {
    const bad = await report({ gh: gate(), env, plan: plan(over), results: [], registry });
    equal(bad.output.decisions[0]?.decision, 'no plan', JSON.stringify(over));
  }
  const r = await report({
    gh: gate(),
    env,
    plan: plan(),
    results: [{ path: 'r.json', text: JSON.stringify({ meta: { platform: 'linux', realAi: 1 }, provisioning: [], scenarios: [], teardown: [] }) }],
    registry,
  });
  match(r.output.summary, /\| r\.json \| no result \| meta\.realAi must be a boolean \|/);
});

// The collaborator scenarios as the gate sees them: collaborator-status, -hook and -remove need the
// registration collaborator-register makes in the same run (Proposal R8.20).
const collab = {
  entries: [
    ...map,
    { id: 'R5.60', platforms: ['linux'], scenarios: ['collaborator-register'] },
    { id: 'R5.62', platforms: ['linux'], scenarios: ['collaborator-register'] },
    { id: 'R5.63', platforms: ['linux'], scenarios: ['collaborator-remove'] },
    { id: 'R5.64', platforms: ['linux'], scenarios: ['collaborator-status'] },
    { id: 'R5.65', platforms: ['linux'], scenarios: ['collaborator-hook'] },
    { id: 'R6.7', platforms: ['linux'], scenarios: ['collaborator-hook'] },
  ] as typeof map,
  scenarios: [
    ...scenarios,
    scenario('collaborator-register', ['R5.60', 'R5.62'], ['linux'], passed),
    scenario('collaborator-status', ['R5.64'], ['linux'], passed),
    scenario('collaborator-hook', ['R6.7', 'R5.65'], ['linux'], passed),
    scenario('collaborator-remove', ['R5.63'], ['linux'], passed),
  ],
  steps,
};
const register = (status: string) => ({
  id: 'collaborator-register',
  rules: ['R5.60', 'R5.62'],
  status,
  reason: status === 'failed' ? 'R5.60: runner add registered nothing' : 'ok',
});
const dependents = [
  { id: 'collaborator-status', rules: ['R5.64'], reason: 'precondition not reached: status needs nibfin-peer' },
  { id: 'collaborator-hook', rules: ['R6.7', 'R5.65'], reason: 'precondition not reached: hook needs nibfin-peer' },
  { id: 'collaborator-remove', rules: ['R5.63'], reason: 'precondition not reached: remove needs nibfin-peer' },
].map((d) => ({ ...d, status: 'failed', causedBy: 'collaborator-register' }));

test('a scenario whose named cause failed in the same leg is listed in that scenario request, with every id, rule and result', async () => {
  const gh = gate([job('run (ubuntu-24.04)', null, 'host-l', 'in_progress')]);
  const legResult = {
    path: 'leg/result.json',
    text: result('linux', 'host-l', {
      scenarios: [register('failed'), ...dependents, { id: 'a', rules: ['R3.1'], status: 'failed', reason: 'own' }],
    }),
  };
  const leg = await decide({
    gh,
    env,
    plan: { error: 'not read in leg mode' },
    results: [legResult],
    registry: collab,
    leg: { runner: 'host-l' },
  });
  equal(leg.failed, true);
  deepEqual(requested(leg.output), ['Scenario failed: collaborator-register', 'Scenario failed: a']);
  const body = leg.requests[0]?.body ?? '';
  match(body, /- Related rules: R5\.60, R5\.62, R5\.64, R6\.7, R5\.65, R5\.63\n/);
  match(body, /```text\nR5\.60: runner add registered nothing\n```/);
  match(body, /because this scenario failed in the same run.*\(Proposal R8\.20\)/);
  for (const d of dependents) {
    match(body, new RegExp(`- Scenario \`${d.id}\`, related rules: ${d.rules.join(', ').replace(/\./g, '\\.')}; actual result:`));
    match(body, new RegExp(`\`\`\`text\n${d.reason}\n\`\`\``));
  }
  match(leg.output.summary, /scenario collaborator-hook \(linux\) \| listed in Scenario failed: collaborator-register \|/);

  // The final report computes the same grouping.
  const final = await decide({
    gh: gate([job('run (ubuntu-24.04)', 'failure', 'host-l')]),
    env,
    plan: plan(),
    results: [legResult],
    registry: collab,
  });
  deepEqual(requested(final.output), requested(leg.output));
  deepEqual(final.requests.map((r) => r.body.split('\n').slice(1)), leg.requests.map((r) => r.body.split('\n').slice(1)));
});

test('a scenario whose named cause passed, waited, is absent, was blocked or loops back is filed on its own', async () => {
  const cases: Record<string, unknown>[][] = [
    [register('passed'), ...dependents],
    [register('waiting'), ...dependents],
    dependents,
    [{ ...register('failed'), blockedBy: 'nibfin' }, ...dependents],
    [
      { ...register('failed'), causedBy: 'collaborator-status' },
      { ...dependents[0], causedBy: 'collaborator-register' },
    ],
    [{ ...dependents[0], causedBy: 'collaborator-status' }],
  ];
  const expected = [
    dependents.map((d) => `Scenario failed: ${d.id}`),
    dependents.map((d) => `Scenario failed: ${d.id}`),
    dependents.map((d) => `Scenario failed: ${d.id}`),
    dependents.map((d) => `Scenario failed: ${d.id}`),
    ['Scenario failed: collaborator-register', 'Scenario failed: collaborator-status'],
    ['Scenario failed: collaborator-status'],
  ];
  for (const [i, list] of cases.entries()) {
    const gh = gate([job('linux', 'failure', 'host-l')]);
    const text = result('linux', 'host-l', { scenarios: list });
    const { output, failed, requests } = await decide({ gh, env, plan: plan(), results: [{ path: 'r.json', text }], registry: collab });
    equal(failed, true);
    deepEqual(requested(output), expected[i], text);
    for (const r of requests) equal(r.body.includes('listed here instead of filed'), false, text);
  }
  // Without the field, as before.
  const gh = gate([job('linux', 'failure', 'host-l')]);
  const text = result('linux', 'host-l', {
    scenarios: [register('failed'), ...dependents.map((d) => ({ id: d.id, rules: d.rules, status: d.status, reason: d.reason }))],
  });
  const { requests } = await decide({ gh, env, plan: plan(), results: [{ path: 'r.json', text }], registry: collab });
  equal(requests.length, 4);
});

test('a causedBy that names no registry scenario, or is not a string, makes the result unusable', async () => {
  for (const causedBy of ['ghost', 7, 'nibfin']) {
    const gh = gate([job('linux', 'failure', 'host-l')]);
    const text = result('linux', 'host-l', { scenarios: [register('failed'), { ...dependents[0], causedBy }] });
    const { output } = await decide({ gh, env, plan: plan(), results: [{ path: 'r.json', text }], registry: collab });
    deepEqual(requested(output), ['Job failed: linux']);
    equal(output.decisions[0]?.decision, 'no result');
    match(output.decisions[0]?.reason ?? '', /scenarios\[1\]: causedBy is not a scenario/);
  }
});

/** An interrupted leg's result: collaborator-register failed with its dependents listed, `a` failed on its own, the rest not run. */
const interruptedResult = (failures = true) => ({
  path: 'leg/result.json',
  text: result('linux', 'host-l', {
    provisioning: [{ id: 'host', status: 'passed', reason: 'ok' }],
    scenarios: failures
      ? [register('failed'), ...dependents.slice(0, 2), { id: 'a', rules: ['R3.1'], status: 'failed', reason: 'own' }]
      : [],
    interrupted: {
      reason: 'interrupted by SIGTERM',
      notRun: { provisioning: ['nibfin'], scenarios: ['collaborator-remove'], teardown: ['host'] },
    },
  }),
});

/** A leg's own job, still in progress, whose harness step ended with `harness`. */
const runningLeg = (harness: string) => ({
  ...job('run (ubuntu-24.04)', null, 'host-l', 'in_progress'),
  steps: [
    { name: 'checkout', conclusion: 'success' },
    { name: 'Run the harness', conclusion: harness },
    { name: "File this leg's requests", conclusion: null },
  ],
});

const legReport = (gh: FakeGate, results: ResultFile[]) =>
  decide({ gh, env, plan: { error: 'not read in leg mode' }, results, registry: collab, leg: { runner: 'host-l' } });

test('a cancelled leg requests the failures its interrupted result recorded, lists what did not run, and no "Job failed"', async () => {
  const { output, failed, requests } = await legReport(gate([runningLeg('cancelled')]), [interruptedResult()]);
  equal(failed, true);
  deepEqual(requested(output), ['Scenario failed: collaborator-register', 'Scenario failed: a']);
  const body = requests[0]?.body ?? '';
  match(body, /- Scenario `collaborator-status`, related rules: R5\.64; actual result:/);
  match(body, /- Scenario `collaborator-hook`, related rules: R6\.7, R5\.65; actual result:/);
  equal(body.includes('collaborator-remove'), false);
  match(
    output.summary,
    /\| leg\/result\.json \| result used \| linux, runner host-l; interrupted: interrupted by SIGTERM; its job has a cancelled step; 1 scenario not run \|/,
  );
  match(output.summary, /\| scenario collaborator-remove \(linux\) \| not run: interrupted, not filed \| interrupted by SIGTERM \|/);
  match(output.summary, /\| provisioning step nibfin \(linux\) \| not run: interrupted, not filed \|/);
  match(output.summary, /\| teardown host \(linux\) \| not run: interrupted, not filed \|/);
  equal(/Scenario failed: collaborator-remove|Coverage gap/.test(output.summary), false);

  // A cancelled leg that recorded no failure, such as one cut off during provisioning, requests nothing.
  const quiet = await legReport(gate([runningLeg('cancelled')]), [interruptedResult(false)]);
  equal(quiet.failed, false);
  deepEqual(quiet.requests, []);
});

test('an interrupted result from a leg whose harness step failed, not cancelled, also requests "Job failed"', async () => {
  const { output, failed, requests } = await legReport(gate([runningLeg('failure')]), [interruptedResult()]);
  equal(failed, true);
  deepEqual(requested(output), [
    'Scenario failed: collaborator-register',
    'Scenario failed: a',
    'Job failed: run (ubuntu-24.04)',
  ]);
  const body = requests[2]?.body ?? '';
  match(body, /harness did not reach its end, and none of the job's steps ended `cancelled` so far; its recorded failures are filed on their own, and 1 scenario did not run/);
  match(body, /- Related rules: see the recorded failures, filed on their own\n/);
  match(body, /```text\nRun the harness: failure\n```/);
  match(output.summary, /no step of its job ended cancelled/);

  // A crash before any failure was recorded still files a request.
  const crash = await legReport(gate([runningLeg('failure')]), [interruptedResult(false)]);
  equal(crash.failed, true);
  deepEqual(requested(crash.output), ['Job failed: run (ubuntu-24.04)']);

  // A leg whose own job is not found leaves it to the final report.
  const lost = await legReport(gate([]), [interruptedResult(false)]);
  deepEqual(lost.requests, []);
  match(lost.output.summary, /\| job on runner host-l \| not found, left to the final report \|/);
});

test('the final report requests "Job failed" for an interrupted result only when its job was not cancelled', async () => {
  const final = (conclusion: string, results = [interruptedResult()]) => {
    const gh = gate([{ ...job('run (ubuntu-24.04)', conclusion, 'host-l'), steps: [] }]);
    return decide({ gh, env, plan: plan(), results, registry: collab });
  };
  const cancelledJob = await final('cancelled');
  deepEqual(requested(cancelledJob.output), ['Scenario failed: collaborator-register', 'Scenario failed: a']);
  match(cancelledJob.output.summary, /interrupted: interrupted by SIGTERM; its job was cancelled; 1 scenario not run/);
  match(cancelledJob.output.summary, /\| scenario collaborator-remove \(linux\) \| not run: interrupted, not filed \|/);

  for (const conclusion of ['failure', 'timed_out']) {
    const r = await final(conclusion);
    deepEqual(
      requested(r.output),
      ['Scenario failed: collaborator-register', 'Scenario failed: a', 'Job failed: run (ubuntu-24.04)'],
      conclusion,
    );
    match(
      r.requests[2]?.body ?? '',
      new RegExp(`conclusion \`${conclusion}\` before its harness reached its end; its recorded failures are filed on their own, and 1 scenario did not run`),
    );
    match(r.output.summary, new RegExp(`its job ended ${conclusion}, not cancelled`));
  }

  // A complete result still explains a failed job, as before.
  const complete = {
    path: 'r.json',
    text: result('linux', 'host-l', { scenarios: [{ id: 'a', rules: ['R3.1'], status: 'failed', reason: 'own' }] }),
  };
  const done = await final('failure', [complete]);
  deepEqual(requested(done.output), ['Scenario failed: a']);
});

test('a malformed interrupted field makes the result unusable', async () => {
  const bad: unknown[] = [
    'yes',
    { notRun: { provisioning: [], scenarios: [], teardown: [] } },
    { reason: 'x' },
    { reason: 'x', notRun: { provisioning: [], scenarios: ['nope'], teardown: [] } },
    { reason: 'x', notRun: { provisioning: ['a'], scenarios: [], teardown: [] } },
    { reason: 'x', notRun: { provisioning: [], scenarios: [] } },
  ];
  for (const interrupted of bad) {
    const gh = gate([runningLeg('cancelled')]);
    const { output } = await legReport(gh, [
      { path: 'leg/result.json', text: result('linux', 'host-l', { interrupted }) },
    ]);
    match(output.summary, /\| leg\/result\.json \| no result \| interrupted/, JSON.stringify(interrupted));
    // With no usable result, the leg files "Job failed" even though its harness step was cancelled:
    // run 7 is not a retest, so no later delivery interrupted it (Proposal R8.28).
    deepEqual(requested(output), ['Job failed: run (ubuntu-24.04)']);
    match(output.summary, /cancelled but filed: not a retest run/);
  }
});

/** Run 7 as a retest, started at 09:00:30, with these other `e2e.yml` dispatch runs listed newest first. */
function retestGate(jobs: FakeJob[], others: { id: number; created: string; title?: string }[], title = 'e2e · retest taco3064/nibfin-core#1') {
  const gh = gate(jobs);
  gh.runs.set('7', {
    created_at: '2026-11-27T09:00:00Z',
    run_attempt: 1,
    run_started_at: '2026-11-27T09:00:30Z',
    display_title: title,
  });
  gh.workflowRuns.set(
    `${E2E}/e2e.yml`,
    others.map((o) => ({
      id: o.id,
      event: 'repository_dispatch',
      status: 'in_progress',
      conclusion: null,
      display_title: o.title ?? `e2e · retest taco3064/nibfin-core#${o.id}`,
      created_at: o.created,
      run_started_at: o.created,
    })),
  );
  return gh;
}

const twoLater = [
  { id: 102, created: '2026-11-27T09:20:00Z' },
  { id: 101, created: '2026-11-27T09:10:00Z' },
];

test('a retest leg with no result that a later delivery cancelled files nothing and names the earliest later retest run', async () => {
  const gh = retestGate([runningLeg('cancelled')], twoLater);
  const { output, failed, requests } = await legReport(gh, []);
  equal(failed, false);
  deepEqual(requests, []);
  match(
    output.summary,
    /\| Job failed: run \(ubuntu-24\.04\) \| interrupted by a delivery, not filed \| Run the harness: cancelled; no usable result; later retest run https:\/\/github\.com\/taco3064\/nibfin-e2e\/actions\/runs\/101 \(Proposal R8\.28\) \|/,
  );
});

test('the final report files nothing for a retest job with no result that a later delivery cancelled', async () => {
  const gh = retestGate(
    [job('run (ubuntu-24.04)', 'cancelled', 'host-l'), job('run (windows-2025)', 'cancelled', 'host-w')],
    twoLater,
  );
  const { output, failed, requests } = await decide({ gh, env, plan: plan(), results: [], registry });
  equal(failed, false);
  deepEqual(requests, []);
  match(
    output.summary,
    /\| Job failed: run \(ubuntu-24\.04\) \| interrupted by a delivery, not filed \| conclusion cancelled; no usable result; later retest run https:\/\/github\.com\/taco3064\/nibfin-e2e\/actions\/runs\/101 \(Proposal R8\.28\) \|/,
  );
  match(output.summary, /\| Job failed: run \(windows-2025\) \| interrupted by a delivery, not filed \|/);
  // The later runs are read once for the whole report.
  equal(gh.reads.filter((r) => r.includes('/actions/workflows/e2e.yml/runs')).length, 1);
});

test('a cancelled job with no result is still filed when a condition is missing, and its reason names it', async () => {
  const cases: { name: string; gh: () => FakeGate; missing: RegExp }[] = [
    { name: 'no later run', gh: () => retestGate([runningLeg('cancelled')], []), missing: /no later retest run for a delivery was found created after 2026-11-27T09:00:30Z/ },
    {
      name: 'later run is a Proposal update or manual',
      gh: () =>
        retestGate(
          [runningLeg('cancelled')],
          [
            { id: 101, created: '2026-11-27T09:10:00Z', title: 'e2e · Spec updated' },
            { id: 102, created: '2026-11-27T09:20:00Z', title: 'e2e · manual' },
          ],
        ),
      missing: /no later retest run for a delivery was found/,
    },
    {
      name: 'retest created before this attempt started',
      gh: () => retestGate([runningLeg('cancelled')], [{ id: 101, created: '2026-11-27T09:00:10Z' }]),
      missing: /no later retest run for a delivery was found/,
    },
    {
      name: 'manual run',
      gh: () => retestGate([runningLeg('cancelled')], twoLater, 'e2e · manual'),
      missing: /not a retest run \(its run name does not start with 'e2e · retest '\)/,
    },
    {
      name: 'runs list denied',
      gh: () => {
        const gh = retestGate([runningLeg('cancelled')], twoLater);
        gh.deny.set(`GET /repos/${E2E}/actions/workflows/e2e.yml/runs`, 403);
        return gh;
      },
      missing: /later retest runs could not be read: .*403/,
    },
  ];
  for (const c of cases) {
    const { output, failed } = await legReport(c.gh(), []);
    equal(failed, true, c.name);
    deepEqual(requested(output), ['Job failed: run (ubuntu-24.04)'], c.name);
    match(output.summary, /no usable result from runner host-l; cancelled but filed: /, c.name);
    match(output.summary, c.missing, c.name);
  }

  // The final report files the same way, naming the missing condition.
  const final = await decide({
    gh: retestGate([job('run (ubuntu-24.04)', 'cancelled', 'host-l')], []),
    env,
    plan: plan(),
    results: [],
    registry,
  });
  deepEqual(requested(final.output), ['Job failed: run (ubuntu-24.04)']);
  match(final.output.summary, /conclusion cancelled; no result from runner host-l; cancelled but filed: no later retest run/);
});

test('a failed or timed-out job with no result in a retest is filed even when a later retest run exists', async () => {
  const legGh = retestGate([runningLeg('failure')], twoLater);
  const leg = await legReport(legGh, []);
  deepEqual(requested(leg.output), ['Job failed: run (ubuntu-24.04)']);
  match(leg.output.summary, /\| no usable result from runner host-l \|/);
  for (const conclusion of ['failure', 'timed_out']) {
    const gh = retestGate([job('run (ubuntu-24.04)', conclusion, 'host-l')], twoLater);
    const { output, failed } = await decide({ gh, env, plan: plan(), results: [], registry });
    equal(failed, true, conclusion);
    deepEqual(requested(output), ['Job failed: run (ubuntu-24.04)'], conclusion);
    match(output.summary, new RegExp(`\\| conclusion ${conclusion}; no result from runner host-l \\|`));
    // A job that was not cancelled never needs the later runs.
    equal(gh.reads.filter((r) => r.includes('/actions/workflows/')).length, 0, conclusion);
  }
});

test('--requests-out gets every request the final report decides on, in order, and nothing is written to GitHub', async () => {
  const gh = gate([job('linux', 'failure', 'host-l'), job('windows', 'failure', 'host-w'), job('select', 'timed_out', null)]);
  const results: ResultFile[] = [
    {
      path: 'l.json',
      text: result('linux', 'host-l', { provisioning: [{ id: 'host', status: 'failed', reason: 'no podman' }] }),
    },
    {
      path: 'w.json',
      text: result('windows', 'host-w', { provisioning: [{ id: 'host', status: 'failed', reason: 'no machine' }] }),
    },
  ];
  const docs: RequestsFile[] = [];
  const { output, failed } = await report({
    gh,
    env,
    plan: plan({ gaps: [{ id: 'R5.14', missing: ['macos'] }] }),
    results,
    registry,
    requestsOut: (doc) => docs.push(doc),
  });
  equal(failed, true);
  deepEqual(gh.writes, []);
  equal(docs.length, 1);
  const doc = docs[0] as RequestsFile;
  deepEqual(Object.keys(doc), ['version', 'requests']);
  deepEqual(doc.version, 2);
  deepEqual(titles(doc.requests), requested(output));
  deepEqual(
    doc.requests.map((r) => [r.title, r.platform, r.assignee]),
    [
      ['Provisioning failed: host', 'linux', 'taco3064'],
      ['Provisioning failed: host', 'windows', 'taco3064'],
      ['Job failed: select', undefined, 'taco3064'],
      ['Coverage gap: R5.14', undefined, 'taco3064'],
    ],
  );
  const [linux, windows, job_] = doc.requests;
  match(linux?.body ?? '', /\*\*Provisioning failed\*\* in 1 leg\.[\s\S]*no podman/);
  equal(/no machine/.test(linux?.body ?? ''), false);
  match(windows?.body ?? '', /no machine/);
  equal(/nibfin-(e2e|plus):run/.test(JSON.stringify(doc)), false);
  deepEqual(Object.keys(job_ ?? {}), ['title', 'body', 'assignee']);
  match(output.summary, /\| requests file \| written \| 3 requests \|/);
});

test('--requests-out in leg mode holds only the leg\'s own requests; an empty run writes none', async () => {
  const gh = gate([job('run (windows-2025)', null, 'host-w', 'in_progress'), job('linux', 'failure', 'host-l')]);
  const docs: RequestsFile[] = [];
  const results: ResultFile[] = [
    {
      path: 'leg/result.json',
      text: result('windows', 'host-w', { teardown: [{ id: 'host', status: 'failed', reason: 'runner left' }] }),
    },
  ];
  const leg = await report({
    gh,
    env,
    plan: { error: 'not read in leg mode' },
    results,
    registry,
    leg: { runner: 'host-w' },
    requestsOut: (doc) => docs.push(doc),
  });
  equal(leg.failed, true);
  deepEqual(
    docs[0]?.requests.map((r) => r.title),
    ['Teardown failed: host'],
  );
  deepEqual(docs[0]?.requests.map((r) => r.platform), ['windows']);

  const empty = await report({ gh: gate(), env, plan: plan(), results: [], registry, requestsOut: (doc) => docs.push(doc) });
  equal(empty.failed, false);
  deepEqual(docs[1]?.requests, []);
  match(empty.output.summary, /\| requests file \| written \| 0 requests \|/);
});

test('a failed requests-file write fails the run with no GitHub write; without the callback nothing changes', async () => {
  const results: ResultFile[] = [
    {
      path: 'l.json',
      text: result('linux', 'host-l', { provisioning: [{ id: 'host', status: 'failed', reason: 'no podman' }] }),
    },
  ];
  const broken = gate([job('linux', 'failure', 'host-l')]);
  const bad = await report({
    gh: broken,
    env,
    plan: plan(),
    results,
    registry,
    requestsOut: () => {
      throw new Error('EACCES: permission denied');
    },
  });
  equal(bad.failed, true);
  deepEqual(requested(bad.output), ['Provisioning failed: host']);
  deepEqual(broken.writes, []);
  match(bad.output.summary, /\| requests file \| failed \| EACCES: permission denied \|/);

  const plain = await report({ gh: gate([job('linux', 'failure', 'host-l')]), env, plan: plan(), results, registry });
  deepEqual(
    plain.output.decisions,
    bad.output.decisions.filter((d) => d.subject !== 'requests file'),
  );
  equal(/requests file/.test(plain.output.summary), false);

  // A passing run, final or leg, is failed only by its requests-file write.
  const quiet = await report({
    gh: gate(),
    env,
    plan: plan(),
    results: [],
    registry,
    requestsOut: () => {
      throw new Error('ENOSPC');
    },
  });
  equal(quiet.failed, true);
  const quietLeg = await report({
    gh: gate(),
    env,
    plan: { error: 'not read in leg mode' },
    results: [],
    registry,
    leg: { runner: 'gone' },
    requestsOut: () => {
      throw new Error('ENOSPC');
    },
  });
  equal(quietLeg.failed, true);
});

test('a GitHub read failing before the decision writes no requests file', async () => {
  const gh = gate();
  gh.crash = { at: 'GET /repos/taco3064/nibfin-e2e/actions/runs/7/jobs' };
  let called = false;
  await rejects(
    report({ gh, env, plan: plan(), results: [], registry, requestsOut: () => (called = true) }),
    /simulated crash/,
  );
  equal(called, false);
});

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`;
const CORE = 'taco3064/nibfin-core';
const FAILED_A = 'Scenario failed: a';

/** Both legs fail scenario `a`. */
const bothLegs: ResultFile[] = ['linux', 'windows'].map((platform) => ({
  path: `${platform}.json`,
  text: result(platform, `host-${platform}`, {
    scenarios: [{ id: 'a', rules: ['R3.1'], status: 'failed', reason: `${platform} broke` }],
  }),
}));

/** A closed earlier request for scenario `a`. */
function earlierRequest(gh: FakeGate) {
  return gh.addIssue(E2E, { title: FAILED_A, labels: ['request'], state: 'closed' });
}

/** An Issue of `repo` whose `Origin:` line names `parent`. */
function fromOrigin(gh: FakeGate, repo: string, parent: string, over: Partial<{ state: 'open' | 'closed'; labels: string[] }> = {}) {
  return gh.addIssue(repo, { title: 'next', labels: ['scope'], body: `## Gap\n\nOrigin: ${parent}\n`, ...over });
}

const covering = (gh: FakeGate, leg?: { runner: string }) =>
  decide({ gh, env, plan: plan(), results: leg ? bothLegs.slice(0, 1) : bothLegs, registry, ...(leg ? { leg } : {}) });
const lookupRows = (output: { decisions: { subject: string; decision: string; reason: string }[] }) =>
  output.decisions.filter((d) => /^cover/.test(d.decision));

test('a covered scenario names the covering Issue on every platform entry, with an intro that names it', async () => {
  const gh = gate();
  const root = earlierRequest(gh);
  // A closed Issue and an open one without a covering label are walked through, not chosen.
  const closed = fromOrigin(gh, CORE, issueUrl(E2E, root.number), { state: 'closed' });
  const plain = fromOrigin(gh, CORE, issueUrl(CORE, closed.number), { labels: ['delivered'] });
  const cover = fromOrigin(gh, 'taco3064/gh-nibfin', issueUrl(CORE, plain.number));
  const { requests, output, failed } = await covering(gh);
  equal(failed, true);
  const target = `taco3064/gh-nibfin#${cover.number}`;
  const chain = `${E2E}#${root.number} → ${CORE}#${closed.number} → ${CORE}#${plain.number} → ${target}`;
  deepEqual(requests.map((r) => [r.platform, r.commentOn]), [['linux', target], ['windows', target]]);
  const intro = coverIntro(issueUrl(E2E, root.number), chain.split(' → '), FAILED_A, target);
  for (const r of requests) {
    equal(r.body.startsWith(intro), true, r.body);
    equal(coveredTitle(`<!-- nibfin-plus:run 7 -->\n### ${r.platform}\n\n${r.body}`), FAILED_A);
  }
  deepEqual(lookupRows(output), [
    { subject: FAILED_A, decision: 'covered, to be commented', reason: `on ${target}, Origin chain ${chain}` },
  ]);
});

test('a cover in this repository wins over one in another', async () => {
  const gh = gate();
  const root = earlierRequest(gh);
  fromOrigin(gh, CORE, issueUrl(E2E, root.number));
  const own = fromOrigin(gh, E2E, issueUrl(E2E, root.number));
  const { requests } = await covering(gh);
  equal(requests[0]?.commentOn, `${E2E}#${own.number}`);
});

test('an open request with the title is left to be reused: no lookup and no comment target', async () => {
  const gh = gate();
  const root = earlierRequest(gh);
  fromOrigin(gh, CORE, issueUrl(E2E, root.number));
  gh.addIssue(E2E, { title: FAILED_A, labels: ['request'] });
  const { requests, output } = await covering(gh);
  equal(requests.some((r) => 'commentOn' in r), false);
  equal(gh.reads.some((r) => r.includes('/timeline')), false);
  deepEqual(lookupRows(output), []);
});

test('private repositories and other owners are not followed, and the leg report looks nothing up', async () => {
  const gh = gate([job('run (ubuntu-24.04)', null, 'host-linux', 'in_progress')]);
  const root = earlierRequest(gh);
  fromOrigin(gh, 'taco3064/secret', issueUrl(E2E, root.number));
  gh.privateRepos.add('taco3064/secret');
  fromOrigin(gh, 'someone/else', issueUrl(E2E, root.number));
  const final = await covering(gh);
  equal(final.requests.some((r) => 'commentOn' in r), false);

  fromOrigin(gh, CORE, issueUrl(E2E, root.number));
  gh.reads.length = 0;
  const leg = await covering(gh, { runner: 'host-linux' });
  equal(leg.requests.some((r) => 'commentOn' in r), false);
  deepEqual(lookupRows(leg.output), []);
});

test('the lookup follows at most the bounded links and timeline reads, and says so', async () => {
  const deep = gate();
  let parent = issueUrl(E2E, earlierRequest(deep).number);
  for (let i = 0; i <= MAX_ORIGIN_HOPS; i++) {
    const next = fromOrigin(deep, CORE, parent, { labels: i < MAX_ORIGIN_HOPS ? [] : ['scope'] });
    parent = issueUrl(CORE, next.number);
  }
  const tooFar = await covering(deep);
  equal(tooFar.requests.some((r) => 'commentOn' in r), false);
  deepEqual(lookupRows(tooFar.output).map((d) => d.decision), ['covering lookup bounded']);

  const wide = gate();
  for (let i = 0; i <= MAX_TIMELINE_READS; i++) earlierRequest(wide);
  const many = await covering(wide);
  equal(wide.reads.filter((r) => r.includes('/timeline')).length, MAX_TIMELINE_READS);
  match(lookupRows(many.output)[0]?.reason ?? '', /stopped after 40 timeline reads/);
});

test('an unreadable lookup files the entry without a comment target and keeps the error', async () => {
  for (const [path, named] of [
    [`GET /repos/${E2E}/issues`, /^earlier requests: .*403/],
    [`GET /repos/${E2E}/issues/1/timeline`, /^taco3064\/nibfin-e2e#1: .*403/],
  ] as const) {
    const gh = gate();
    earlierRequest(gh);
    gh.deny.set(path, 403);
    const { requests, output } = await covering(gh);
    equal(requests.length, 2);
    equal(requests.some((r) => 'commentOn' in r || r.body.includes('Covering lookup')), false);
    deepEqual(lookupRows(output).map((d) => d.decision), ['covering lookup unreadable']);
    match(lookupRows(output)[0]?.reason ?? '', named);
  }
});
