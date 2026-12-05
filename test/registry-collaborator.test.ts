// The manual run of the collaborator scenarios over the real registry and coverage map: what it
// runs, and that no selection of the gate reaches it (Proposal R8.16, R8.32).
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import type { ManualRun } from '../src/cli.ts';
import { loadMap, validateRegistry } from '../src/coverage.ts';
import { collaboratorRun, provisioning, scenarios } from '../src/registry.ts';
import { collaboratorSelected } from '../src/select.ts';
import { fakeHostContext, passed } from './fixtures.ts';

const map = () => loadMap(new URL('../coverage-map.json', import.meta.url));
const FOUR = ['collaborator-register', 'collaborator-issue', 'collaborator-withdraw', 'collaborator-remove'];
const RULES = ['R5.57', 'R5.58', 'R5.59', 'R5.60', 'R5.61', 'R5.62', 'R5.75', 'R5.87'];
const COMMIT = ['--gh-nibfin-commit', 'c'.repeat(40)];

/** The real bundle's ids and requirements, with runs that only record that they ran. */
function recorded(over: Partial<ManualRun> = {}) {
  const ran: string[] = [];
  const bundle: ManualRun = {
    scenarios: collaboratorRun.scenarios.map((s) => ({ ...s, run: async () => (ran.push(s.id), passed) })),
    steps: collaboratorRun.steps.map((s) => ({
      id: s.id,
      requires: s.requires,
      run: async () => (ran.push(`step ${s.id}`), passed),
      teardown: async () => (ran.push(`teardown ${s.id}`), passed),
    })),
    prepare: async () => void ran.push('prepare'),
    ...over,
  };
  return { ran, bundle };
}

async function cli(argv: string[], bundle: ManualRun, nodePlatform = 'linux') {
  let stdout = '';
  let stderr = '';
  const disk = new Map<string, string>();
  const writes: string[] = [];
  const code = await main(argv, {
    loadMap: map,
    scenarios,
    steps: provisioning,
    collaborator: bundle,
    host: fakeHostContext,
    nodePlatform,
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    readFile: () => JSON.stringify({ selection: { all: false, rules: RULES }, waiting: [] }),
    files: {
      write: (path, text) => void disk.set(path, text),
      rename: (from, to) => {
        writes.push(disk.get(from) as string);
        disk.set(to, disk.get(from) as string);
        disk.delete(from);
      },
    },
  });
  return { code, stdout, stderr, disk, writes, json: stdout ? JSON.parse(stdout) : undefined };
}

test("the gate's registry holds no collaborator scenario or step, and its selections never list one", async () => {
  deepEqual(scenarios.filter((s) => s.id.startsWith('collaborator')), []);
  deepEqual(provisioning.filter((s) => s.id === 'collaborator'), []);
  for (const selection of [['--all'], ['--rule', 'R5.57'], ['--section', '5'], ['--plan', 'plan.json']]) {
    const r = await cli(['--list', ...selection], recorded().bundle);
    equal(r.code, 0, `${selection.join(' ')}: ${r.stderr}`);
    deepEqual(
      r.json.scenarios.filter((s: { id: string }) => s.id.startsWith('collaborator')),
      [],
      selection.join(' '),
    );
  }
});

test('the manual run selects its four scenarios with every rule they declare, each excluded by the map', () => {
  deepEqual(validateRegistry(collaboratorRun.scenarios, collaboratorRun.steps), []);
  const { selected, errors } = collaboratorSelected(map().entries, collaboratorRun.scenarios);
  deepEqual(errors, []);
  deepEqual(selected.scenarios.map((s) => s.id), FOUR);
  const declared = [...new Set(collaboratorRun.scenarios.flatMap((s) => s.rules))].sort();
  deepEqual(selected.entries.map((e) => e.id).sort(), declared);
  deepEqual(selected.excluded.map((e) => e.id), selected.entries.map((e) => e.id));
  deepEqual([selected.leftOut, selected.notInMode], [[], []]);
  match(collaboratorSelected([], collaboratorRun.scenarios).errors.join('\n'), /collaborator-register: declares R5\.57, which is not in the coverage map/);
});

test('--collaborator gets the account, then runs the steps, the four scenarios and the teardowns in reverse', async () => {
  const { ran, bundle } = recorded();
  const r = await cli(['--collaborator', ...COMMIT], bundle);
  equal(r.code, 0, r.stderr);
  const steps = ['gh-nibfin', 'podman', 'claude-login', 'sandboxes', 'nibfin', 'collaborator'];
  deepEqual(ran, [
    'prepare',
    ...steps.map((s) => `step ${s}`),
    ...FOUR,
    ...[...steps].reverse().map((s) => `teardown ${s}`),
  ]);
  deepEqual(r.json.scenarios.map((s: { id: string }) => s.id), FOUR);
  deepEqual(r.json.provisioning.map((s: { id: string }) => s.id), steps);
  equal(r.json.meta.mode, 'select');
  equal(r.json.meta.selection.all, false);
  equal('gate' in r.json, false);
  const { selected } = collaboratorSelected(map().entries, collaboratorRun.scenarios);
  deepEqual(r.json.meta.selection.rules, selected.entries.map((e) => e.id));
  deepEqual(r.json.excluded, selected.excluded);
});

test('--collaborator writes checkpoints and the result to --result, and a failure exits 1', async () => {
  const { bundle } = recorded();
  const ok = await cli(['--collaborator', ...COMMIT, '--result', 'r.json', '--budget-minutes', '90'], bundle);
  equal(ok.code, 0, ok.stderr);
  equal(ok.stdout, '');
  equal(ok.writes.length > 2, true);
  equal(JSON.parse(ok.writes[0] as string).interrupted.reason, 'the run did not reach its end');
  equal('interrupted' in JSON.parse(ok.disk.get('r.json') as string), false);

  const failing = recorded();
  failing.bundle.scenarios = failing.bundle.scenarios.map((s) => ({ ...s, run: async () => ({ status: 'failed' as const, reason: 'no' }) }));
  equal((await cli(['--collaborator', ...COMMIT], failing.bundle)).code, 1);
});

test('an account failure exits 2 before any step runs or anything is written', async () => {
  const { ran, bundle } = recorded({
    prepare: async () => {
      throw new Error('no gh login on this machine; next step: run `gh auth login`');
    },
  });
  const r = await cli(['--collaborator', ...COMMIT, '--result', 'r.json'], bundle);
  equal(r.code, 2);
  deepEqual(r.json, { error: { kind: 'account', messages: ['no gh login on this machine; next step: run `gh auth login`'] } });
  match(r.stderr, /^account error: no gh login/);
  deepEqual([ran, r.writes, [...r.disk.keys()]], [[], [], []]);
});

test('--collaborator refuses gate selections, reports, a missing commit and other platforms before anything runs', async () => {
  const cases: [string[], RegExp, string?][] = [
    [['--all', ...COMMIT], /without --all/],
    [['--rule', 'R5.57', ...COMMIT], /without --rule/],
    [['--section', '5', ...COMMIT], /without --section/],
    [['--plan', 'plan.json', ...COMMIT], /without --plan/],
    [['--real-ai', ...COMMIT], /without --real-ai/],
    [['--list'], /without --list/],
    [['--uncovered'], /without --uncovered/],
    [[], /--gh-nibfin-commit must be/],
    [COMMIT, /Linux only/, 'win32'],
    [COMMIT, /Linux only/, 'darwin'],
    [COMMIT, /Linux only/, 'aix'],
  ];
  for (const [argv, expected, platform] of cases) {
    const { ran, bundle } = recorded();
    const r = await cli(['--collaborator', ...argv], bundle, platform);
    equal(r.code, 2, argv.join(' '));
    equal(r.json.error.kind, 'usage');
    match(r.json.error.messages.join('\n'), expected);
    deepEqual(ran, []);
  }
});
