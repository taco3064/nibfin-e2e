import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { assigneeFor, readAttributions } from '../../src/gate/attribution.ts';
import { main } from '../../src/gate/cli.ts';
import { makePlan } from '../../src/gate/plan.ts';
import { readPlanView, report } from '../../src/gate/report.ts';
import type { ReportInput } from '../../src/gate/report.ts';
import type { RequestsFile } from '../../src/gate/requests.ts';
import type { Env } from '../../src/host/exec.ts';
import type { MapEntry, Scenario } from '../../src/types.ts';
import { passed, scenario } from '../fixtures.ts';
import { FakeGate } from './fake.ts';
import type { FakeArtifact } from './fake.ts';
import { zipOf } from './zipfile.ts';

const CORE = 'taco3064/nibfin-core';
const E2E = 'taco3064/nibfin-e2e';
const issueUrl = (n: number) => `https://github.com/${CORE}/issues/${n}`;
const runUrl = (id: number) => `https://github.com/${E2E}/actions/runs/${id}`;

const map: MapEntry[] = [
  { id: 'R1.1', platforms: ['linux'], scenarios: ['sa'] },
  { id: 'R1.2', platforms: ['linux'], scenarios: ['sb'] },
  { id: 'R1.3', platforms: ['linux'], scenarios: ['sc'] },
];
const scenarios: Scenario[] = [
  scenario('sa', ['R1.1'], ['linux'], passed),
  scenario('sb', ['R1.2'], ['linux'], passed),
  scenario('sc', ['R1.3'], ['linux'], passed),
];
const registry = { entries: map, scenarios, steps: [] };

function delivered(gh: FakeGate, closed: string, rules: string, assignees: string[]) {
  const number = gh.repo(CORE).length + 1;
  return gh.addIssue(CORE, {
    title: `work ${number}`,
    state: 'closed',
    labels: ['delivered'],
    assignees,
    closed_at: closed,
    updated_at: closed,
    comments: [
      {
        body: `<!-- nibfin:shape -->\n## Goal\nx\n\nProposal rules: ${rules}\n`,
        user: 'taco3064',
        updated_at: closed,
        html_url: `${issueUrl(number)}#shape`,
      },
    ],
  });
}

let nextArtifact = 0;
const artifact = (name: string, file: string, data: string): FakeArtifact => ({
  id: ++nextArtifact,
  name,
  bytes: zipOf([{ name: file, data }]),
});
const planArtifact = (plan: unknown) => artifact('plan', 'plan.json', JSON.stringify(plan));

/** A linux result: each scenario `failed`; a pair names the scenario whose failure caused it. */
const failedResult = (...failed: (string | [string, string])[]) =>
  JSON.stringify({
    meta: { platform: 'linux', runner: 'u1' },
    provisioning: [],
    scenarios: failed.map((f) => {
      const [id, causedBy] = typeof f === 'string' ? [f] : f;
      return { id, status: 'failed', reason: 'broke', rules: [], ...(causedBy ? { causedBy } : {}) };
    }),
    teardown: [],
  });

/** A plan as the report reads it, with the attribution lists given. */
const planDoc = (over: Record<string, unknown>) => ({
  selection: { all: false, rules: [] },
  gaps: [],
  unselectedGaps: [],
  coverage: { passed: true, covered: 3, total: 3 },
  source: null,
  ...over,
});

const source = (n: number, closedAt: string, ids: string[], assignee?: string) => ({
  issue: `${CORE}#${n}`,
  url: issueUrl(n),
  closedAt,
  ...(assignee ? { assignee } : {}),
  scenarios: ids,
});

async function decide(input: { gh?: FakeGate; leg?: ReportInput['leg']; plan: unknown; result: string }) {
  const gh = input.gh ?? new FakeGate();
  gh.runs.set('7', { created_at: '2026-11-28T09:00:00Z', run_attempt: 1 });
  gh.jobs.set('7', []);
  let doc: RequestsFile | undefined;
  const out = await report({
    gh,
    env: { runId: '7', serverUrl: 'https://github.com', repository: E2E },
    plan: input.leg ? { error: 'not read in leg mode' } : { text: JSON.stringify(input.plan) },
    results: [{ path: 'r.json', text: input.result }],
    registry,
    ...(input.leg ? { leg: input.leg } : {}),
    requestsOut: (d) => (doc = d),
  });
  deepEqual(gh.writes, []);
  return { ...out, requests: doc?.requests ?? [] };
}

const rows = (decisions: { subject: string; decision: string; reason: string }[], subject: string) =>
  decisions.filter((d) => d.subject === subject);

test('makePlan records each delivered source with its close time, first Assignee and selected scenarios', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1, R1.2', ['alice', 'bob']);
  delivered(gh, '2026-11-28T01:40:00Z', 'R1.2', []);
  const out = await makePlan(gh, map, scenarios, { mode: 'delivered-since', since: '2026-11-28T01:00:00Z' });
  if ('usage' in out) throw new Error('usage');
  deepEqual(
    out.plan.sources.map((s) => [s.assignee, s.closedAt, s.scenarios]),
    [
      ['alice', '2026-11-28T01:30:00Z', ['sa', 'sb']],
      [undefined, '2026-11-28T01:40:00Z', ['sb']],
    ],
  );
  equal(out.plan.carried, undefined);
});

test('one source: the request names its Assignee and the Issue it came from, in the body and every leg text', async () => {
  const plan = planDoc({ sources: [source(1, '2026-11-28T01:00:00Z', ['sa'], 'alice')] });
  const { requests, output } = await decide({ plan, result: failedResult('sa') });
  equal(requests[0]?.assignee, 'alice');
  const line = `Assignee: the first Assignee of ${issueUrl(1)}, the last delivered Issue whose rules selected this scenario (Proposal R8.20).`;
  for (const { body } of requests) equal(body.includes(line), true);
  deepEqual(rows(output.decisions, 'Scenario failed: sa').map((d) => d.decision), ['failure: request', 'assignee']);
  equal(rows(output.decisions, 'Scenario failed: sa')[1]?.reason, `alice, from ${issueUrl(1)}`);
});

test('two sources selecting one scenario: the later delivery wins, and its missing Assignee leaves it unset', async () => {
  const sources = [
    source(1, '2026-11-28T02:00:00Z', ['sa'], 'late'),
    source(2, '2026-11-28T01:00:00Z', ['sa'], 'early'),
  ];
  const won = await decide({ plan: planDoc({ sources }), result: failedResult('sa') });
  equal(won.requests[0]?.assignee, 'late');

  const none = await decide({
    plan: planDoc({ sources: [...sources, source(3, '2026-11-28T03:00:00Z', ['sa'])] }),
    result: failedResult('sa'),
  });
  equal(none.requests[0]?.assignee, 'taco3064');
  equal(none.requests[0]?.body.includes('Assignee:'), false);
});

test('a scenario no source selected has no Assignee; a listed precondition scenario supplies its own', async () => {
  const plan = planDoc({ sources: [source(1, '2026-11-28T01:00:00Z', ['sb'], 'alice')] });
  const alone = await decide({ plan, result: failedResult('sa') });
  equal(alone.requests[0]?.assignee, 'taco3064');
  equal(rows(alone.output.decisions, 'Scenario failed: sa')[1]?.decision, 'no assignee: no delivered Issue selected it');

  const listed = await decide({ plan, result: failedResult('sa', ['sb', 'sa']) });
  deepEqual(listed.requests.map((r) => [r.title, r.assignee]), [['Scenario failed: sa', 'alice']]);
});

test('--all and --rule plans select by no Issue, so no request is assigned', async () => {
  for (const request of [{ mode: 'all' as const }, { mode: 'select' as const, rules: ['R1.1'], sections: [] }]) {
    const out = await makePlan(new FakeGate(), map, scenarios, request);
    if ('usage' in out) throw new Error('usage');
    const { requests } = await decide({ plan: out.plan, result: failedResult('sa') });
    equal(requests[0]?.assignee, 'taco3064');
  }
});

test('an older plan is accepted; a malformed attribution list makes the plan unusable', () => {
  const older = readPlanView(JSON.stringify(planDoc({})));
  deepEqual('error' in older ? older : older.attributions, []);
  deepEqual(readPlanView(JSON.stringify(planDoc({ sources: 'x' }))), { error: 'sources is invalid: not a list' });
  deepEqual(readPlanView(JSON.stringify(planDoc({ carried: [{}] }))), {
    error: 'carried is invalid: [0] must be an object with a url',
  });
  deepEqual(readAttributions([{ url: 'u', closedAt: 'never', assignee: '' }]), [{ url: 'u', scenarios: [] }]);
  equal(assigneeFor(['sa'], [{ url: 'u', assignee: 'x', scenarios: ['sa'] }]), undefined);
});

test("a leg's report takes the Assignee from this run's plan artifact, and goes without when it cannot", async () => {
  const doc = planDoc({ sources: [source(1, '2026-11-28T01:00:00Z', ['sa'], 'alice')] });
  const run = async (artifacts: FakeArtifact[]) => {
    const gh = new FakeGate();
    gh.artifacts.set('7', artifacts);
    return decide({ gh, plan: doc, result: failedResult('sa'), leg: { runner: 'u1' } });
  };
  const ok = await run([planArtifact(doc)]);
  // A leg files nothing, so its Assignee shows only in its decisions (Proposal R8.40).
  deepEqual(ok.requests, []);
  match(rows(ok.output.decisions, 'Scenario failed: sa').find((d) => d.decision === 'assignee')?.reason ?? '', /^alice,/);

  const cases: [FakeArtifact[], RegExp][] = [
    [[], /no plan artifact/],
    [[planArtifact(doc), planArtifact(doc)], /more than one plan artifact/],
    [[{ ...planArtifact(doc), status: 500 }], /cannot read artifact plan/],
    [[planArtifact({})], /unusable plan/],
  ];
  for (const [artifacts, cause] of cases) {
    const { requests, output } = await run(artifacts);
    deepEqual(requests, []);
    equal(rows(output.decisions, 'Scenario failed: sa').some((d) => d.decision.startsWith('no assignee')), true);
    match(rows(output.decisions, 'plan').find((d) => d.decision === 'no attribution')?.reason ?? '', cause);
  }
});

// Interrupted retests: what they leave unfinished keeps the Issue that selected it (Proposal R8.28).

const env: Env = {
  NIBFIN_GITHUB_TOKEN: 'owner-secret',
  GITHUB_RUN_ID: '42',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: E2E,
};

const run = (id: number, queued: string, conclusion = 'cancelled') => ({
  id,
  event: 'repository_dispatch',
  status: 'completed',
  conclusion,
  display_title: `e2e · retest ${CORE}#${id}`,
  created_at: queued,
  run_started_at: queued,
});

/** Own run 42, then the interrupted runs (newest first), then completed run 30 queued at 01:00. */
function history(gh: FakeGate, interrupted: ReturnType<typeof run>[]) {
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    { ...run(42, '2026-11-28T06:00:00Z'), status: 'in_progress' },
    ...interrupted,
    run(30, '2026-11-28T01:00:00Z', 'failure'),
  ]);
  gh.artifacts.set('30', [planArtifact({ selection: { all: false, rules: [] }, waiting: [] })]);
}

const interruptedPlan = (rules: string[], over: Record<string, unknown>) =>
  planArtifact({ selection: { all: false, rules }, waiting: [], ...over });

const linuxResult = (done: string[], notRun: string[]) =>
  artifact(
    'result-ubuntu-24.04',
    'result.json',
    JSON.stringify({
      meta: { platform: 'linux', runner: 'u1' },
      provisioning: [],
      scenarios: done.map((id) => ({ id, status: 'passed', reason: 'ok', rules: [] })),
      teardown: [],
      interrupted: { reason: 'SIGTERM', notRun: { provisioning: [], scenarios: notRun, teardown: [] } },
    }),
  );

async function resumedPlan(gh: FakeGate, number: number) {
  let stdout = '';
  const code = await main(['select', '--delivered', `${CORE}#${number}`, '--since-last-retest'], {
    env,
    github: () => gh,
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios,
    steps: [],
    readFile: () => '',
    writeFile: () => {},
    readResults: () => [],
    sources: () => [],
    stdout: (t) => (stdout += t),
    stderr: () => {},
    now: () => Date.parse('2026-11-28T12:00:00Z'),
  });
  equal(code, 0, stdout);
  return JSON.parse(stdout) as {
    selection: unknown;
    carried?: unknown[];
    decisions: { subject: string; decision: string; reason: string }[];
  };
}

const assigneeOf = async (plan: unknown, id: string) =>
  (await decide({ plan, result: failedResult(id) })).requests[0]?.assignee;

test('an owed scenario keeps the Issue that selected it, across chained interruptions', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T00:30:00Z', 'R1.1', ['alice']); // delivered before the window
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3', ['carol']);
  history(gh, [run(31, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('31', [
    interruptedPlan(['R1.1'], { sources: [source(1, '2026-11-28T00:30:00Z', ['sa'], 'alice')] }),
    linuxResult([], ['sa']),
  ]);
  const first = await resumedPlan(gh, later.number);
  deepEqual(first.carried, [source(1, '2026-11-28T00:30:00Z', ['sa'], 'alice')]);
  equal(await assigneeOf(first, 'sa'), 'alice');
  equal(await assigneeOf(first, 'sc'), 'carol');

  // The resumed round is interrupted too: the next one reads the attribution from its plan.
  const newest = delivered(gh, '2026-11-28T04:30:00Z', 'R1.2', ['dan']);
  history(gh, [run(32, '2026-11-28T04:00:00Z'), run(31, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('32', [planArtifact(first), linuxResult(['sc'], ['sa'])]);
  const second = await resumedPlan(gh, newest.number);
  deepEqual(second.carried, [source(1, '2026-11-28T00:30:00Z', ['sa'], 'alice')]);
  equal(await assigneeOf(second, 'sa'), 'alice');
  equal(await assigneeOf(second, 'sb'), 'dan');
});

test('an owed scenario a newer delivery also selects goes to the later one; a finished one carries nothing', async () => {
  const gh = new FakeGate();
  const later = delivered(gh, '2026-11-28T04:30:00Z', 'R1.1', ['carol']);
  history(gh, [run(32, '2026-11-28T04:00:00Z'), run(31, '2026-11-28T02:00:00Z')]);
  const old = source(9, '2026-11-28T00:30:00Z', ['sa', 'sb'], 'alice');
  gh.artifacts.set('31', [interruptedPlan(['R1.1', 'R1.2'], { sources: [old] }), linuxResult([], ['sa', 'sb'])]);
  gh.artifacts.set('32', [
    interruptedPlan(['R1.1', 'R1.2'], { carried: [old] }),
    linuxResult(['sb'], ['sa']),
  ]);
  const plan = await resumedPlan(gh, later.number);
  deepEqual(plan.carried, [{ ...old, scenarios: ['sa'] }]);
  equal(await assigneeOf(plan, 'sa'), 'carol');
});

test('attribution an interrupted plan lacks or garbles changes nothing but the Assignee', async () => {
  const resume = async (over: Record<string, unknown>) => {
    const gh = new FakeGate();
    const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3', ['carol']);
    history(gh, [run(31, '2026-11-28T02:00:00Z')]);
    gh.artifacts.set('31', [interruptedPlan(['R1.1'], over), linuxResult([], ['sa'])]);
    return resumedPlan(gh, later.number);
  };
  const subject = `interrupted retest ${runUrl(31)}`;
  // Written before attribution existed: sources without scenarios and no carried list.
  const older = await resume({ sources: [{ issue: `${CORE}#9`, url: issueUrl(9), state: 'line' }] });
  deepEqual(older.carried, []);
  deepEqual(rows(older.decisions, subject).map((d) => d.decision), ['used']);
  equal(await assigneeOf(older, 'sa'), 'taco3064');

  const bad = await resume({ sources: 'x' });
  deepEqual(bad.selection, older.selection);
  deepEqual(rows(bad.decisions, subject).map((d) => d.decision), ['no attribution', 'used']);
  equal(rows(bad.decisions, subject)[0]?.reason, "its plan's sources is invalid: not a list");
  equal(await assigneeOf(bad, 'sa'), 'taco3064');
});
