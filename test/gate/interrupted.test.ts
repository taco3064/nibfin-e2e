import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/gate/cli.ts';
import type { Env } from '../../src/host/exec.ts';
import type { MapEntry, Platform, Scenario, Status } from '../../src/types.ts';
import { passed, scenario } from '../fixtures.ts';
import { FakeGate } from './fake.ts';
import type { FakeArtifact, FakeJob, FakeWorkflowRun } from './fake.ts';
import { zipOf } from './zipfile.ts';

const CORE = 'taco3064/nibfin-core';
const E2E = 'taco3064/nibfin-e2e';
const url = (id: number) => `https://github.com/${E2E}/actions/runs/${id}`;

// R1.5 has no windows scenario: a gap, but only when R1.5 is selected.
const map: MapEntry[] = [
  { id: 'R1.1', platforms: ['linux'], scenarios: ['sa'] },
  { id: 'R1.2', platforms: ['linux'], scenarios: ['sb'] },
  { id: 'R1.3', platforms: ['linux'], scenarios: ['sc'] },
  { id: 'R1.4', platforms: ['linux', 'windows'], scenarios: ['sx', 'sw', 'snew'] },
  { id: 'R1.5', platforms: ['linux', 'windows'], scenarios: ['sx', 'sy'] },
  { id: 'R1.6', platforms: ['windows'], scenarios: ['sd'] },
];
const scenarios: Scenario[] = [
  scenario('sa', ['R1.1'], ['linux'], passed),
  scenario('sb', ['R1.2'], ['linux'], passed),
  scenario('sc', ['R1.3'], ['linux'], passed),
  scenario('sx', ['R1.4', 'R1.5'], ['linux'], passed),
  scenario('sw', ['R1.4'], ['windows'], passed),
  scenario('sy', ['R1.5'], ['linux'], passed),
  scenario('snew', ['R1.4'], ['linux'], passed),
  scenario('sd', ['R1.6'], ['windows'], passed),
];
const rulesOf = (id: string) => scenarios.find((s) => s.id === id)?.rules ?? [];

let nextIssue = 0;
function delivered(gh: FakeGate, closed: string, rules: string) {
  nextIssue++;
  return gh.addIssue(CORE, {
    title: `work ${nextIssue}`,
    state: 'closed',
    labels: ['delivered'],
    closed_at: closed,
    updated_at: closed,
    comments: [
      {
        body: `<!-- nibfin:shape -->\n## Goal\nx\n\nProposal rules: ${rules}\n`,
        user: 'taco3064',
        updated_at: closed,
        html_url: `https://github.com/${CORE}/issues/x#shape`,
      },
    ],
  });
}

const run = (id: number, queued: string, over: Partial<FakeWorkflowRun> = {}): FakeWorkflowRun => ({
  id,
  event: 'repository_dispatch',
  status: 'completed',
  conclusion: 'cancelled',
  display_title: `e2e · retest ${CORE}#${id}`,
  created_at: queued,
  run_started_at: queued,
  ...over,
});

let nextArtifact = 0;
const artifact = (name: string, file: string, data: string, over: Partial<FakeArtifact> = {}): FakeArtifact => ({
  id: ++nextArtifact,
  name,
  bytes: zipOf([{ name: file, data }]),
  ...over,
});

function planArtifact(rules: string[], restriction?: { windows: string[]; linux: string[] }): FakeArtifact {
  const plan = {
    mode: 'delivered-since',
    selection: { all: false, rules, ...(restriction ? { scenarios: restriction } : {}) },
    waiting: [],
    realAi: false,
  };
  return artifact('plan', 'plan.json', JSON.stringify(plan));
}

function resultArtifact(
  platform: Platform,
  runner: string,
  done: [string, Status][],
  notRun?: string[],
): FakeArtifact {
  const result = {
    meta: { platform, runner },
    provisioning: [],
    scenarios: done.map(([id, status]) => ({ id, status, reason: status, rules: rulesOf(id) })),
    teardown: [],
    ...(notRun ? { interrupted: { reason: 'interrupted by SIGTERM', notRun: { provisioning: [], scenarios: notRun, teardown: [] } } } : {}),
  };
  const os = platform === 'windows' ? 'windows-2025' : 'ubuntu-24.04';
  return artifact(`result-${os}`, 'result.json', JSON.stringify(result));
}

const job = (os: string, status: string, runner: string | null): FakeJob => ({
  name: `run (${os})`,
  status,
  conclusion: status === 'completed' ? 'cancelled' : null,
  runner_name: runner,
  html_url: 'https://github.com/x/job',
});

const env: Env = {
  NIBFIN_GITHUB_TOKEN: 'owner-secret',
  GITHUB_RUN_ID: '42',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: E2E,
};

interface PlanJson {
  mode: string;
  since?: string;
  sources: { issue: string }[];
  selection: { all: false; rules: string[]; scenarios?: { windows: string[]; linux: string[] } };
  resumed?: { runs: string[]; since: string; leftOut: { scenario: string; platform: string; finishedBy: string }[] };
  gaps: { id: string }[];
  execute: boolean;
  decisions: { subject: string; decision: string; reason: string }[];
  summary: string;
}

async function select(gh: FakeGate, ref: string): Promise<PlanJson> {
  let stdout = '';
  let stderr = '';
  const code = await main(['select', '--delivered', ref, '--since-last-retest'], {
    env,
    github: (token) => (token(), gh),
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
    now: () => Date.parse('2026-11-28T12:00:00Z'),
  });
  equal(code, 0, stdout + stderr);
  equal(stdout.includes('owner-secret') || stderr.includes('owner-secret'), false);
  deepEqual(gh.writes, []);
  return JSON.parse(stdout) as PlanJson;
}

/**
 * History: own run 42 (newest), then `interrupted` (newest first), then completed run 40 queued at
 * 01:00, which tested its selection: its plan selected nothing to run.
 */
function history(gh: FakeGate, interrupted: FakeWorkflowRun[]) {
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    run(42, '2026-11-28T03:00:00Z', { status: 'in_progress', conclusion: null }),
    ...interrupted,
    run(40, '2026-11-28T01:00:00Z', { conclusion: 'failure' }),
  ]);
  gh.artifacts.set('40', [planArtifact([])]);
}

const row = (p: PlanJson, subject: string) => p.decisions.filter((d) => d.subject === subject);

test("the Owner's example: a round for a and b is cut off after a finished; then b and c are delivered: b and c run, not a", async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1'); // a
  delivered(gh, '2026-11-28T01:40:00Z', 'R1.2'); // b
  delivered(gh, '2026-11-28T02:30:00Z', 'R1.2'); // b again
  const c = delivered(gh, '2026-11-28T02:31:00Z', 'R1.3'); // c
  history(gh, [run(41, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('41', [planArtifact(['R1.1', 'R1.2']), resultArtifact('linux', 'u1', [['sa', 'passed']], ['sb'])]);

  const p = await select(gh, `${CORE}#${c.number}`);
  equal(p.mode, 'delivered-since');
  equal(p.since, '2026-11-28T02:00:00.000Z');
  deepEqual(
    p.sources.map((s) => s.issue),
    [`${CORE}#3`, `${CORE}#4`],
  );
  deepEqual(p.selection, { all: false, rules: ['R1.2', 'R1.3'], scenarios: { windows: [], linux: ['sb', 'sc'] } });
  deepEqual(p.resumed, {
    runs: [url(41)],
    since: '2026-11-28T02:00:00.000Z',
    leftOut: [{ scenario: 'sa', platform: 'linux', finishedBy: url(41) }],
  });
  equal(p.execute, true);
  deepEqual(row(p, 'sa (linux)'), [
    { subject: 'sa (linux)', decision: 'not rerun', reason: `finished by interrupted run ${url(41)}; no later delivery affects it` },
  ]);
  match(row(p, 'sb (linux)')[0]?.reason ?? '', /^not finished by interrupted run .*\/41; a later delivery also affects it: R1\.2$/);
  match(row(p, 'since')[0]?.reason ?? '', /interrupted retest run .*\/runs\/41 was queued then/);
  match(p.summary, /\| sa \(linux\) \| not rerun \| finished by interrupted run https:\/\/github\.com\/taco3064\/nibfin-e2e\/actions\/runs\/41;/);
  match(p.summary, /\| execution \| run \| rules: R1\.2, R1\.3; scenarios: windows none; linux sb, sc \|/);
});

test('a finished scenario a later delivery affects is rerun; a failed one no later delivery affects is not', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1, R1.2, R1.3');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.1');
  history(gh, [run(41, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('41', [
    planArtifact(['R1.1', 'R1.2', 'R1.3']),
    resultArtifact('linux', 'u1', [['sa', 'passed'], ['sb', 'failed']], ['sc']),
  ]);

  const p = await select(gh, `${CORE}#${later.number}`);
  deepEqual(p.selection, { all: false, rules: ['R1.1', 'R1.3'], scenarios: { windows: [], linux: ['sa', 'sc'] } });
  deepEqual(p.resumed?.leftOut, [{ scenario: 'sb', platform: 'linux', finishedBy: url(41) }]);
  deepEqual(
    row(p, 'sa (linux)').map((d) => d.decision),
    ['rerun'],
  );
  match(row(p, 'sa (linux)')[0]?.reason ?? '', /finished by interrupted run .*\/41, but a later delivery affects it: R1\.1/);
  deepEqual(
    row(p, 'sb (linux)').map((d) => d.decision),
    ['not rerun'],
  );
  deepEqual(row(p, 'R1.2'), []);
});

test('an owed scenario brings only the rules its run had selected; a scenario added since runs only for a delivery', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.4');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  history(gh, [run(41, '2026-11-28T02:00:00Z')]);
  // Run 41 selected R1.4 only and listed its scenarios; snew did not exist yet.
  gh.artifacts.set('41', [
    planArtifact(['R1.4'], { windows: ['sw'], linux: ['sx'] }),
    resultArtifact('linux', 'u1', [], ['sx']),
    resultArtifact('windows', 'w1', [['sw', 'passed']]),
  ]);

  const p = await select(gh, `${CORE}#${later.number}`);
  deepEqual(p.selection, { all: false, rules: ['R1.3', 'R1.4'], scenarios: { windows: [], linux: ['sc', 'sx'] } });
  deepEqual(p.gaps, []);
  deepEqual(row(p, 'R1.5'), [
    { subject: 'R1.5', decision: 'listed, not filed', reason: 'not selected; no scenario on windows' },
  ]);
  deepEqual(row(p, 'sy (linux)'), []);
  deepEqual(row(p, 'snew (linux)'), [
    {
      subject: 'snew (linux)',
      decision: 'not run',
      reason: 'not left unfinished by an interrupted run and no later delivery affects it',
    },
  ]);
  deepEqual(p.resumed?.leftOut, [{ scenario: 'sw', platform: 'windows', finishedBy: url(41) }]);

  const affecting = delivered(gh, '2026-11-28T02:40:00Z', 'R1.4');
  const q = await select(gh, `${CORE}#${affecting.number}`);
  deepEqual(q.selection, {
    all: false,
    rules: ['R1.3', 'R1.4'],
    scenarios: { windows: ['sw'], linux: ['sc', 'sx', 'snew'] },
  });
  deepEqual(q.resumed?.leftOut, []);
});

test('a leg that left no result owes its whole selection once every leg job completed, and falls back while one runs', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.2, R1.6');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  history(gh, [run(41, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('41', [planArtifact(['R1.2', 'R1.6']), resultArtifact('linux', 'u1', [['sb', 'passed']])]);
  gh.jobs.set('41', [
    { ...job('ubuntu-24.04', 'completed', 'u1') },
    { ...job('windows-2025', 'completed', null) },
    { name: 'select', status: 'completed', conclusion: 'success', runner_name: 's', html_url: 'x' },
  ]);

  const p = await select(gh, `${CORE}#${later.number}`);
  deepEqual(p.selection, { all: false, rules: ['R1.3', 'R1.6'], scenarios: { windows: ['sd'], linux: ['sc'] } });
  deepEqual(p.resumed?.leftOut, [{ scenario: 'sb', platform: 'linux', finishedBy: url(41) }]);
  match(row(p, 'sd (windows)')[0]?.reason ?? '', /not finished by interrupted run .*\/41$/);

  // The leg that already uploaded its result still runs; only the other leg's job counts, and it is still running.
  gh.jobs.set('41', [job('ubuntu-24.04', 'in_progress', 'u1'), job('windows-2025', 'in_progress', 'w1')]);
  const running = await select(gh, `${CORE}#${later.number}`);
  equal(running.since, '2026-11-28T01:00:00.000Z');
  equal(running.resumed, undefined);
  deepEqual(running.selection, { all: false, rules: ['R1.2', 'R1.6', 'R1.3'] });
  deepEqual(row(running, 'interrupted retest'), [
    {
      subject: 'interrupted retest',
      decision: 'fallback',
      reason: `${url(41)}: it has no result for windows yet and a leg was still running; planned as if no retest had been interrupted`,
    },
  ]);

  // The leg that uploaded is the only one still running: the missing one is final.
  gh.jobs.set('41', [job('ubuntu-24.04', 'in_progress', 'u1'), job('windows-2025', 'completed', null)]);
  deepEqual((await select(gh, `${CORE}#${later.number}`)).selection.scenarios, { windows: ['sd'], linux: ['sc'] });

  gh.jobs.set('41', []);
  match(
    row(await select(gh, `${CORE}#${later.number}`), 'interrupted retest')[0]?.reason ?? '',
    /it has no result for windows and no leg job to tell whether one is coming/,
  );
});

test('two interrupted rounds: the later finish counts, and what the earlier one left unfinished still runs', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1, R1.2, R1.3');
  delivered(gh, '2026-11-28T02:10:00Z', 'R1.3');
  const later = delivered(gh, '2026-11-28T02:50:00Z', 'R1.6');
  history(gh, [run(44, '2026-11-28T02:30:00Z'), run(43, '2026-11-28T02:20:00Z'), run(41, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('41', [
    planArtifact(['R1.1', 'R1.2', 'R1.3']),
    resultArtifact('linux', 'u1', [['sa', 'passed']], ['sb', 'sc']),
  ]);
  // Run 43 selected only R1.3 and finished it; run 44 ran nothing.
  gh.artifacts.set('43', [planArtifact(['R1.3'], { windows: [], linux: ['sc'] }), resultArtifact('linux', 'u1', [['sc', 'failed']])]);

  const p = await select(gh, `${CORE}#${later.number}`);
  equal(p.since, '2026-11-28T02:20:00.000Z');
  deepEqual(p.selection, { all: false, rules: ['R1.6', 'R1.2'], scenarios: { windows: ['sd'], linux: ['sb'] } });
  deepEqual(p.resumed, {
    runs: [url(41), url(43)],
    since: '2026-11-28T02:20:00.000Z',
    leftOut: [
      { scenario: 'sa', platform: 'linux', finishedBy: url(41) },
      { scenario: 'sc', platform: 'linux', finishedBy: url(43) },
    ],
  });
  match(row(p, 'sb (linux)')[0]?.reason ?? '', /not finished by interrupted run .*\/41$/);
  deepEqual(
    [url(41), url(43), url(44)].map((u) => row(p, `interrupted retest ${u}`).map((d) => d.decision)),
    [['used'], ['used'], ['skipped']],
  );
});

test('an interrupted run that ran nothing leaves the window where it was', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  history(gh, [run(41, '2026-11-28T02:00:00Z')]);
  const p = await select(gh, `${CORE}#${later.number}`);
  equal(p.since, '2026-11-28T01:00:00.000Z');
  deepEqual(p.selection, { all: false, rules: ['R1.1', 'R1.3'] });
  equal(p.resumed, undefined);
  deepEqual(row(p, `interrupted retest ${url(41)}`), [
    {
      subject: `interrupted retest ${url(41)}`,
      decision: 'skipped',
      reason: 'it ran nothing: it left no plan and no result artifact',
    },
  ]);
});

test('an unusable interrupted run gives exactly the plan without it, plus a fallback row naming the run and the cause', async () => {
  const setup = (artifacts?: FakeArtifact[]) => {
    const gh = new FakeGate();
    delivered(gh, '2026-11-28T01:30:00Z', 'R1.1, R1.2');
    delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
    if (artifacts) {
      history(gh, [run(41, '2026-11-28T02:00:00Z')]);
      gh.artifacts.set('41', artifacts);
    } else history(gh, []);
    return gh;
  };
  const baseline = await select(setup(), `${CORE}#2`);
  const good = () => resultArtifact('linux', 'u1', [['sa', 'passed']], ['sb']);
  const cases: [string, FakeArtifact[], RegExp][] = [
    ['unreadable zip', [{ id: 9001, name: 'plan', bytes: new Uint8Array([1, 2, 3]) }, good()], /cannot read artifact plan: not a zip archive/],
    ['invalid JSON', [artifact('plan', 'plan.json', 'not json'), good()], /its plan is not JSON/],
    ['invalid plan', [artifact('plan', 'plan.json', '{"selection":{"all":false}}'), good()], /its plan is invalid: selection must be/],
    ['an --all plan', [artifact('plan', 'plan.json', '{"selection":{"all":true},"waiting":[]}'), good()], /selects every rule/],
    [
      'invalid result',
      [planArtifact(['R1.1', 'R1.2']), artifact('result-ubuntu-24.04', 'result.json', '{"meta":{"platform":"linux"},"provisioning":[],"scenarios":[{"id":"nope","status":"passed","reason":"x","rules":[]}],"teardown":[]}')],
      /its result-ubuntu-24\.04 is invalid: scenarios\[0\]: id "nope" is not in the registry/,
    ],
    ['expired artifact', [planArtifact(['R1.1', 'R1.2']), { ...good(), expired: true }], /artifact result-ubuntu-24\.04 has expired/],
    ['download error', [{ ...planArtifact(['R1.1', 'R1.2']), status: 500 }, good()], /cannot read artifact plan: GitHub GET .* returned 500/],
    ['result without a plan', [good()], /a result artifact but no plan artifact/],
    ['two results for one platform', [planArtifact(['R1.1', 'R1.2']), good(), good()], /more than one result for linux/],
    ['no result.json in the archive', [planArtifact(['R1.1', 'R1.2']), artifact('result-ubuntu-24.04', 'other.json', '{}')], /no result\.json in the archive/],
  ];
  for (const [name, artifacts, cause] of cases) {
    const p = await select(setup(artifacts), `${CORE}#2`);
    const fallback = row(p, 'interrupted retest');
    equal(fallback.length, 1, name);
    match(fallback[0]?.reason ?? '', new RegExp(`^${url(41)}: `), name);
    match(fallback[0]?.reason ?? '', cause, name);
    deepEqual({ ...p, decisions: [], summary: '' }, { ...baseline, decisions: [], summary: '' }, name);
    deepEqual(
      p.decisions.filter((d) => d.subject !== 'interrupted retest'),
      baseline.decisions,
      name,
    );
    match(p.summary, /\| interrupted retest \| fallback \| https:\/\/github\.com\/taco3064\/nibfin-e2e\/actions\/runs\/41: /, name);
  }
});

const notBaseline = (p: PlanJson) => p.decisions.filter((d) => d.decision === 'not the baseline');

test('a completed run whose select failed is not the baseline: its delivery and the older interrupted runs are carried', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1, R1.2'); // run 39's scope
  delivered(gh, '2026-11-28T02:10:00Z', 'R1.6'); // run 41's own delivery
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  // Run 41 completed with a failure and left no artifacts; run 39 before it was cancelled part-way.
  history(gh, [run(41, '2026-11-28T02:15:00Z', { conclusion: 'failure' }), run(39, '2026-11-28T02:00:00Z')]);
  gh.artifacts.set('39', [planArtifact(['R1.1', 'R1.2']), resultArtifact('linux', 'u1', [['sa', 'passed']], ['sb'])]);

  const p = await select(gh, `${CORE}#${later.number}`);
  equal(p.since, '2026-11-28T02:00:00.000Z');
  deepEqual(
    p.sources.map((s) => s.issue),
    [`${CORE}#${later.number - 1}`, `${CORE}#${later.number}`],
  );
  deepEqual(p.selection, { all: false, rules: ['R1.6', 'R1.3', 'R1.2'], scenarios: { windows: ['sd'], linux: ['sb', 'sc'] } });
  deepEqual(p.resumed?.runs, [url(39)]);
  deepEqual(notBaseline(p), [
    { subject: `retest run ${url(41)}`, decision: 'not the baseline', reason: 'completed without testing its selection: it left no plan artifact' },
  ]);
  deepEqual(
    [url(39), url(41)].map((u) => row(p, `interrupted retest ${u}`).map((d) => d.decision)),
    [['used'], ['skipped']],
  );
  match(p.summary, /\| retest run https:\/\/github\.com\/taco3064\/nibfin-e2e\/actions\/runs\/41 \| not the baseline \| completed without testing its selection: it left no plan artifact \|/);
});

test('a completed run with a plan but no result for a selected leg owes that leg; one that tested and failed is the baseline', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.2, R1.6');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  history(gh, [run(41, '2026-11-28T02:00:00Z', { conclusion: 'failure' })]);
  gh.artifacts.set('41', [planArtifact(['R1.2', 'R1.6']), resultArtifact('linux', 'u1', [['sb', 'failed']])]);
  gh.jobs.set('41', [job('ubuntu-24.04', 'completed', 'u1'), job('windows-2025', 'completed', null)]);

  const p = await select(gh, `${CORE}#${later.number}`);
  equal(p.since, '2026-11-28T02:00:00.000Z');
  deepEqual(p.selection, { all: false, rules: ['R1.3', 'R1.6'], scenarios: { windows: ['sd'], linux: ['sc'] } });
  deepEqual(p.resumed?.leftOut, [{ scenario: 'sb', platform: 'linux', finishedBy: url(41) }]);
  deepEqual(
    notBaseline(p).map((d) => d.reason),
    ['completed without testing its selection: its windows leg left no result'],
  );

  // With the windows result too, run 41 tested its selection (and found a failure): it is the baseline.
  gh.artifacts.get('41')?.push(resultArtifact('windows', 'w1', [['sd', 'passed']]));
  gh.reads.length = 0;
  const q = await select(gh, `${CORE}#${later.number}`);
  equal(q.since, '2026-11-28T02:00:00.000Z');
  equal(q.resumed, undefined);
  deepEqual(q.selection, { all: false, rules: ['R1.3'] });
  deepEqual(notBaseline(q), []);
  match(row(q, 'since')[0]?.reason ?? '', /the newest completed, non-cancelled retest run that tested its selection was queued then/);
  equal(gh.reads.some((r) => r.includes('/runs/40/') || r.includes('/jobs')), false);
});

test('a completed run it cannot judge is passed over and the plan falls back from the older baseline', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1, R1.2');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  history(gh, [run(41, '2026-11-28T02:00:00Z', { conclusion: 'failure' })]);
  gh.artifacts.set('41', [planArtifact(['R1.1', 'R1.2']), { ...resultArtifact('linux', 'u1', [['sa', 'passed']]), expired: true }]);

  const p = await select(gh, `${CORE}#${later.number}`);
  equal(p.since, '2026-11-28T01:00:00.000Z');
  equal(p.resumed, undefined);
  deepEqual(p.selection, { all: false, rules: ['R1.1', 'R1.2', 'R1.3'] });
  deepEqual(
    p.decisions.filter((d) => d.decision === 'not the baseline' || d.decision === 'fallback'),
    [
      {
        subject: `retest run ${url(41)}`,
        decision: 'not the baseline',
        reason: 'completed without testing its selection: cannot tell whether it tested its selection: artifact result-ubuntu-24.04 has expired',
      },
      {
        subject: 'interrupted retest',
        decision: 'fallback',
        reason: `${url(41)}: artifact result-ubuntu-24.04 has expired; planned as if no retest had been interrupted`,
      },
    ],
  );
});

test('with no completed run that tested its selection, only the delivered Issue runs, and the passed-over run is named', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1');
  const later = delivered(gh, '2026-11-28T02:30:00Z', 'R1.3');
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [run(41, '2026-11-28T02:00:00Z', { conclusion: 'failure' })]);
  const p = await select(gh, `${CORE}#${later.number}`);
  equal(p.mode, 'delivered');
  deepEqual(p.selection, { all: false, rules: ['R1.3'] });
  match(row(p, 'since')[0]?.reason ?? '', /no completed, non-cancelled retest run that tested its selection was found/);
  deepEqual(notBaseline(p).map((d) => d.subject), [`retest run ${url(41)}`]);
});

test('a scenario waiting after it ran is finished; one waiting without having run is still owed', async () => {
  const gh = new FakeGate();
  delivered(gh, '2026-11-28T01:30:00Z', 'R1.1');
  delivered(gh, '2026-11-28T01:40:00Z', 'R1.2');
  const c = delivered(gh, '2026-11-28T02:31:00Z', 'R1.3');
  history(gh, [run(41, '2026-11-28T02:00:00Z')]);
  const result = {
    meta: { platform: 'linux', runner: 'u1' },
    provisioning: [],
    scenarios: [
      { id: 'sa', rules: rulesOf('sa'), status: 'waiting', reason: 'ran', failedRules: ['R1.1'] },
      { id: 'sb', rules: rulesOf('sb'), status: 'waiting', reason: 'not run' },
    ],
    teardown: [],
  };
  gh.artifacts.set('41', [planArtifact(['R1.1', 'R1.2']), artifact('result-ubuntu-24.04', 'result.json', JSON.stringify(result))]);

  const p = await select(gh, `${CORE}#${c.number}`);
  deepEqual(p.selection.scenarios, { windows: [], linux: ['sb', 'sc'] });
  deepEqual(p.resumed?.leftOut, [{ scenario: 'sa', platform: 'linux', finishedBy: url(41) }]);
});
