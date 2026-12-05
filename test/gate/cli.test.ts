import { deepEqual, equal, match } from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SourceFile } from '../../src/gate/changes.ts';
import { main, readResultFiles } from '../../src/gate/cli.ts';
import type { Env } from '../../src/host/exec.ts';
import { map, scenarios } from '../fixtures.ts';
import { FakeGate } from './fake.ts';

/** The time `select` reads the failure history at. */
const NOW = Date.parse('2026-11-28T12:00:00Z');
const base: Env = {
  NIBFIN_GITHUB_TOKEN: 'owner-secret',
  GITHUB_RUN_ID: '7',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'taco3064/nibfin-e2e',
};

async function gate(
  argv: string[],
  opts: {
    env?: Env;
    files?: Record<string, string>;
    gh?: FakeGate;
    sources?: SourceFile[];
    writeFile?: (path: string, text: string) => void;
  } = {},
) {
  const gh = opts.gh ?? new FakeGate();
  gh.runs.set('7', { created_at: '2026-11-27T09:00:00Z', run_attempt: 1 });
  let stdout = '';
  let stderr = '';
  const tokens: string[] = [];
  const written: [string, string][] = [];
  const code = await main(argv, {
    env: opts.env ?? base,
    github: (token) => (tokens.push(token()), gh),
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios,
    steps: [],
    readFile: (path) => {
      const text = opts.files?.[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return text;
    },
    writeFile: (path, text) => {
      opts.writeFile?.(path, text);
      written.push([path, text]);
    },
    readResults: () => [],
    sources: () => opts.sources ?? [],
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    now: () => NOW,
  });
  equal(stdout.includes('owner-secret') || stderr.includes('owner-secret'), false);
  for (const [, text] of written) equal(text.includes('owner-secret'), false);
  return { code, json: JSON.parse(stdout), stderr, gh, tokens, written };
}

/** The titles the printed decisions mark as requests. */
const requested = (json: { decisions: { subject: string; decision: string }[] }) =>
  json.decisions.filter((d) => /^(failure|coverage gap): request$/.test(d.decision)).map((d) => d.subject);

/** The report only reads the run and its jobs: no GitHub write, no `/user` and no Issue read. */
function assertNoWrite(gh: FakeGate) {
  deepEqual(gh.writes, []);
  deepEqual(
    gh.reads.filter((r) => r.startsWith('/user') || r.includes('/issues')),
    [],
  );
}

test('bad input exits 2 with one JSON document and makes no GitHub call', async () => {
  const cases: [string[], Env, Record<string, string>, RegExp][] = [
    [['bogus'], base, {}, /unknown subcommand/],
    [['select'], base, {}, /exactly one of/],
    [['select', '--all', '--rule', 'R3.1'], base, {}, /exactly one of/],
    [['select', '--delivered', 'taco3064/other#1'], base, {}, /must be one of/],
    [['select', '--delivered', 'taco3064/nibfin-core'], base, {}, /expected <owner\/repo>#<n>/],
    [['select', '--rule', 'R9.9'], base, {}, /not in the coverage map/],
    [['select', '--all', '--bogus'], base, {}, /Unknown option/],
    [['select', '--all'], { ...base, NIBFIN_GITHUB_TOKEN: '' }, {}, /missing environment variable NIBFIN_GITHUB_TOKEN/],
    [['report'], base, {}, /needs --results/],
    [
      ['report', '--leg', '--plan', 'plan.json', '--results', 'r'],
      { ...base, RUNNER_NAME: 'host-w' },
      { 'plan.json': '{}' },
      /--leg cannot take --plan/,
    ],
    [['report', '--leg', '--results', 'r'], base, {}, /--leg needs RUNNER_NAME/],
    [['report', '--leg', '--results', 'r'], { ...base, RUNNER_NAME: ' ' }, {}, /--leg needs RUNNER_NAME/],
    [
      ['report', '--results', 'r'],
      { ...base, GITHUB_REPOSITORY: 'someone/fork' },
      {},
      /GITHUB_REPOSITORY must be taco3064\/nibfin-e2e/,
    ],
    [['report', '--results', 'r'], { ...base, GITHUB_RUN_ID: undefined }, {}, /GITHUB_RUN_ID/],
    [['report', '--results', 'r', '--requests-out', ''], base, {}, /--requests-out needs a file path/],
    [
      ['report', '--leg', '--results', 'r', '--requests-out', ' '],
      { ...base, RUNNER_NAME: 'host-w' },
      {},
      /--requests-out needs a file path/,
    ],
    [['report', '--results', 'r', '--requests-out'], base, {}, /requests-out/],
    [['proposal-updated'], base, {}, /unknown subcommand "proposal-updated"/],
  ];
  for (const [argv, env, files, expected] of cases) {
    const r = await gate(argv, { env, files });
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), expected, argv.join(' '));
    deepEqual([r.gh.reads, r.gh.writes, r.tokens, r.written], [[], [], [], []], argv.join(' '));
  }
});

test('select prints the plan and uses the Owner token only through the GitHub client', async () => {
  const r = await gate(['select', '--section', '5']);
  equal(r.code, 0);
  deepEqual(r.json.selection, { all: false, rules: ['R5.13', 'R5.14'] });
  deepEqual(r.tokens, ['owner-secret']);
  deepEqual(r.gh.writes, []);
});

test('select --delivered for a nibfin-e2e Issue maps its changed scenario files through the checkout', async () => {
  const gh = new FakeGate();
  gh.addIssue('taco3064/nibfin-e2e', {
    title: 'fix',
    state: 'closed',
    labels: ['delivered'],
    comments: [
      {
        body: '<!-- nibfin:shape -->\nProposal rules: none',
        user: 'taco3064',
        updated_at: '2026-11-26T00:00:00Z',
        html_url: 's',
      },
    ],
  });
  gh.addPull('taco3064/nibfin-e2e', {
    number: 9,
    head: 'nibfin/issue-1',
    files: [{ filename: 'scenarios/x.ts', status: 'modified' }],
  });
  const r = await gate(['select', '--delivered', 'taco3064/nibfin-e2e#1'], {
    gh,
    sources: [{ path: 'scenarios/x.ts', text: "export const b = { id: 'b' };" }],
  });
  equal(r.code, 0);
  deepEqual(r.json.selection, { all: false, rules: ['R3.2', 'R5.13'] });
  deepEqual(r.json.source.pulls, ['https://github.com/taco3064/nibfin-e2e/pull/9']);
});

test('report exits 1 on a failure and 0 when all is well', async () => {
  const plan = JSON.stringify({
    selection: { all: false, rules: [] },
    gaps: [],
    unselectedGaps: [],
    coverage: { passed: true, covered: 1, total: 1 },
    source: null,
  });
  const ok = await gate(['report', '--plan', 'plan.json', '--results', 'r'], { files: { 'plan.json': plan } });
  equal(ok.code, 0);
  match(ok.json.summary, /^## Gate report/);
  const noPlan = await gate(['report', '--results', 'r']);
  equal(noPlan.code, 1);
  const retest = JSON.stringify({
    selection: { all: false, rules: [] },
    gaps: [],
    unselectedGaps: [{ id: 'R3.9', missingPlatforms: ['linux'] }],
    coverage: { passed: false, covered: 0, total: 1 },
    source: null,
  });
  equal((await gate(['report', '--plan', 'plan.json', '--results', 'r'], { files: { 'plan.json': retest } })).code, 0);
  const all = JSON.stringify({
    selection: { all: true },
    gaps: [],
    unselectedGaps: [{ id: 'R3.9', missingPlatforms: ['linux'] }],
    coverage: { passed: false, covered: 0, total: 1 },
    source: null,
  });
  equal((await gate(['report', '--plan', 'plan.json', '--results', 'r'], { files: { 'plan.json': all } })).code, 1);
});

test('report --leg requests its own job when it left no result, and exits 0 when its job is not in the run', async () => {
  const gh = new FakeGate();
  gh.jobs.set('7', [
    {
      name: 'run (ubuntu-24.04)',
      status: 'in_progress',
      conclusion: null,
      runner_name: 'host-l',
      html_url: 'j',
      steps: [],
    },
  ]);
  const r = await gate(['report', '--leg', '--results', 'leg'], { env: { ...base, RUNNER_NAME: 'host-l' }, gh });
  equal(r.code, 1);
  deepEqual(requested(r.json), ['Job failed: run (ubuntu-24.04)']);
  equal('filed' in r.json, false);
  assertNoWrite(r.gh);
  match(r.json.summary, /^## Gate report for this leg/);
  const quiet = await gate(['report', '--leg', '--results', 'leg'], { env: { ...base, RUNNER_NAME: 'gone' } });
  equal(quiet.code, 0);
  deepEqual([requested(quiet.json), quiet.gh.writes], [[], []]);
});

test('a GitHub read error exits 1 and names it', async () => {
  const gh = new FakeGate();
  gh.crash = { at: 'GET /repos/taco3064/nibfin-core/issues/3' };
  const r = await gate(['select', '--delivered', 'taco3064/nibfin-core#3'], { gh });
  equal(r.code, 1);
  equal(r.json.error.kind, 'github');
});

test('select reads the failure history in every mode, and a failed read keeps exit 0 with registry order', async () => {
  for (const argv of [['select', '--all'], ['select', '--rule', 'R3.1'], ['select', '--delivered-since', '2026-11-28T00:00:00Z']]) {
    const ok = await gate(argv);
    equal(ok.code, 0, argv.join(' '));
    deepEqual(ok.json.history, { window: { runs: 0, since: '2026-11-21T12:00:00.000Z' }, scenarios: {} }, argv.join(' '));
    const gh = new FakeGate();
    gh.deny.set('GET /user', 503);
    const r = await gate(argv, { gh });
    equal(r.code, 0, argv.join(' '));
    deepEqual(r.json.history, { reason: 'GitHub GET /user returned 503: Denied by the fake' });
    match(r.json.summary, /\| scenario order \| registry order \| the failure history could not be read: GitHub GET \/user returned 503/);
    deepEqual(r.gh.writes, []);
  }
});

test('readResultFiles finds every json file recursively and reports an unreadable directory', () => {
  const files = readResultFiles('sandbox-template');
  deepEqual(
    files.map((f) => [f.path, typeof f.text]),
    [[join('sandbox-template', 'package.json'), 'string']],
  );
  deepEqual(readResultFiles(join('test', 'gate')), []);
  match(readResultFiles(join('test', 'no-such-dir'))[0]?.error ?? '', /cannot read the results directory/);
});

test('select --real-ai is only for --all', async () => {
  for (const argv of [
    ['select', '--rule', 'R3.1', '--real-ai'],
    ['select', '--delivered', 'taco3064/nibfin-core#1', '--real-ai'],
  ]) {
    const r = await gate(argv);
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), /--real-ai needs --all/);
  }
  const all = await gate(['select', '--all', '--real-ai']);
  equal(all.code, 0);
  equal(all.json.realAi, true);
  equal((await gate(['select', '--all'])).json.realAi, false);
});

test('report --requests-out writes the requests file and nothing to GitHub, in both modes; without it nothing is written', async () => {
  const plan = JSON.stringify({
    selection: { all: false, rules: ['R5.14'] },
    gaps: [{ id: 'R5.14', missing: ['macos'] }],
    unselectedGaps: [],
    coverage: { passed: true, covered: 1, total: 1 },
    source: null,
  });
  const gh = new FakeGate();
  const r = await gate(['report', '--plan', 'plan.json', '--results', 'r', '--requests-out', 'out/requests.json'], {
    files: { 'plan.json': plan },
    gh,
  });
  equal(r.code, 1);
  assertNoWrite(gh);
  equal(r.written.length, 1);
  const [path, text] = r.written[0] as [string, string];
  equal(path, 'out/requests.json');
  equal(text.endsWith('}\n'), true);
  const doc = JSON.parse(text);
  deepEqual([doc.version, doc.run.id, doc.run.attempt, doc.leg], [1, '7', 1, null]);
  deepEqual(
    doc.requests.map((q: { title: string }) => q.title),
    ['Coverage gap: R5.14'],
  );
  deepEqual(requested(r.json), ['Coverage gap: R5.14']);
  match(r.json.summary, /\| requests file \| written \| 1 request \|/);

  const legGh = new FakeGate();
  legGh.jobs.set('7', [
    { name: 'run (ubuntu-24.04)', status: 'in_progress', conclusion: null, runner_name: 'host-l', html_url: 'j', steps: [] },
  ]);
  const leg = await gate(['report', '--leg', '--results', 'leg', '--requests-out', 'leg.json'], {
    env: { ...base, RUNNER_NAME: 'host-l' },
    gh: legGh,
  });
  equal(leg.code, 1);
  assertNoWrite(legGh);
  const legDoc = JSON.parse(leg.written[0]?.[1] ?? '');
  deepEqual(legDoc.leg, { runner: 'host-l' });
  deepEqual(
    legDoc.requests.map((q: { title: string }) => q.title),
    ['Job failed: run (ubuntu-24.04)'],
  );

  const none = await gate(['report', '--plan', 'plan.json', '--results', 'r'], { files: { 'plan.json': plan } });
  deepEqual(none.written, []);
  equal(/requests file/.test(none.json.summary), false);
});

test('a failed requests-file write exits 1 with no GitHub write, in both modes', async () => {
  const plan = JSON.stringify({
    selection: { all: false, rules: [] },
    gaps: [],
    unselectedGaps: [],
    coverage: { passed: true, covered: 1, total: 1 },
    source: null,
  });
  const ok = await gate(['report', '--plan', 'plan.json', '--results', 'r', '--requests-out', 'x.json'], {
    files: { 'plan.json': plan },
  });
  equal(ok.code, 0);
  deepEqual(JSON.parse(ok.written[0]?.[1] ?? '').requests, []);
  const gh = new FakeGate();
  gh.jobs.set('7', [{ name: 'select', status: 'completed', conclusion: 'failure', runner_name: null, html_url: 'j', steps: [] }]);
  const r = await gate(['report', '--plan', 'plan.json', '--results', 'r', '--requests-out', 'x.json'], {
    files: { 'plan.json': plan },
    gh,
    writeFile: () => {
      throw new Error('EROFS: read-only file system');
    },
  });
  equal(r.code, 1);
  deepEqual(requested(r.json), ['Job failed: select']);
  assertNoWrite(gh);
  match(r.json.summary, /\| requests file \| failed \| EROFS: read-only file system \|/);

  // A leg with nothing to request is failed by the write alone.
  const leg = await gate(['report', '--leg', '--results', 'leg', '--requests-out', 'leg.json'], {
    env: { ...base, RUNNER_NAME: 'gone' },
    writeFile: () => {
      throw new Error('ENOSPC');
    },
  });
  equal(leg.code, 1);
  assertNoWrite(leg.gh);
});

test('report exits 1 and names a failed GitHub read, in both modes', async () => {
  for (const [argv, env] of [
    [['report', '--results', 'r'], base],
    [['report', '--leg', '--results', 'r'], { ...base, RUNNER_NAME: 'host-l' }],
  ] as [string[], Env][]) {
    const gh = new FakeGate();
    gh.deny.set('GET /repos/taco3064/nibfin-e2e/actions/runs/7/jobs', 503);
    const r = await gate(argv, { env, gh });
    equal(r.code, 1, argv.join(' '));
    equal(r.json.error.kind, 'github');
    assertNoWrite(gh);
  }
});
