import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import type { MapEntry, ProvisioningStep, Scenario } from '../src/types.ts';
import { fakeHostContext, map, passed, scenario, scenarioA, scenarioB, scenarios, step } from './fixtures.ts';

const commit = ['--gh-nibfin-commit', 'c'.repeat(40)];

async function cli(
  argv: string[],
  opts: {
    entries?: MapEntry[];
    scenarios?: Scenario[];
    steps?: ProvisioningStep[];
    errors?: string[];
    nodePlatform?: string;
  } = {},
) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    loadMap: () => ({ entries: opts.entries ?? map, errors: opts.errors ?? [] }),
    scenarios: opts.scenarios ?? scenarios,
    steps: opts.steps ?? [],
    host: fakeHostContext,
    nodePlatform: opts.nodePlatform ?? 'linux',
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  });
  return { code, json: JSON.parse(stdout), stderr };
}

test('usage errors exit 2 with one JSON document', async () => {
  const cases: [string[], RegExp][] = [
    [['--bogus'], /Unknown option/],
    [['--all', '--rule', 'R3.1', '--list'], /either --all or/],
    [['--list', '--uncovered'], /either --list or --uncovered/],
    [['--list', ...commit], /only for execution/],
    [[...commit], /needs --all or/],
    [['--all'], /--gh-nibfin-commit must be/],
    [['--all', '--gh-nibfin-commit', 'main'], /--gh-nibfin-commit must be/],
    [['--all', ...commit, '--image', 'ghcr.io/x@sha256:' + 'd'.repeat(64)], /Unknown option '--image'/],
    [['--list', '--rule', 'R9.9'], /not in the coverage map/],
    [['--list', '--section', '7'], /no rules/],
  ];
  for (const [argv, expected] of cases) {
    const r = await cli(argv);
    equal(r.code, 2, argv.join(' '));
    equal(r.json.error.kind, 'usage');
    match(r.json.error.messages.join('\n'), expected);
  }
  match((await cli(['--all', ...commit], { nodePlatform: 'aix' })).json.error.messages[0], /unsupported platform/);
});

test('--collaborator is a usage error where no manual run is given', async () => {
  const r = await cli(['--collaborator', ...commit]);
  equal(r.code, 2);
  deepEqual(r.json.error, { kind: 'usage', messages: ['--collaborator is not available here'] });
});

test('validation errors exit 2 in every mode', async () => {
  const broken = { scenarios: [scenario('x', ['R5.14'], ['macos'], passed)] };
  for (const argv of [['--list'], ['--uncovered'], ['--all', ...commit]]) {
    const r = await cli(argv, broken);
    equal(r.code, 2);
    equal(r.json.error.kind, 'validation');
  }
  equal((await cli(['--list'], { errors: ['coverage map: bad'] })).json.error.messages[0], 'coverage map: bad');
});

test('--list and --uncovered report without running', async () => {
  let ran = false;
  const spy = [{ ...scenarioA, run: async () => ((ran = true), passed) }, scenarioB];
  const list = await cli(['--list', '--section', '0', '--rule', 'R3.1'], { scenarios: spy });
  equal(list.code, 0);
  deepEqual(list.json.rules, ['R3.1']);
  deepEqual(list.json.excluded, [{ id: 'R0.1', reason: '文件定位' }]);
  deepEqual(
    list.json.scenarios.map((s: { id: string }) => s.id),
    ['a'],
  );
  const unc = await cli(['--uncovered'], { scenarios: spy });
  equal(unc.code, 0);
  deepEqual(unc.json.selection, { all: true });
  deepEqual(unc.json.coverage.uncovered, [{ id: 'R5.14', missingPlatforms: ['macos'] }]);
  equal(ran, false);
});

test('execution exits 0 when selected scenarios pass and 1 when the gate fails', async () => {
  const sel = await cli(['--rule', 'R3.1', ...commit]);
  equal(sel.code, 0);
  deepEqual(
    sel.json.scenarios.map((s: { id: string; status: string }) => [s.id, s.status]),
    [['a', 'passed']],
  );
  equal(sel.json.meta.imageDigest, null);
  equal(sel.json.meta.ghNibfinCommit, 'c'.repeat(40));
  deepEqual(sel.json.teardown, []);
  equal(sel.json.meta.platform, 'linux');
  const all = await cli(['--all', ...commit]);
  equal(all.code, 1);
  equal(all.json.gate.passed, false);
});

test('execution exits 1 when a scenario fails', async () => {
  const failing = [scenario('a', ['R3.1', 'R3.2'], ['linux'], new Error('nope')), scenarioB];
  const r = await cli(['--rule', 'R3.1', ...commit], { scenarios: failing });
  equal(r.code, 1);
  equal(r.json.scenarios[0].reason, 'nope');
});

test('execution exits 1 when a teardown fails, even if every scenario passed', async () => {
  const steps = [
    step('host', passed, undefined, { teardown: async () => ({ status: 'failed', reason: 'Issues left' }) }),
  ];
  const withStep = [scenario('a', ['R3.1', 'R3.2'], ['linux'], passed, ['host']), scenarioB];
  const r = await cli(['--rule', 'R3.1', ...commit], { scenarios: withStep, steps });
  equal(r.code, 1);
  deepEqual(
    r.json.scenarios.map((s: { status: string }) => s.status),
    ['passed'],
  );
  deepEqual(r.json.teardown, [{ id: 'host', status: 'failed', reason: 'Issues left' }]);
});

async function planCli(
  argv: string[],
  plan: unknown,
  runner?: string,
  over: { entries?: MapEntry[]; scenarios?: Scenario[]; nodePlatform?: string } = {},
) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    loadMap: () => ({ entries: over.entries ?? map, errors: [] }),
    scenarios: over.scenarios ?? scenarios,
    steps: [],
    host: fakeHostContext,
    nodePlatform: over.nodePlatform ?? 'linux',
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    runner,
    readFile: (path) => {
      if (path !== 'plan.json') throw new Error('ENOENT');
      return typeof plan === 'string' ? plan : JSON.stringify(plan);
    },
  });
  return { code, json: JSON.parse(stdout), stderr };
}

test('--plan runs the plan selection, reports waiting-only scenarios and records the runner', async () => {
  const r = await planCli(
    ['--plan', 'plan.json', ...commit],
    { selection: { all: false, rules: ['R3.1', 'R3.2'] }, waiting: [] },
    'host-1',
  );
  equal(r.code, 0);
  deepEqual(r.json.meta.selection, { all: false, rules: ['R3.1', 'R3.2'], sections: [] });
  equal(r.json.meta.runner, 'host-1');
  deepEqual(
    r.json.scenarios.map((s: { id: string; status: string }) => [s.id, s.status]),
    [['a', 'passed']],
  );

  const w = await planCli(['--plan', 'plan.json', ...commit], {
    selection: { all: true },
    waiting: [
      { id: 'R3.1', issues: ['u1'] },
      { id: 'R3.2', issues: ['u2'] },
    ],
  });
  equal(w.code, 1);
  deepEqual(
    w.json.scenarios.map((s: { id: string; status: string }) => [s.id, s.status]),
    [['a', 'waiting']],
  );
  match(w.json.scenarios[0].reason, /rule R3\.1 is waiting on u1; rule R3\.2 is waiting on u2/);
  equal(w.json.gate.passed, false);
  equal(w.json.meta.runner, null);
});

test('an empty --plan selection runs nothing and exits 0', async () => {
  const r = await planCli(['--plan', 'plan.json', ...commit], { selection: { all: false, rules: [] }, waiting: [] });
  equal(r.code, 0);
  deepEqual(r.json.scenarios, []);
  deepEqual(r.json.provisioning, []);
});

test('--plan is exclusive with other selections and is validated', async () => {
  const cases: [string[], unknown, RegExp][] = [
    [['--plan', 'plan.json', '--all', ...commit], {}, /either --plan or/],
    [['--plan', 'plan.json', '--rule', 'R3.1', ...commit], {}, /either --plan or/],
    [['--plan', 'missing.json', ...commit], {}, /cannot read/],
    [['--plan', 'plan.json', ...commit], 'not json', /cannot read/],
    [['--plan', 'plan.json', ...commit], { selection: { all: false }, waiting: [] }, /selection must be/],
    [['--plan', 'plan.json', ...commit], { selection: { all: true } }, /waiting must be/],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: true, scenarios: { windows: [], linux: [] } }, waiting: [] },
      /selection\.scenarios must be/,
    ],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: false, rules: [], scenarios: { linux: ['a'] } }, waiting: [] },
      /selection\.scenarios must be/,
    ],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: false, rules: [], scenarios: { windows: [], linux: ['a'], macos: [] } }, waiting: [] },
      /selection\.scenarios must be/,
    ],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: false, rules: [], scenarios: { windows: 'b', linux: [] } }, waiting: [] },
      /selection\.scenarios must be/,
    ],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: false, rules: [], scenarios: [] }, waiting: [] },
      /selection\.scenarios must be/,
    ],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: false, rules: ['R9.9'] }, waiting: [] },
      /not in the coverage map/,
    ],
    [
      ['--plan', 'plan.json', ...commit],
      { selection: { all: true }, waiting: [], history: { window: { runs: 1, since: 'x' } } },
      /history must be/,
    ],
  ];
  for (const [argv, plan, expected] of cases) {
    const r = await planCli(argv, plan);
    equal(r.code, 2, JSON.stringify(plan));
    match(r.json.error.messages.join('\n'), expected);
  }
});

test("a --plan failure history reaches the run, which orders the leg's scenarios by it", async () => {
  const entries: MapEntry[] = [{ id: 'R3.1', platforms: ['linux'], scenarios: ['a', 'c'] }];
  const two = [scenario('a', ['R3.1'], ['linux'], passed), scenario('c', ['R3.1'], ['linux'], passed)];
  const r = await planCli(
    ['--plan', 'plan.json', ...commit],
    {
      selection: { all: false, rules: ['R3.1'] },
      waiting: [],
      history: { window: { runs: 5, since: '2026-11-25' }, scenarios: { c: { failures: 2, score: 3 } } },
    },
    undefined,
    { entries, scenarios: two },
  );
  equal(r.code, 0);
  match(r.stderr, /^scenario order: by failure history \(5 runs since 2026-11-25\): c a; moved: c 1 earlier/m);
  match(r.stderr, /scenario c\n(.|\n)*scenario a\n/);
  // Results keep registry order.
  deepEqual(
    r.json.scenarios.map((s: { id: string }) => s.id),
    ['a', 'c'],
  );
});

test('a --plan scenario restriction runs only the listed scenarios on this platform, with coverage from the whole selection', async () => {
  const entries: MapEntry[] = [
    { id: 'R3.1', platforms: ['linux'], scenarios: ['a', 'c'] },
    { id: 'R3.2', platforms: ['linux', 'windows'], scenarios: ['a', 'b'] },
    { id: 'R5.13', platforms: ['windows'], scenarios: ['b'] },
  ];
  const three = [
    scenario('a', ['R3.1', 'R3.2'], ['linux'], passed),
    scenarioB,
    scenario('c', ['R3.1'], ['linux'], passed),
  ];
  const plan = {
    selection: { all: false, rules: ['R3.1', 'R3.2'], scenarios: { windows: ['b'], linux: ['c'] } },
    waiting: [],
  };
  const r = await planCli(['--plan', 'plan.json', ...commit], plan, undefined, { entries, scenarios: three });
  equal(r.code, 0);
  deepEqual(
    r.json.scenarios.map((s: { id: string }) => s.id),
    ['c'],
  );
  deepEqual(r.json.rulesWithoutScenarioOnPlatform, []);
  deepEqual([r.json.coverage.covered, r.json.coverage.total], [2, 2]);
  deepEqual(r.json.meta.selection, { all: false, rules: ['R3.1', 'R3.2'], sections: [] });

  const none = await planCli(
    ['--plan', 'plan.json', ...commit],
    { ...plan, selection: { ...plan.selection, scenarios: { windows: ['b'], linux: [] } } },
    undefined,
    { entries, scenarios: three },
  );
  equal(none.code, 0);
  deepEqual(none.json.scenarios, []);

  const unrestricted = await planCli(
    ['--plan', 'plan.json', ...commit],
    { selection: { all: false, rules: ['R3.1', 'R3.2'] }, waiting: [] },
    undefined,
    { entries, scenarios: three },
  );
  deepEqual(
    unrestricted.json.scenarios.map((s: { id: string }) => s.id),
    ['a', 'c'],
  );
});

async function budgetCli(argv: string[], startedAt: number) {
  let stdout = '';
  const exits: number[] = [];
  const code = await main(argv, {
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios,
    steps: [],
    host: fakeHostContext,
    nodePlatform: 'linux',
    stdout: (t) => (stdout += t),
    stderr: () => {},
    startedAt,
    exit: (c) => exits.push(c),
  });
  return { code, exits, json: JSON.parse(stdout) };
}

test('--budget-minutes must be an integer above the teardown reserve and is only for execution', async () => {
  for (const [argv, expected] of [
    [
      ['--all', ...commit, '--budget-minutes', '30'],
      /--budget-minutes must be an integer above the teardown reserve of 30/,
    ],
    [['--all', ...commit, '--budget-minutes', '90.5'], /--budget-minutes must be an integer/],
    [['--all', ...commit, '--budget-minutes', 'soon'], /--budget-minutes must be an integer/],
    [['--list', '--budget-minutes', '100'], /--budget-minutes is only for execution/],
  ] as [string[], RegExp][]) {
    const r = await cli(argv);
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), expected);
  }
});

test('the budget counts from the harness start: 220 min by default, or --budget-minutes', async () => {
  const min = 60_000;
  // 189 min after the start the default work limit (190 min) has not passed.
  const early = await budgetCli(['--rule', 'R3.1', ...commit], Date.now() - 189 * min);
  deepEqual([early.code, early.exits, early.json.scenarios[0].status], [0, [], 'passed']);
  // 191 min after the start it has: the scenario is not run.
  const late = await budgetCli(['--rule', 'R3.1', ...commit], Date.now() - 191 * min);
  deepEqual(
    [late.code, late.json.scenarios[0].status, late.json.scenarios[0].reason],
    [1, 'failed', 'not run: harness budget of 190 min ran out'],
  );
  // With 40 min, the work limit is 10 min after the start.
  const given = await budgetCli(['--rule', 'R3.1', ...commit, '--budget-minutes', '40'], Date.now() - 11 * min);
  equal(given.json.scenarios[0].reason, 'not run: harness budget of 10 min ran out');
});

const smoke: Scenario = { ...scenarioA, realAi: true };

async function modeCli(argv: string[], plan?: unknown) {
  let stdout = '';
  const code = await main(argv, {
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios: [smoke, scenarioB],
    steps: [],
    host: fakeHostContext,
    nodePlatform: 'linux',
    stdout: (t) => (stdout += t),
    stderr: () => {},
    readFile: () => JSON.stringify(plan),
  });
  return { code, json: JSON.parse(stdout) };
}

test('--real-ai is only for --all; the plan carries the mode and real AI with a rule selection is invalid', async () => {
  for (const argv of [['--rule', 'R3.1', '--real-ai', ...commit], ['--list', '--section', '3', '--real-ai']]) {
    const r = await modeCli(argv);
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), /--real-ai needs --all/);
  }
  const bad = await modeCli(['--plan', 'plan.json', ...commit], {
    selection: { all: false, rules: ['R3.1'] },
    waiting: [],
    realAi: true,
  });
  equal(bad.code, 2);
  match(bad.json.error.messages.join('\n'), /realAi is only for an --all selection/);
  const odd = await modeCli(['--plan', 'plan.json', ...commit], { selection: { all: true }, waiting: [], realAi: 'yes' });
  match(odd.json.error.messages.join('\n'), /realAi must be true or false/);
});

test('--list shows the mode and the rules not run in it; a real-AI plan runs the real-AI scenarios', async () => {
  const list = await modeCli(['--list']);
  equal(list.json.realAi, false);
  deepEqual(list.json.rules, ['R3.2', 'R5.13', 'R5.14']);
  deepEqual(
    list.json.notInMode.map((r: { id: string }) => r.id),
    ['R3.1'],
  );
  deepEqual(
    list.json.scenarios.map((s: { id: string }) => s.id),
    ['b'],
  );

  const scripted = await modeCli(['--plan', 'plan.json', ...commit], { selection: { all: true }, waiting: [] });
  equal(scripted.json.meta.realAi, false);
  deepEqual(
    scripted.json.scenarios.map((s: { id: string }) => s.id),
    [],
  );
  match(scripted.json.gate.reasons.join('\n'), /1 real-AI smoke rule is not run without real AI/);

  const real = await modeCli(['--plan', 'plan.json', ...commit], { selection: { all: true }, waiting: [], realAi: true });
  equal(real.json.meta.realAi, true);
  deepEqual(
    real.json.scenarios.map((s: { id: string }) => s.id),
    ['a'],
  );
  deepEqual(real.json.notInMode, []);
});

/**
 * Runs an execution with fake files and an injectable signal. Scenario `a` passes, or with
 * `signals` sends them through the registered handler and then waits for the run-wide abort.
 */
async function signalCli(argv: string[], signals?: string[], sampling = false) {
  let stdout = '';
  let stderr = '';
  const ops: string[] = [];
  const disk = new Map<string, string>();
  const written: string[] = [];
  const exits: number[] = [];
  let handler: (name: string) => void = () => {};
  const a: Scenario = {
    ...scenarioA,
    run: (ctx) =>
      signals === undefined
        ? Promise.resolve(sampling ? (ctx.sample?.('status-text', 'gh nibfin status', 'raw text'), passed) : passed)
        : new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error));
            for (const s of signals) handler(s);
          }),
  };
  const code = await main(argv, {
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios: [a, scenarioB],
    steps: [step('host', passed)],
    host: fakeHostContext,
    nodePlatform: 'linux',
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    exit: (c) => exits.push(c),
    onSignal: (h) => (handler = h),
    files: {
      write: (path, text) => (ops.push(`write ${path}`), disk.set(path, text)),
      rename: (from, to) => {
        ops.push(`rename ${from} ${to}`);
        disk.set(to, disk.get(from) as string);
        written.push(disk.get(to) as string);
        disk.delete(from);
      },
    },
  });
  return { code, stdout, stderr, ops, disk, exits, written: written.map((w) => JSON.parse(w)) };
}

test('--result writes each checkpoint and the final result by a rename onto the file, and nothing to stdout', async () => {
  const r = await signalCli(['--rule', 'R3.1', ...commit, '--result', 'out/result.json']);
  equal(r.code, 0);
  equal(r.stdout, '');
  // The start line, the order line, then the verdict line scenario a logs when it ends.
  match(r.stderr, /^writing the result to out\/result\.json\nscenario order: registry order \(no failure history in the plan\): a\nscenario a\nscenario a: passed \(\d+s\)\n$/);
  // A checkpoint before the first step and one after scenario a, then the final result; each a write, then a rename.
  equal(r.ops.length, 6);
  for (let i = 0; i < r.ops.length; i += 2) {
    equal(r.ops[i], 'write out/result.json.tmp');
    equal(r.ops[i + 1], 'rename out/result.json.tmp out/result.json');
  }
  deepEqual(
    r.written.map((w) => [w.interrupted?.reason ?? null, w.scenarios.length]),
    [
      ['the run did not reach its end', 0],
      ['the run did not reach its end', 1],
      [null, 1],
    ],
  );
  deepEqual([...r.disk.keys()], ['out/result.json']);
  equal('interrupted' in JSON.parse(r.disk.get('out/result.json') as string), false);
  deepEqual(r.exits, []);
});

test('--result carries the samples a scenario recorded, in the checkpoint after it and in the final write', async () => {
  const r = await signalCli(['--rule', 'R3.1', ...commit, '--result', 'out/result.json'], undefined, true);
  equal(r.code, 0);
  const expected = [{ name: 'status-text', source: 'gh nibfin status', text: 'raw text' }];
  equal(r.written[0].scenarios.length, 0);
  deepEqual(r.written[1].scenarios[0].samples, expected);
  deepEqual(r.written[2].scenarios[0].samples, expected);
  deepEqual(JSON.parse(r.disk.get('out/result.json') as string).scenarios[0].samples, expected);
});

test('a signal interrupts the run: the interrupted result is written, to the --result file or stdout, and the exit code is 1', async () => {
  const file = await signalCli(['--rule', 'R3.1', ...commit, '--result', 'result.json'], ['SIGTERM']);
  equal(file.code, 1);
  deepEqual(file.exits, [1]);
  equal(file.stdout, '');
  match(file.stderr, /SIGTERM: interrupting the run\n/);
  const last = JSON.parse(file.disk.get('result.json') as string);
  deepEqual(last.interrupted, {
    reason: 'interrupted by SIGTERM',
    notRun: { provisioning: [], scenarios: ['a'], teardown: [] },
  });
  deepEqual(last.scenarios, []);

  const out = await signalCli(['--rule', 'R3.1', ...commit], ['SIGINT']);
  equal(out.code, 1);
  deepEqual(out.ops, []);
  equal(JSON.parse(out.stdout).interrupted.reason, 'interrupted by SIGINT');

  // A second signal exits at once, before the run settles.
  const twice = await signalCli(['--rule', 'R3.1', ...commit], ['SIGINT', 'SIGTERM']);
  deepEqual(twice.exits, [1, 1]);
  match(twice.stderr, /SIGTERM again: exiting now/);
});

test('--result is only for execution', async () => {
  for (const argv of [['--list', '--result', 'r.json'], ['--uncovered', '--result', 'r.json']]) {
    const r = await cli(argv);
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), /--result is only for execution/);
  }
});
