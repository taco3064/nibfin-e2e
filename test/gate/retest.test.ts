import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/gate/cli.ts';
import { makePlan } from '../../src/gate/plan.ts';
import type { Plan, PlanRequest } from '../../src/gate/plan.ts';
import { retestHistory } from '../../src/gate/retest.ts';
import type { Env } from '../../src/host/exec.ts';
import { map, scenarios } from '../fixtures.ts';
import { FakeGate } from './fake.ts';
import type { FakeArtifact, FakeIssue, FakeWorkflowRun } from './fake.ts';
import { zipOf } from './zipfile.ts';

const CORE = 'taco3064/nibfin-core';
const GH = 'taco3064/gh-nibfin';
const E2E = 'taco3064/nibfin-e2e';
const SINCE = '2026-11-28T00:00:00Z';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const STATUSES = `/repos/${CORE}/commits/${SHA}/statuses`;

function deliveredAt(gh: FakeGate, repo: string, closed: string, rules: string, over: Partial<FakeIssue> = {}) {
  return gh.addIssue(repo, {
    title: 'work',
    state: 'closed',
    labels: ['delivered'],
    closed_at: closed,
    updated_at: closed,
    comments: [
      {
        body: `<!-- nibfin:shape -->\n## Goal\nx\n\nProposal rules: ${rules}\n`,
        user: 'taco3064',
        updated_at: closed,
        html_url: `https://github.com/${repo}/issues/x#shape`,
      },
    ],
    ...over,
  });
}

async function plan(gh: FakeGate, request: PlanRequest): Promise<Plan> {
  const out = await makePlan(gh, map, scenarios, request, undefined, () => Date.parse('2026-11-28T12:00:00Z'));
  if ('usage' in out) throw new Error(out.usage.join('; '));
  return out.plan;
}

test('--delivered-since selects the union of every Issue delivered since then, across repositories', async () => {
  const gh = new FakeGate();
  deliveredAt(gh, CORE, '2026-11-28T01:00:00Z', 'R3.1, R5.14');
  deliveredAt(gh, CORE, '2026-11-27T23:59:59Z', 'R5.13'); // delivered before `since`
  gh.addIssue(CORE, {
    title: 'closed, not delivered',
    state: 'closed',
    labels: [],
    closed_at: '2026-11-28T02:00:00Z',
    updated_at: '2026-11-28T02:00:00Z',
  });
  gh.addIssue(CORE, {
    title: 'a pull request',
    state: 'closed',
    labels: ['delivered'],
    pull_request: true,
    closed_at: '2026-11-28T02:00:00Z',
    updated_at: '2026-11-28T02:00:00Z',
  });
  // Updated after `since`, but closed before it.
  deliveredAt(gh, GH, '2026-11-27T12:00:00Z', 'R3.2', { updated_at: '2026-11-28T05:00:00Z' });
  deliveredAt(gh, GH, '2026-11-28T00:00:00Z', 'R5.14, R3.2');
  const p = await plan(gh, { mode: 'delivered-since', since: SINCE });
  equal(p.mode, 'delivered-since');
  equal(p.since, SINCE);
  equal(p.source, null);
  deepEqual(
    p.sources.map((s) => [s.issue, s.state]),
    [
      [`${CORE}#1`, 'line'],
      [`${GH}#2`, 'line'],
    ],
  );
  deepEqual(p.selection, { all: false, rules: ['R3.1', 'R5.14', 'R3.2'] });
  deepEqual(p.gaps, [
    {
      id: 'R5.14',
      missing: ['macos'],
      selectedBy: [`https://github.com/${CORE}/issues/1`, `https://github.com/${GH}/issues/2`],
    },
  ]);
  equal(p.execute, true);
  match(p.summary, /every Issue delivered since \| closed with .delivered. at or after 2026-11-28T00:00:00Z: taco3064\/nibfin-core#1, taco3064\/gh-nibfin#2/);
  match(p.summary, /\| taco3064\/gh-nibfin#2 \| selected from the Shape line \|/);
  deepEqual(gh.writes, []);
});

test('--delivered-since with no delivered Issue says so and does not execute', async () => {
  const gh = new FakeGate();
  deliveredAt(gh, E2E, '2026-11-27T00:00:00Z', 'R3.1');
  const p = await plan(gh, { mode: 'delivered-since', since: SINCE });
  deepEqual(p.sources, []);
  deepEqual(p.selection, { all: false, rules: [] });
  equal(p.execute, false);
  deepEqual(p.gaps, []);
  match(p.summary, /no delivered Issue found \| no Issue was closed with .delivered. at or after 2026-11-28T00:00:00Z/);
});

test('--delivered keeps its plan and lists its one Issue in sources', async () => {
  const gh = new FakeGate();
  deliveredAt(gh, CORE, '2026-11-28T01:00:00Z', 'R5.14');
  const p = await plan(gh, { mode: 'delivered', ref: { repo: CORE, number: 1 } });
  equal(p.source?.issue, `${CORE}#1`);
  deepEqual(p.sources, [p.source]);
  equal(p.since, undefined);
  deepEqual(p.gaps, [{ id: 'R5.14', missing: ['macos'] }]);
});

const registry = { entries: map, scenarios, steps: [] };

let nextArtifact = 0;
const artifact = (name: string, file: string, data: string, over: Partial<FakeArtifact> = {}): FakeArtifact => ({
  id: ++nextArtifact,
  name,
  bytes: zipOf([{ name: file, data }]),
  ...over,
});
/** A retest's `plan` artifact; with no rules it selects nothing to run. */
const planArtifact = (rules: string[] = []) =>
  artifact('plan', 'plan.json', JSON.stringify({ mode: 'delivered-since', selection: { all: false, rules }, waiting: [], realAi: false }));
const resultArtifact = (platform: 'linux' | 'windows', id: string, status: 'passed' | 'failed') =>
  artifact(
    `result-${platform === 'windows' ? 'windows-2025' : 'ubuntu-24.04'}`,
    'result.json',
    JSON.stringify({
      meta: { platform, runner: platform[0] },
      provisioning: [],
      scenarios: [{ id, status, reason: status, rules: scenarios.find((x) => x.id === id)?.rules ?? [] }],
      teardown: [],
    }),
  );

const run = (id: number, over: Partial<FakeWorkflowRun> = {}): FakeWorkflowRun => ({
  id,
  event: 'repository_dispatch',
  status: 'completed',
  conclusion: 'success',
  display_title: `e2e · retest ${CORE}#${id}`,
  created_at: '2026-11-27T10:00:00Z',
  run_started_at: '2026-11-27T10:00:00Z',
  ...over,
});

/** When the newest retest run that tested its selection was queued, or null. */
const lastRetestStart = async (...args: Parameters<typeof retestHistory>) => (await retestHistory(...args)).last;

test('lastRetestStart skips cancelled, Proposal-update, unfinished and own runs, and takes the earlier time', async () => {
  const gh = new FakeGate();
  const filler = Array.from({ length: 100 }, (_, i) => run(1000 + i, { conclusion: 'cancelled' }));
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    run(1, { status: 'in_progress', conclusion: null }),
    run(2, { conclusion: 'success', display_title: 'e2e · Spec updated' }),
    run(3, { conclusion: 'failure' }),
    run(4, { event: 'workflow_dispatch', display_title: 'e2e · retest manual' }),
    ...filler,
    run(5, { conclusion: 'failure', created_at: '2026-11-26T08:00:00Z', run_started_at: '2026-11-26T09:30:00Z' }),
  ]);
  gh.artifacts.set('3', [planArtifact()]);
  gh.artifacts.set('5', [planArtifact()]);
  equal(await lastRetestStart(gh, '3', registry), '2026-11-26T08:00:00.000Z');
  equal(await lastRetestStart(gh, undefined, registry), '2026-11-27T10:00:00.000Z');
  equal(
    gh.reads.filter((r) => r.includes('/actions/workflows/e2e.yml/runs?event=repository_dispatch&per_page=100'))
      .length,
    3,
  );
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [run(6, { conclusion: 'cancelled' }), run(7, { display_title: 'e2e · Spec updated' })]);
  equal(await lastRetestStart(gh, undefined, registry), null);
});

test('a completed retest run is the baseline only when it tested its selection; the others are passed over with the reason', async () => {
  const gh = new FakeGate();
  const at = (h: number) => ({ created_at: `2026-11-28T0${h}:00:00Z`, run_started_at: `2026-11-28T0${h}:00:00Z` });
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    run(9, { conclusion: 'failure', ...at(9) }), // its select job failed: no artifacts
    run(8, { conclusion: 'cancelled', ...at(8) }),
    run(7, { conclusion: 'failure', ...at(7) }), // a plan, but its windows leg left no result
    run(6, { conclusion: 'failure', ...at(6) }), // an expired result
    run(5, { conclusion: 'failure', ...at(5) }), // results without a plan
    run(4, { conclusion: 'failure', ...at(4) }), // tested both legs and found a failure
    run(3, { conclusion: 'success', ...at(3) }),
  ]);
  gh.artifacts.set('7', [planArtifact(['R3.2']), resultArtifact('linux', 'a', 'passed')]);
  gh.artifacts.set('6', [planArtifact(['R3.1']), { ...resultArtifact('linux', 'a', 'passed'), expired: true }]);
  gh.artifacts.set('5', [resultArtifact('linux', 'a', 'passed')]);
  gh.artifacts.set('4', [planArtifact(['R3.2']), resultArtifact('linux', 'a', 'failed'), resultArtifact('windows', 'b', 'passed')]);
  const history = await retestHistory(gh, undefined, registry);
  equal(history.last, '2026-11-28T04:00:00.000Z');
  deepEqual(
    history.interrupted.map((r) => [r.id, r.passedOver]),
    [
      [9, 'it left no plan artifact'],
      [8, undefined],
      [7, 'its windows leg left no result'],
      [6, 'cannot tell whether it tested its selection: artifact result-ubuntu-24.04 has expired'],
      [5, 'it left no plan artifact'],
    ],
  );
  // Reads stop at the baseline: run 3 is never judged, and a completed run's jobs are never listed.
  equal(gh.reads.some((r) => r.includes('/runs/3/')), false);
  equal(gh.reads.some((r) => r.includes('/jobs')), false);
  equal(gh.reads.some((r) => r.includes('/runs/8/')), false);

  // A plan that selects nothing to run needs no result; a plan that selects only linux needs no windows result.
  gh.artifacts.set('9', [planArtifact()]);
  equal(await lastRetestStart(gh, undefined, registry), '2026-11-28T09:00:00.000Z');
  gh.artifacts.set('9', [planArtifact(['R3.1']), resultArtifact('linux', 'a', 'failed')]);
  equal(await lastRetestStart(gh, undefined, registry), '2026-11-28T09:00:00.000Z');
  // An artifact list it cannot read is not a baseline either.
  gh.deny.set('GET /repos/taco3064/nibfin-e2e/actions/runs/9/artifacts', 502);
  const denied = await retestHistory(gh, undefined, registry);
  equal(denied.last, '2026-11-28T04:00:00.000Z');
  match(denied.interrupted[0]?.passedOver ?? '', /^cannot tell whether it tested its selection: cannot list its artifacts: .*502/);
});

const env: Env = {
  NIBFIN_GITHUB_TOKEN: 'owner-secret',
  GITHUB_RUN_ID: '42',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: E2E,
};

async function gate(argv: string[], gh = new FakeGate(), now?: string) {
  let stdout = '';
  let stderr = '';
  const clients: boolean[] = [];
  const code = await main(argv, {
    env,
    github: (token, reads) => (token(), clients.push(reads !== undefined), gh),
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios,
    steps: [],
    readFile: () => {
      throw new Error('not read');
    },
    writeFile: () => {
      throw new Error('not written');
    },
    readResults: () => [],
    sources: () => [],
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    ...(now ? { now: () => Date.parse(now) } : {}),
  });
  equal(stdout.includes('owner-secret') || stderr.includes('owner-secret'), false);
  return { code, json: JSON.parse(stdout), stderr, gh, clients };
}

test('select --delivered --since-last-retest plans from the last retest, or falls back to the one Issue', async () => {
  const gh = new FakeGate();
  deliveredAt(gh, CORE, '2026-11-28T01:00:00Z', 'R3.1');
  deliveredAt(gh, GH, '2026-11-28T03:00:00Z', 'R3.2');
  const fallback = await gate(['select', '--delivered', `${CORE}#1`, '--since-last-retest'], gh);
  equal(fallback.code, 0);
  equal(fallback.json.mode, 'delivered');
  deepEqual(fallback.json.selection, { all: false, rules: ['R3.1'] });
  match(fallback.json.summary, /\| since \| only taco3064\/nibfin-core#1 \| --since-last-retest: no completed, non-cancelled retest run that tested its selection was found \|/);
  deepEqual(fallback.clients, [true]);

  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    run(42, { created_at: '2026-11-28T02:00:00Z', run_started_at: '2026-11-28T02:00:00Z' }),
    run(41, { created_at: '2026-11-28T00:30:00Z', run_started_at: '2026-11-28T00:30:00Z' }),
  ]);
  gh.artifacts.set('41', [planArtifact()]);
  const merged = await gate(['select', '--delivered', `${CORE}#1`, '--since-last-retest'], gh);
  equal(merged.code, 0);
  equal(merged.json.mode, 'delivered-since');
  equal(merged.json.since, '2026-11-28T00:30:00.000Z');
  match(
    merged.json.summary,
    /\| since \| 2026-11-28T00:30:00\.000Z \| --since-last-retest for taco3064\/nibfin-core#1: the newest completed, non-cancelled retest run that tested its selection was queued then \|/,
  );
  deepEqual(merged.json.selection, { all: false, rules: ['R3.1', 'R3.2'] });
  deepEqual(
    merged.json.sources.map((s: { issue: string }) => s.issue),
    [`${CORE}#1`, `${GH}#1`],
  );

  const direct = await gate(['select', '--delivered-since', '2026-11-28T02:00:00.5Z'], gh);
  equal(direct.code, 0);
  deepEqual(direct.json.selection, { all: false, rules: ['R3.2'] });
});

const verifiedArgs = ['select', '--verified', `${CORE}@${SHA}`, '--since-last-retest'];
const status = (state: string, created_at: string, context = 'Nibfin · verify') => ({ context, state, created_at });
const issues = (plan: { sources: { issue: string }[] }) => plan.sources.map((s) => s.issue);

/** Core Issues around the 24 hours before 2026-11-28T10:00:00Z, and one of another repository inside them. */
function aroundVerification(): FakeGate {
  const gh = new FakeGate();
  deliveredAt(gh, CORE, '2026-11-27T09:59:59Z', 'R5.13'); // CORE#1, before the window
  deliveredAt(gh, CORE, '2026-11-27T10:00:00Z', 'R3.1'); // CORE#2, its first instant
  deliveredAt(gh, CORE, '2026-11-28T10:00:00Z', 'R3.2'); // CORE#3, its last instant
  deliveredAt(gh, CORE, '2026-11-28T10:00:01Z', 'R5.14'); // CORE#4, delivered after the verification
  deliveredAt(gh, GH, '2026-11-28T09:00:00Z', 'R5.14');
  return gh;
}

test('select --verified without a baseline takes the repository Issues delivered in the 24 hours before the verification', async () => {
  const gh = aroundVerification();
  gh.commitStatuses.set(STATUSES, [
    status('success', '2026-11-28T11:00:00Z', 'ci'),
    status('pending', '2026-11-28T10:30:00Z'),
    status('success', '2026-11-28T10:00:00Z'), // the newest successful verification
    status('success', '2026-11-28T08:00:00Z'),
  ]);
  const r = await gate(verifiedArgs, gh, '2026-11-28T12:00:00Z');
  equal(r.code, 0);
  equal(r.json.mode, 'delivered-since');
  equal(r.json.since, '2026-11-27T10:00:00.000Z');
  deepEqual(issues(r.json), [`${CORE}#2`, `${CORE}#3`]);
  deepEqual(r.json.selection, { all: false, rules: ['R3.1', 'R3.2'] });
  match(
    r.json.summary,
    /\| since \| taco3064\/nibfin-core Issues delivered in the 24 hours before 2026-11-28T10:00:00\.000Z \| --since-last-retest for taco3064\/nibfin-core@0123456789abcdef0123456789abcdef01234567: no completed/,
  );
  match(r.json.summary, /at or after 2026-11-27T10:00:00\.000Z and at or before 2026-11-28T10:00:00\.000Z in taco3064\/nibfin-core: /);
  equal(r.json.summary.includes('verification time'), false);
  equal(gh.reads.some((p) => p.startsWith(`/repos/${GH}/issues?state=closed`)), false);
  deepEqual(r.clients, [true]);
  deepEqual(gh.writes, []);
});

test('select --verified ends the fallback window now when the verification time cannot be had', async () => {
  const cases: [(gh: FakeGate) => void, RegExp][] = [
    [(gh) => gh.commitStatuses.set(STATUSES, [status('failure', '2026-11-28T09:00:00Z')]), /it has no successful .Nibfin · verify. status/],
    [(gh) => gh.commitStatuses.set(STATUSES, [status('success', 'not a time')]), /it has no successful/],
    [(gh) => gh.deny.set(`GET ${STATUSES}`, 403), /its commit statuses could not be read: .*403/],
  ];
  for (const [arrange, cause] of cases) {
    const gh = aroundVerification();
    arrange(gh);
    const r = await gate(verifiedArgs, gh, '2026-11-28T10:00:00Z');
    equal(r.code, 0);
    equal(r.json.since, '2026-11-27T10:00:00.000Z');
    deepEqual(issues(r.json), [`${CORE}#2`, `${CORE}#3`]);
    const row = r.json.decisions.find((d: { subject: string }) => d.subject === 'verification time');
    equal(row.decision, 'the current time is used');
    match(row.reason, cause);
  }

  const empty = await gate(verifiedArgs, new FakeGate(), '2026-11-28T10:00:00Z');
  equal(empty.code, 0);
  equal(empty.json.execute, false);
  match(empty.json.summary, /no delivered Issue found/);
});

test('select --verified with a baseline plans what --delivered plans, naming the commit', async () => {
  const gh = new FakeGate();
  deliveredAt(gh, CORE, '2026-11-28T01:00:00Z', 'R3.1');
  deliveredAt(gh, GH, '2026-11-28T03:00:00Z', 'R3.2');
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    run(41, { created_at: '2026-11-28T00:30:00Z', run_started_at: '2026-11-28T00:30:00Z' }),
  ]);
  gh.artifacts.set('41', [planArtifact()]);
  const byIssue = await gate(['select', '--delivered', `${CORE}#1`, '--since-last-retest'], gh, '2026-11-28T12:00:00Z');
  const byCommit = await gate(verifiedArgs, gh, '2026-11-28T12:00:00Z');
  equal(byCommit.code, 0);
  equal(byCommit.json.since, '2026-11-28T00:30:00.000Z');
  deepEqual(issues(byCommit.json), [`${CORE}#1`, `${GH}#1`]);
  deepEqual(byCommit.json.selection, byIssue.json.selection);
  match(byCommit.json.summary, /--since-last-retest for taco3064\/nibfin-core@0123456789abcdef0123456789abcdef01234567: the newest completed/);
  equal(gh.reads.some((p) => p.includes('/statuses')), false);
});

test('bad --delivered-since values and flag combinations are usage errors before any GitHub call', async () => {
  const cases: [string[], RegExp][] = [
    [['select', '--delivered-since', '2026-11-28'], /expected an ISO 8601 UTC time/],
    [['select', '--delivered-since', '2026-11-28T00:00:00+08:00'], /expected an ISO 8601 UTC time/],
    [['select', '--delivered-since', '2026-13-40T00:00:00Z'], /expected an ISO 8601 UTC time/],
    [['select', '--delivered-since', '2026-11-28T00:00:00Z', '--all'], /exactly one of/],
    [['select', '--delivered-since', '2026-11-28T00:00:00Z', '--delivered', `${CORE}#1`], /exactly one of/],
    [['select', '--since-last-retest', '--all'], /--since-last-retest needs --delivered <owner\/repo>#<n> or --verified/],
    [['select', '--since-last-retest', '--delivered-since', '2026-11-28T00:00:00Z'], /--since-last-retest needs --delivered <owner\/repo>#<n> or --verified/],
    [['select', '--verified', `${CORE}@abc1234`, '--since-last-retest'], /expected <owner\/repo>@<40-hex sha>/],
    [['select', '--verified', `${CORE}#1`, '--since-last-retest'], /expected <owner\/repo>@<40-hex sha>/],
    [['select', '--verified', `taco3064/other@${SHA}`, '--since-last-retest'], /--verified .*the repository must be one of/],
    [['select', '--verified', `${CORE}@${SHA}`], /--verified needs --since-last-retest/],
    [['select', '--verified', `${CORE}@${SHA}`, '--delivered', `${CORE}#1`, '--since-last-retest'], /exactly one of --delivered, --verified,/],
  ];
  for (const [argv, expected] of cases) {
    const r = await gate(argv);
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), expected, argv.join(' '));
    deepEqual([r.gh.reads, r.clients], [[], []], argv.join(' '));
  }
});

test('after a cancelled retest, --since-last-retest plans from the round before it: the interrupted round plus the new delivery', async () => {
  const gh = new FakeGate();
  // A completed retest A started at 01:00; retest B started at 02:00 and was cancelled at 02:40 by a new delivery.
  deliveredAt(gh, CORE, '2026-11-28T00:30:00Z', 'R5.13'); // CORE#1, before A: A already covered it
  deliveredAt(gh, CORE, '2026-11-28T01:30:00Z', 'R3.1'); // CORE#2, B's own scope
  deliveredAt(gh, GH, '2026-11-28T02:20:00Z', 'R5.14'); // GH#1, delivered while B ran
  deliveredAt(gh, CORE, '2026-11-28T02:40:00Z', 'R3.2'); // CORE#3, the new delivery
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    run(50, { conclusion: 'cancelled', created_at: '2026-11-28T02:00:00Z', run_started_at: '2026-11-28T02:00:00Z' }),
    run(49, { conclusion: 'failure', created_at: '2026-11-28T01:00:00Z', run_started_at: '2026-11-28T01:00:00Z' }),
  ]);
  gh.artifacts.set('49', [planArtifact()]);
  const r = await gate(['select', '--delivered', `${CORE}#3`, '--since-last-retest'], gh);
  equal(r.code, 0);
  equal(r.json.mode, 'delivered-since');
  equal(r.json.since, '2026-11-28T01:00:00.000Z');
  deepEqual(
    r.json.sources.map((s: { issue: string }) => s.issue).sort(),
    [`${GH}#1`, `${CORE}#2`, `${CORE}#3`],
  );
  deepEqual([...r.json.selection.rules].sort(), ['R3.1', 'R3.2', 'R5.14']);
  equal(r.json.selection.rules.includes('R5.13'), false);
});
