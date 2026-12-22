import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  CHECKPOINT_REASON,
  DEFAULT_SCENARIO_LIMIT_MS,
  SAMPLE_CAP,
  detectPlatform,
  run,
  short,
  verdictLine,
} from '../src/run.ts';
import { scenarioGroups } from '../src/order.ts';
import { select } from '../src/select.ts';
import type { MapEntry, Outcome, ProvisioningStep, RunContext, RunTarget, Scenario } from '../src/types.ts';
import { fakeHostContext as host, passed, scenario, step } from './fixtures.ts';

const target: RunTarget = { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false };

function entriesFor(list: Scenario[]): MapEntry[] {
  const rules = [...new Set(list.flatMap((s) => s.rules))].sort();
  return rules.map((id) => ({
    id,
    platforms: ['linux'],
    scenarios: list.filter((s) => s.rules.includes(id)).map((s) => s.id),
  }));
}

async function runAll(list: Scenario[], steps: ProvisioningStep[] = [], entries = entriesFor(list)) {
  const { selected } = select(entries, list, { all: true });
  return run({ selection: { all: true }, selected, steps, target, host, log: () => {}, now: () => new Date(0) });
}

test('detectPlatform maps node platforms', () => {
  deepEqual(['linux', 'darwin', 'win32', 'aix'].map(detectPlatform), ['linux', 'macos', 'windows', undefined]);
});

test('scenario outcomes passed, failed, waiting and thrown are reported with reasons', async () => {
  const r = await runAll([
    scenario('p', ['R1.1'], ['linux'], passed),
    scenario('f', ['R1.2'], ['linux'], { status: 'failed', reason: 'boom' }),
    scenario('w', ['R1.3'], ['linux'], { status: 'waiting', reason: 'spec ahead' }),
    scenario('t', ['R1.4'], ['linux'], new Error('thrown')),
  ]);
  deepEqual(r.scenarios, [
    { id: 'p', rules: ['R1.1'], status: 'passed', reason: 'ok' },
    { id: 'f', rules: ['R1.2'], status: 'failed', reason: 'boom' },
    { id: 'w', rules: ['R1.3'], status: 'waiting', reason: 'spec ahead' },
    { id: 't', rules: ['R1.4'], status: 'failed', reason: 'thrown' },
  ]);
  equal(r.gate?.passed, false);
  equal(r.gate?.reasons.length, 3);
  equal(r.meta.mode, 'all');
  equal(r.meta.ghNibfinCommit, target.ghNibfinCommit);
  equal(r.meta.startedAt, new Date(0).toISOString());
  equal(r.meta.imageDigest, null);
  deepEqual(r.teardown, []);
});

test('a malformed outcome is failed', async () => {
  const bad = {
    id: 'x',
    rules: ['R1.1'],
    platforms: ['linux'],
    run: async () => ({ status: 'ok' }),
  } as unknown as Scenario;
  equal((await runAll([bad])).scenarios[0]?.status, 'failed');
});

test('a scenario result keeps a string causedBy and drops any other; a step result never has one', async () => {
  const cause = { status: 'failed', reason: 'precondition not reached: x', causedBy: 'p' } as Outcome;
  const r = await runAll(
    [
      scenario('p', ['R1.1'], ['linux'], { status: 'failed', reason: 'own' }),
      scenario('c', ['R1.2'], ['linux'], cause, ['one']),
      scenario('n', ['R1.3'], ['linux'], { ...cause, causedBy: 7 } as unknown as Outcome),
    ],
    [step('one', { ...passed, causedBy: 'p' } as Outcome)],
  );
  deepEqual(r.scenarios, [
    { id: 'p', rules: ['R1.1'], status: 'failed', reason: 'own' },
    { id: 'c', rules: ['R1.2'], status: 'failed', reason: 'precondition not reached: x', causedBy: 'p' },
    { id: 'n', rules: ['R1.3'], status: 'failed', reason: 'precondition not reached: x' },
  ]);
  deepEqual(r.provisioning, [{ id: 'one', status: 'passed', reason: 'ok' }]);
});

test('required provisioning runs once, in registry order; failure and waiting propagate', async () => {
  const calls: string[] = [];
  const steps = [
    step('unused', passed, calls),
    step('ok', passed, calls),
    step('broken', new Error('no podman'), calls),
    step('later', { status: 'waiting', reason: 'not released' }, calls),
  ];
  const r = await runAll(
    [
      scenario('a', ['R1.1'], ['linux'], passed, ['later', 'ok']),
      scenario('b', ['R1.2'], ['linux'], passed, ['ok', 'broken', 'later']),
      scenario('c', ['R1.3'], ['linux'], passed, ['ok']),
    ],
    steps,
  );
  deepEqual(calls, ['ok', 'broken', 'later']);
  deepEqual(
    r.provisioning.map((p) => [p.id, p.status]),
    [
      ['ok', 'passed'],
      ['broken', 'failed'],
      ['later', 'waiting'],
    ],
  );
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status, s.reason]),
    [
      ['a', 'waiting', 'provisioning step later is waiting: not released'],
      ['b', 'failed', 'provisioning step broken failed: no podman'],
      ['c', 'passed', 'ok'],
    ],
  );
});

test('only scenarios for this platform run; rules without one are listed', async () => {
  const list = [scenario('w', ['R5.13'], ['windows'], passed), scenario('l', ['R5.15'], ['linux'], passed)];
  const entries: MapEntry[] = [
    { id: 'R5.13', platforms: ['windows'], scenarios: ['w'] },
    { id: 'R5.15', platforms: ['linux'], scenarios: ['l'] },
  ];
  const r = await runAll(list, [], entries);
  deepEqual(
    r.scenarios.map((s) => s.id),
    ['l'],
  );
  deepEqual(r.rulesWithoutScenarioOnPlatform, ['R5.13']);
  deepEqual(r.gate, { passed: true, reasons: [] });
});

test('the gate fails below 100% coverage', async () => {
  const entries: MapEntry[] = [
    { id: 'R1.1', platforms: ['linux'], scenarios: ['p'] },
    { id: 'R1.2', platforms: ['linux', 'macos'], scenarios: [] },
    { id: 'R1.3', notE2e: '設計原則' },
  ];
  const r = await runAll([scenario('p', ['R1.1'], ['linux'], passed)], [], entries);
  equal(r.gate?.passed, false);
  deepEqual(r.gate?.reasons, ['coverage is 50% (1/2); a release needs 100%']);
});

test('a selection run has no gate', async () => {
  const list = [scenario('p', ['R1.1'], ['linux'], passed)];
  const entries = entriesFor(list);
  const selection = { all: false as const, rules: ['R1.1'], sections: [] };
  const { selected } = select(entries, list, selection);
  const r = await run({ selection, selected, steps: [], target, host, log: () => {} });
  equal(r.gate, undefined);
  equal(r.meta.mode, 'select');
});

test('requires is transitive; a step behind a failed or waiting prerequisite does not run and reports it', async () => {
  const calls: string[] = [];
  const steps = [
    step('base', new Error('no podman'), calls),
    step('pending', { status: 'waiting', reason: 'not released' }, calls),
    step('login', passed, calls, { requires: ['base'] }),
    step('top', passed, calls, { requires: ['login', 'pending'] }),
  ];
  const r = await runAll([scenario('a', ['R1.1'], ['linux'], passed, ['top'])], steps);
  deepEqual(calls, ['base', 'pending']);
  deepEqual(
    r.provisioning.map((p) => [p.id, p.status, p.reason]),
    [
      ['base', 'failed', 'no podman'],
      ['pending', 'waiting', 'not released'],
      ['login', 'failed', 'provisioning step base failed: no podman'],
      ['top', 'failed', 'provisioning step login failed: provisioning step base failed: no podman'],
    ],
  );
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status]),
    [['a', 'failed']],
  );
});

test('teardowns of the steps that ran run in reverse order after the scenarios, also after failures', async () => {
  const calls: string[] = [];
  const down = (id: string, outcome: Outcome | Error) => async () => {
    calls.push(`down:${id}`);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const steps = [
    step('one', passed, calls, { teardown: down('one', passed) }),
    step('two', { status: 'failed', reason: 'half done', facts: { imageDigest: 'sha256:' + 'f'.repeat(64) } }, calls, {
      teardown: down('two', new Error('left a runner')),
    }),
    step('three', passed, calls, { requires: ['two'], teardown: down('three', passed) }),
    step('unused', passed, calls, { teardown: down('unused', passed) }),
  ];
  const s = {
    ...scenario('a', ['R1.1'], ['linux'], passed, ['one', 'three']),
    run: async () => (calls.push('scenario'), passed),
  };
  const r = await runAll([s], steps);
  deepEqual(calls, ['one', 'two', 'down:two', 'down:one']);
  deepEqual(r.teardown, [
    { id: 'two', status: 'failed', reason: 'left a runner' },
    { id: 'one', status: 'passed', reason: 'ok' },
  ]);
  equal(r.meta.imageDigest, 'sha256:' + 'f'.repeat(64));
  deepEqual(r.provisioning[1]?.facts, { imageDigest: 'sha256:' + 'f'.repeat(64) });
  equal(r.gate?.passed, false);
  equal(
    r.gate?.reasons.some((x) => x === 'teardown two failed: left a runner'),
    true,
  );
});

test('scenarios get the facts of the steps that ran', async () => {
  let seen: unknown;
  const s = {
    ...scenario('a', ['R1.1'], ['linux'], passed, ['one']),
    run: async (ctx: RunContext) => ((seen = ctx.facts('one')), passed),
  };
  await runAll([s], [step('one', { ...passed, facts: { n: 1 } })]);
  deepEqual(seen, { n: 1 });
});

test('deferred cleanups run after each scenario in reverse order, also when it throws; a hanging or throwing one is bounded and logged', async () => {
  const order: string[] = [];
  const logs: string[] = [];
  const mk = (id: string, body: (ctx: RunContext) => Promise<Outcome>): Scenario => ({
    id,
    rules: ['R1.1'],
    platforms: ['linux'],
    run: body,
  });
  const list = [
    mk('a', async (ctx) => {
      ctx.defer(async () => order.push('a1'));
      ctx.defer(async () => order.push('a2'));
      throw new Error('scenario a broke');
    }),
    mk('b', async (ctx) => {
      order.push('b-run');
      ctx.defer(() => new Promise(() => {}));
      ctx.defer(async () => {
        throw new Error('cleanup broke');
      });
      return passed;
    }),
    mk('c', async () => (order.push('c-run'), passed)),
  ];
  const { selected } = select([{ id: 'R1.1', platforms: ['linux'], scenarios: ['a', 'b', 'c'] }], list, { all: true });
  const r = await run({
    selection: { all: true },
    selected,
    steps: [],
    target,
    host,
    log: (m) => logs.push(m),
    cleanupTimeoutMs: 20,
  });
  deepEqual(order, ['a2', 'a1', 'b-run', 'c-run']);
  deepEqual(
    r.scenarios.map((s) => s.status),
    ['failed', 'passed', 'passed'],
  );
  deepEqual(
    logs.filter((l) => l.startsWith('cleanup')),
    ['cleanup of scenario b: cleanup broke', 'cleanup of scenario b: did not finish within 20 ms'],
  );
});

test('children a scenario starts are stopped when it ends', async () => {
  const started: { stops: number }[] = [];
  const counting = {
    ...host,
    start: () => {
      const c = {
        stops: 0,
        output: () => '',
        waitFor: async () => [] as unknown as RegExpExecArray,
        stop: async () => (c.stops++, { code: 0, stdout: '', stderr: '' }),
      };
      started.push(c);
      return c;
    },
  };
  const s: Scenario = {
    id: 's',
    rules: ['R1.1'],
    platforms: ['linux'],
    run: async (ctx) => (ctx.start(['podman', 'events']), passed),
  };
  const { selected } = select([{ id: 'R1.1', platforms: ['linux'], scenarios: ['s'] }], [s], { all: true });
  await run({ selection: { all: true }, selected, steps: [], target, host: counting, log: () => {} });
  deepEqual(
    started.map((c) => c.stops),
    [1],
  );
});

/** A scenario that records when it starts and ends; it ends after a short delay. */
function timed(id: string, concurrent: boolean, events: string[], outcome: Outcome | Error = passed): Scenario {
  return {
    id,
    rules: [`R1.${id.charCodeAt(0)}`],
    platforms: ['linux'],
    concurrent,
    run: async () => {
      events.push(`start ${id}`);
      await new Promise((r) => setTimeout(r, 5));
      events.push(`end ${id}`);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
}

test('consecutive concurrent scenarios overlap; others run alone; results keep registry order', async () => {
  const events: string[] = [];
  const r = await runAll([
    timed('a', false, events),
    timed('b', true, events),
    timed('c', true, events),
    timed('d', true, events, new Error('group member broke')),
    timed('e', false, events),
  ]);
  deepEqual(events.slice(0, 2), ['start a', 'end a']);
  deepEqual(events.slice(2, 5), ['start b', 'start c', 'start d']);
  deepEqual(events.slice(-2), ['start e', 'end e']);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status]),
    [
      ['a', 'passed'],
      ['b', 'passed'],
      ['c', 'passed'],
      ['d', 'failed'],
      ['e', 'passed'],
    ],
  );
  equal(r.scenarios[3]?.reason, 'group member broke');
});

test('a non-concurrent scenario between concurrent ones splits them into two groups', () => {
  const s = (id: string, concurrent?: boolean) => ({ ...scenario(id, ['R1.1'], ['linux'], passed), concurrent });
  deepEqual(
    scenarioGroups([s('a', true), s('b'), s('c', true), s('d', true), s('e', false)]).map((g) => g.map((x) => x.id)),
    [['a'], ['b'], ['c', 'd'], ['e']],
  );
});

test('each concurrent scenario runs only its own deferred cleanups, when it ends', async () => {
  const order: string[] = [];
  const mk = (id: string, ms: number): Scenario => ({
    id,
    rules: [`R1.${id.charCodeAt(0)}`],
    platforms: ['linux'],
    concurrent: true,
    run: async (ctx) => {
      ctx.defer(async () => order.push(`cleanup ${id}`));
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${id}`);
      return passed;
    },
  });
  await runAll([mk('a', 1), mk('b', 30)]);
  deepEqual(order, ['end a', 'cleanup a', 'end b', 'cleanup b']);
});

test('a scenario whose selected rules are all waiting is reported waiting and not run; its steps do not run', async () => {
  const calls: string[] = [];
  const list = [
    { ...scenario('w', ['R1.1'], ['linux'], passed, ['only-w']), run: async () => (calls.push('w'), passed) },
    { ...scenario('m', ['R1.1', 'R1.2'], ['linux'], passed, ['shared']), run: async () => (calls.push('m'), passed) },
  ];
  const steps = [step('only-w', passed, calls), step('shared', passed, calls)];
  const entries = entriesFor(list);
  const { selected } = select(entries, list, { all: true });
  const waiting = [{ id: 'R1.1', issues: ['https://github.com/taco3064/nibfin-core/issues/9'] }];
  const r = await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: () => {},
    waiting,
    runner: 'GitHub Actions 7',
  });
  deepEqual(calls, ['shared', 'm']);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status, s.reason]),
    [
      ['w', 'waiting', 'not run: rule R1.1 is waiting on https://github.com/taco3064/nibfin-core/issues/9'],
      ['m', 'passed', 'ok'],
    ],
  );
  equal(r.scenarios[0]?.blockedBy, undefined);
  equal(r.meta.runner, 'GitHub Actions 7');
  equal(r.gate?.passed, false);
});

test('a waiting rule outside the selection does not hold back a scenario', async () => {
  const list = [scenario('m', ['R1.1', 'R1.2'], ['linux'], passed)];
  const selection = { all: false as const, rules: ['R1.2'], sections: [] };
  const { selected } = select(entriesFor(list), list, selection);
  const r = await run({
    selection,
    selected,
    steps: [],
    target,
    host,
    log: () => {},
    waiting: [{ id: 'R1.1', issues: ['u'] }],
  });
  deepEqual(
    r.scenarios.map((s) => s.status),
    ['passed'],
  );
  equal(r.meta.runner, null);
});

test('blocked steps and scenarios name the step that blocked them', async () => {
  const steps = [
    step('base', new Error('no podman')),
    step('login', passed, undefined, { requires: ['base'] }),
    step('later', { status: 'waiting', reason: 'x' }),
  ];
  const r = await runAll(
    [scenario('a', ['R1.1'], ['linux'], passed, ['login']), scenario('b', ['R1.2'], ['linux'], passed, ['later'])],
    steps,
  );
  deepEqual(
    r.provisioning.map((p) => [p.id, p.blockedBy]),
    [
      ['base', undefined],
      ['login', 'base'],
      ['later', undefined],
    ],
  );
  deepEqual(
    r.scenarios.map((s) => [s.id, s.blockedBy]),
    [
      ['a', 'login'],
      ['b', 'later'],
    ],
  );
});

test('a waiting scenario among concurrent ones is not run; the others still start together and order is kept', async () => {
  const events: string[] = [];
  const list = [timed('a', true, events), timed('b', true, events), timed('c', true, events)];
  const { selected } = select(entriesFor(list), list, { all: true });
  const waiting = [{ id: 'R1.98', issues: ['u'] }];
  const r = await run({ selection: { all: true }, selected, steps: [], target, host, log: () => {}, waiting });
  deepEqual(events.slice(0, 2), ['start a', 'start c']);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status]),
    [
      ['a', 'passed'],
      ['b', 'waiting'],
      ['c', 'passed'],
    ],
  );
});

test('upcoming lists the scenarios still to start: all for a step, the later groups for a scenario, none for a teardown', async () => {
  const seen: Record<string, string[]> = {};
  const probe = (id: string, concurrent = false): Scenario => ({
    id,
    rules: ['R1.1'],
    platforms: ['linux'],
    concurrent,
    requires: ['s'],
    run: async (ctx) => ((seen[id] = ctx.upcoming()), passed),
  });
  const steps: ProvisioningStep[] = [
    {
      id: 's',
      run: async (ctx) => ((seen.step = ctx.upcoming()), passed),
      teardown: async (ctx) => ((seen.teardown = ctx.upcoming()), passed),
    },
  ];
  await runAll([probe('a'), probe('b', true), probe('c', true), probe('d')], steps);
  deepEqual(seen, { step: ['a', 'b', 'c', 'd'], a: ['b', 'c', 'd'], b: ['d'], c: ['d'], d: [], teardown: [] });
});

// ---- the harness budget (Issue #334) ----

/** Work limit at 500 ms, final limit at 2 s, 100 ms to settle: room for timers that fire late on a loaded host. */
const BUDGET = { budgetMs: 2000, teardownReserveMs: 1500, settleMs: 100 };
const never = () => new Promise<never>(() => {});

async function runBudget(list: Scenario[], steps: ProvisioningStep[], logs: string[] = []) {
  const { selected } = select(entriesFor(list), list, { all: true });
  let limits = 0;
  const start = Date.now();
  const r = await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: (m) => logs.push(m),
    ...BUDGET,
    budgetStart: start,
    onLimit: () => limits++,
  });
  return { r, limits, took: Date.now() - start, start };
}

test('steps get the work limit as workEndsAt, a scenario the earlier of that and its own time limit, and teardown none', async () => {
  const seen: Record<string, number | undefined> = {};
  const probe: Scenario = {
    id: 'probe',
    rules: ['R1.1'],
    platforms: ['linux'],
    requires: ['host'],
    run: async (ctx) => ((seen.scenario = ctx.workEndsAt), passed),
  };
  const host: ProvisioningStep = {
    id: 'host',
    run: async (ctx) => ((seen.step = ctx.workEndsAt), passed),
    teardown: async (ctx) => ((seen.teardown = ctx.workEndsAt), passed),
  };
  const { r, start } = await runBudget([probe], [host]);
  equal(r.scenarios[0]?.status, 'passed');
  const workEndsAt = start + BUDGET.budgetMs - BUDGET.teardownReserveMs;
  // The default scenario limit (75 min) is far beyond this budget, so the work limit is the nearer one.
  deepEqual(seen, { step: workEndsAt, scenario: workEndsAt, teardown: undefined });

  // A scenario whose own time limit comes before the work limit gets its own limit.
  const own = { at: 0, ends: NaN };
  const short: Scenario = {
    ...probe,
    limitMs: 300,
    run: async (ctx) => ((own.at = Date.now()), (own.ends = ctx.workEndsAt ?? NaN), passed),
  };
  const second = await runBudget([short], [host]);
  equal(second.r.scenarios[0]?.status, 'passed');
  ok(own.ends < second.start + BUDGET.budgetMs - BUDGET.teardownReserveMs, `scenario limit ${own.ends} not before the work limit`);
  ok(own.ends > own.at && own.ends <= own.at + 300, `scenario limit ${own.ends} not its start plus 300 ms (ran at ${own.at})`);

  // Without a budget a step has no limit, and a scenario only its own time limit.
  const unbounded: Record<string, number | undefined> = {};
  let ranAt = 0;
  await runAll(
    [{ ...probe, run: async (ctx) => ((ranAt = Date.now()), (unbounded.scenario = ctx.workEndsAt), passed) }],
    [{ ...host, run: async (ctx) => ((unbounded.step = ctx.workEndsAt), passed) }],
  );
  equal(unbounded.step, undefined);
  const ends = unbounded.scenario ?? NaN;
  ok(ends > ranAt && ends <= ranAt + DEFAULT_SCENARIO_LIMIT_MS, `scenario limit ${ends} not its start plus the default limit`);
});

test('a provisioning step cut off by the budget fails; its dependants are blocked by it, later work is not run, and teardown runs', async () => {
  const calls: string[] = [];
  const steps: ProvisioningStep[] = [
    { id: 'stuck', run: never, teardown: async () => (calls.push('down:stuck'), passed) },
    step('later', passed, calls),
  ];
  const { r, limits } = await runBudget(
    [scenario('a', ['R1.1'], ['linux'], passed, ['stuck']), scenario('b', ['R1.2'], ['linux'], passed, ['later'])],
    steps,
  );
  deepEqual(r.provisioning, [
    { id: 'stuck', status: 'failed', reason: 'harness budget of 0.01 min ran out during this step' },
    { id: 'later', status: 'failed', reason: 'not run: harness budget of 0.01 min ran out' },
  ]);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status, s.blockedBy]),
    [
      ['a', 'failed', 'stuck'],
      ['b', 'failed', 'later'],
    ],
  );
  deepEqual(calls, ['down:stuck']);
  deepEqual(r.teardown, [{ id: 'stuck', status: 'passed', reason: 'ok' }]);
  equal(limits, 1);
});

test('a scenario cut off by the budget fails, later scenarios are not run, and its finally runs before teardown', async () => {
  const calls: string[] = [];
  let signalled: AbortSignal | undefined;
  const stuck: Scenario = {
    id: 'stuck',
    rules: ['R1.1'],
    platforms: ['linux'],
    requires: ['host'],
    run: (ctx) =>
      new Promise((_resolve, reject) => {
        signalled = ctx.signal;
        ctx.signal.addEventListener('abort', () =>
          setTimeout(() => (calls.push('finally'), reject(ctx.signal.reason as Error)), 10),
        );
      }),
  };
  const steps = [
    step('host', passed, calls, {
      teardown: async (ctx: RunContext) => (calls.push(`down:host aborted=${String(ctx.signal.aborted)}`), passed),
    }),
  ];
  const { r } = await runBudget([stuck, scenario('later', ['R1.2'], ['linux'], passed)], steps);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status, s.reason]),
    [
      ['stuck', 'failed', 'harness budget of 0.01 min ran out during this scenario'],
      ['later', 'failed', 'not run: harness budget of 0.01 min ran out'],
    ],
  );
  equal(signalled?.aborted, true);
  deepEqual(calls, ['host', 'finally', 'down:host aborted=false']);
  equal(r.gate?.passed, false);
});

test('a scenario that ignores the abort is logged after the settle time and teardown still starts', async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  const ignoring: Scenario = { id: 'deaf', rules: ['R1.1'], platforms: ['linux'], requires: ['host'], run: never };
  const steps = [step('host', passed, calls, { teardown: async () => (calls.push('down:host'), passed) })];
  const { r } = await runBudget([ignoring], steps, logs);
  equal(r.scenarios[0]?.status, 'failed');
  deepEqual(calls, ['host', 'down:host']);
  equal(
    logs.some((l) => /scenario deaf did not settle within 0 s after the budget ran out/.test(l)),
    true,
    logs.join('\n'),
  );
});

test('every scenario of a concurrent group cut off by the budget gets the budget reason', async () => {
  // 'aware' rejects as soon as the signal aborts, which may be before its own timer fires.
  const aware = (ctx: RunContext) =>
    new Promise<Outcome>((_res, reject) =>
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error)),
    );
  const c = (id: string, out: Outcome | 'never' | 'aware'): Scenario => ({
    id,
    rules: [`R1.${id.length}`],
    platforms: ['linux'],
    concurrent: true,
    run: out === 'never' ? never : out === 'aware' ? aware : async () => out,
  });
  const { r } = await runBudget([c('x', passed), c('yy', 'never'), c('zzz', 'aware'), c('wwww', 'never')], []);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status, s.reason]),
    [
      ['x', 'passed', 'ok'],
      ['yy', 'failed', 'harness budget of 0.01 min ran out during this scenario'],
      ['zzz', 'failed', 'harness budget of 0.01 min ran out during this scenario'],
      ['wwww', 'failed', 'harness budget of 0.01 min ran out during this scenario'],
    ],
  );
});

test('a teardown step still running at the final limit fails, the ones after it are not run, and the result comes by the final limit', async () => {
  const calls: string[] = [];
  const steps = [
    step('first', passed, calls, { teardown: async () => (calls.push('down:first'), passed) }),
    step('second', passed, calls, { teardown: never }),
  ];
  const { r, limits, took } = await runBudget([scenario('a', ['R1.1'], ['linux'], passed, ['first', 'second'])], steps);
  deepEqual(r.teardown, [
    { id: 'second', status: 'failed', reason: "did not finish before the harness's final limit of 0.03 min" },
    { id: 'first', status: 'failed', reason: "not run: the harness's final limit of 0.03 min ran out" },
  ]);
  deepEqual(calls, ['first', 'second']);
  equal(limits, 1);
  equal(took < 3000, true, `took ${took} ms`);
  equal(r.scenarios[0]?.status, 'passed');
});

test('without a budget the work limit bounds nothing and the run-wide signal never aborts', async () => {
  let aborted: boolean | undefined;
  const s: Scenario = {
    id: 'a',
    rules: ['R1.1'],
    platforms: ['linux'],
    run: async (ctx) => (await new Promise((res) => setTimeout(res, 20)), (aborted = ctx.signal.aborted), passed),
  };
  const r = await runAll([s]);
  equal(r.scenarios[0]?.status, 'passed');
  equal(aborted, false);
});

// ---- each scenario's own time limit ----

const ISO = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';

async function runLimited(list: Scenario[], options: { budget?: boolean; logs?: string[] } = {}) {
  const { selected } = select(entriesFor(list), list, { all: true });
  let limits = 0;
  const r = await run({
    selection: { all: true },
    selected,
    steps: [],
    target,
    host,
    log: (m) => options.logs?.push(m),
    settleMs: 50,
    ...(options.budget ? { ...BUDGET, budgetStart: Date.now() } : {}),
    onLimit: () => limits++,
  });
  return { r, limits };
}

test('a scenario that never settles fails at its own time limit with its last log line; its cleanups run and the next scenario still runs', async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  let signalled: AbortSignal | undefined;
  const stalled: Scenario = {
    id: 'stalled',
    rules: ['R1.1'],
    platforms: ['linux'],
    limitMs: 200,
    run: (ctx) => {
      signalled = ctx.signal;
      ctx.defer(async () => void calls.push('cleanup:stalled'));
      ctx.log('waiting for the fixture');
      return never();
    },
  };
  const later: Scenario = {
    ...scenario('later', ['R1.2'], ['linux'], passed),
    run: async (ctx) => (calls.push(`later aborted=${String(ctx.signal.aborted)}`), passed),
  };
  const { r, limits } = await runLimited([stalled, later], { logs });
  const [first, second] = r.scenarios;
  equal(first?.status, 'failed');
  const reason = new RegExp(
    `^time limit of [\\d.]+ min ran out during this scenario; its last log line, at ${ISO}, was: "waiting for the fixture"\\. ` +
      'The last line shows where it stopped; if its normal run needs longer, raise its limitMs\\.$',
  );
  equal(reason.test(first?.reason ?? ''), true, first?.reason);
  deepEqual([second?.id, second?.status, second?.reason], ['later', 'passed', 'ok']);
  equal(signalled?.aborted, true);
  equal((signalled?.reason as Error).message, 'time limit of 0 min ran out');
  deepEqual(calls, ['cleanup:stalled', 'later aborted=false']);
  equal(limits, 1);
  equal(
    logs.some((l) => /^time limit of .* ran out during scenario stalled$/.test(l)),
    true,
    logs.join('\n'),
  );
  equal(logs.some((l) => /scenario stalled did not settle within 0 s after its time limit ran out/.test(l)), true);
});

test('a scenario that logged nothing before its time limit says so with its start time; a long line is truncated', async () => {
  const silent: Scenario = { id: 'silent', rules: ['R1.1'], platforms: ['linux'], limitMs: 100, run: never };
  const chatty: Scenario = {
    id: 'chatty',
    rules: ['R1.2'],
    platforms: ['linux'],
    limitMs: 100,
    run: (ctx) => (ctx.log('x'.repeat(1000)), never()),
  };
  const { r } = await runLimited([silent, chatty]);
  equal(new RegExp(`; it logged nothing since it started at ${ISO}\\. `).test(r.scenarios[0]?.reason ?? ''), true);
  const quoted = /was: "(x+)…"/.exec(r.scenarios[1]?.reason ?? '');
  equal(quoted?.[1]?.length, 300, r.scenarios[1]?.reason);
});

test('the time-limit reason quotes the line where the scenario stopped, not lines it logs while it unwinds', async () => {
  const unwinding: Scenario = {
    id: 'unwinding',
    rules: ['R1.1'],
    platforms: ['linux'],
    limitMs: 100,
    run: (ctx) =>
      new Promise((_resolve, reject) => {
        ctx.log('stopped here');
        ctx.signal.addEventListener('abort', () => {
          ctx.log('read failed while unwinding');
          reject(ctx.signal.reason as Error);
        });
      }),
  };
  const { r, limits } = await runLimited([unwinding]);
  const reason = r.scenarios[0]?.reason ?? '';
  equal(/was: "stopped here"/.test(reason), true, reason);
  equal(reason.includes('unwinding'), false, reason);
  // It settled within the settle time, so the caller need not be told to exit early.
  equal(limits, 0);
});

test('a scenario cut off at its own time limit does not abort its concurrent neighbour', async () => {
  let neighbourAborted: boolean | undefined;
  const stalled: Scenario = {
    id: 'stalled',
    rules: ['R1.1'],
    platforms: ['linux'],
    concurrent: true,
    limitMs: 100,
    run: (ctx) => (ctx.log('stuck here'), never()),
  };
  const neighbour: Scenario = {
    id: 'neighbour',
    rules: ['R1.2'],
    platforms: ['linux'],
    concurrent: true,
    run: async (ctx) => {
      // Outlasts the stalled scenario's limit and settle time.
      await new Promise((res) => setTimeout(res, 400));
      neighbourAborted = ctx.signal.aborted;
      ctx.log('neighbour done');
      return passed;
    },
  };
  const { r } = await runLimited([stalled, neighbour]);
  equal(r.scenarios[0]?.status, 'failed');
  equal(/was: "stuck here"/.test(r.scenarios[0]?.reason ?? ''), true, r.scenarios[0]?.reason);
  deepEqual([r.scenarios[1]?.status, r.scenarios[1]?.reason], ['passed', 'ok']);
  equal(neighbourAborted, false);
});

test('when the run-wide work limit comes before a scenario time limit, the budget reason and not-run reporting apply', async () => {
  const stuck: Scenario = { id: 'stuck', rules: ['R1.1'], platforms: ['linux'], limitMs: 60_000, run: never };
  const { r } = await runLimited([stuck, scenario('later', ['R1.2'], ['linux'], passed)], { budget: true });
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status, s.reason]),
    [
      ['stuck', 'failed', 'harness budget of 0.01 min ran out during this scenario'],
      ['later', 'failed', 'not run: harness budget of 0.01 min ran out'],
    ],
  );
});

test('without real AI the real-AI scenarios do not run; their rules are not in mode, not without a scenario, and still covered', async () => {
  const smoke: Scenario = { ...scenario('ai', ['R1.1', 'R1.2'], ['linux'], passed), realAi: true };
  const plain = scenario('s', ['R1.2'], ['linux'], passed);
  const list = [smoke, plain];
  const { selected } = select(entriesFor(list), list, { all: true });
  const r = await run({ selection: { all: true }, selected, steps: [], target, host, log: () => {} });
  equal(r.meta.realAi, false);
  deepEqual(
    r.scenarios.map((s) => s.id),
    ['s'],
  );
  deepEqual(
    r.notInMode.map((n) => n.id),
    ['R1.1'],
  );
  deepEqual(r.rulesWithoutScenarioOnPlatform, []);
  equal(r.coverage.covered, r.coverage.total);
  deepEqual(r.gate, {
    passed: false,
    reasons: ['1 real-AI smoke rule is not run without real AI; a release needs a full run with real AI (R8.16, R8.27)'],
  });

  const real = select(entriesFor(list), list, { all: true }, { realAi: true }).selected;
  const rr = await run({
    selection: { all: true },
    selected: real,
    steps: [],
    target: { ...target, realAi: true },
    host,
    log: () => {},
  });
  equal(rr.meta.realAi, true);
  deepEqual(rr.gate, { passed: true, reasons: [] });
});

test('an interrupt keeps what finished, lists the rest as not run, runs no teardown and settles without waiting for cut-off work', async () => {
  const calls: string[] = [];
  const interrupt = new AbortController();
  let cut: AbortSignal | undefined;
  const c = (id: string, run: Scenario['run']): Scenario => ({
    id,
    rules: ['R1.2'],
    platforms: ['linux'],
    requires: ['host'],
    concurrent: true,
    run,
  });
  const list: Scenario[] = [
    scenario('p', ['R1.1'], ['linux'], passed, ['host']),
    c('cx', async () => ({ status: 'failed', reason: 'boom' })),
    // Interrupted while it runs, after its neighbour finished; it never settles. Its short own limit
    // only ends the timer that would otherwise keep the test process alive.
    {
      ...c('cy', async (ctx) => {
        cut = ctx.signal;
        await new Promise((resolve) => setTimeout(resolve, 5));
        interrupt.abort(new Error('interrupted by SIGTERM'));
        return never();
      }),
      limitMs: 50,
    },
    { ...scenario('later', ['R1.3'], ['linux'], passed), run: async () => (calls.push('later'), passed) },
    scenario('w', ['R1.4'], ['linux'], passed),
  ];
  const steps = [step('host', passed, calls, { teardown: async () => (calls.push('down:host'), passed) })];
  const { selected } = select(entriesFor(list), list, { all: true });
  const partials: string[] = [];
  const logs: string[] = [];
  const r = await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: (m) => logs.push(m),
    now: () => new Date(0),
    waiting: [{ id: 'R1.4', issues: ['u'] }],
    interrupt: interrupt.signal,
    onProgress: (p) => partials.push(p.scenarios.map((s) => s.id).join(',')),
  });
  deepEqual(r.provisioning, [{ id: 'host', status: 'passed', reason: 'ok' }]);
  deepEqual(
    r.scenarios.map((s) => [s.id, s.status]),
    [
      ['p', 'passed'],
      ['cx', 'failed'],
      ['w', 'waiting'],
    ],
  );
  deepEqual(r.interrupted, {
    reason: 'interrupted by SIGTERM',
    notRun: { provisioning: [], scenarios: ['cy', 'later'], teardown: ['host'] },
  });
  deepEqual(r.teardown, []);
  equal(cut?.aborted, true);
  equal((cut?.reason as Error).message, 'interrupted by SIGTERM');
  equal(r.gate?.passed, false);
  equal(r.gate?.reasons[0], 'run interrupted: interrupted by SIGTERM; 2 scenarios not run');
  ok(logs.includes('run interrupted: interrupted by SIGTERM'));
  // Nothing after the interrupt is reported, and the work it cut off starts no later scenario or teardown.
  const count = partials.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  equal(partials.length, count);
  deepEqual(calls, ['host']);
});

test('checkpoints grow as work finishes and list the rest as not run; the final result is not interrupted', async () => {
  const list = [scenario('a', ['R1.1'], ['linux'], passed, ['host']), scenario('b', ['R1.2'], ['linux'], passed)];
  const steps = [step('host', passed, undefined, { teardown: async () => passed })];
  const { selected } = select(entriesFor(list), list, { all: false, rules: ['R1.1', 'R1.2'], sections: [] });
  const partials: ReturnType<typeof JSON.parse>[] = [];
  const r = await run({
    selection: { all: false, rules: ['R1.1', 'R1.2'], sections: [] },
    selected,
    steps,
    target,
    host,
    log: () => {},
    onProgress: (p) => partials.push(JSON.parse(JSON.stringify(p))),
  });
  deepEqual(
    partials.map((p) => [
      p.provisioning.length,
      p.scenarios.length,
      p.teardown.length,
      p.interrupted.reason,
      p.interrupted.notRun,
      p.gate,
    ]),
    [
      [0, 0, 0, CHECKPOINT_REASON, { provisioning: ['host'], scenarios: ['a', 'b'], teardown: ['host'] }, undefined],
      [1, 0, 0, CHECKPOINT_REASON, { provisioning: [], scenarios: ['a', 'b'], teardown: ['host'] }, undefined],
      [1, 1, 0, CHECKPOINT_REASON, { provisioning: [], scenarios: ['b'], teardown: ['host'] }, undefined],
      [1, 2, 0, CHECKPOINT_REASON, { provisioning: [], scenarios: [], teardown: ['host'] }, undefined],
      [1, 2, 1, CHECKPOINT_REASON, { provisioning: [], scenarios: [], teardown: [] }, undefined],
    ],
  );
  equal(r.interrupted, undefined);
  equal('interrupted' in r, false);
  deepEqual(
    r.scenarios.map((s) => s.status),
    ['passed', 'passed'],
  );
});

test('an interrupt that came before the run starts nothing and lists everything as not run', async () => {
  const calls: string[] = [];
  const interrupt = new AbortController();
  interrupt.abort(new Error('interrupted by SIGINT'));
  const list = [{ ...scenario('a', ['R1.1'], ['linux'], passed, ['host']), run: async () => (calls.push('a'), passed) }];
  const { selected } = select(entriesFor(list), list, { all: true });
  const r = await run({
    selection: { all: true },
    selected,
    steps: [step('host', passed, calls, { teardown: async () => (calls.push('down'), passed) })],
    target,
    host,
    log: () => {},
    interrupt: interrupt.signal,
  });
  deepEqual(r.interrupted, {
    reason: 'interrupted by SIGINT',
    notRun: { provisioning: ['host'], scenarios: ['a'], teardown: ['host'] },
  });
  deepEqual([r.provisioning, r.scenarios, r.teardown], [[], [], []]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  deepEqual(calls, []);
});

// ---- the verdict line each recorded item logs when it ends ----

/** Runs everything and returns the result with every log line. */
async function runLogged(list: Scenario[], steps: ProvisioningStep[] = []) {
  const { selected } = select(entriesFor(list), list, { all: true });
  const logs: string[] = [];
  const r = await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: (m) => logs.push(m),
    now: () => new Date(0),
  });
  return { r, logs };
}

const DURATION = '\\(\\d+(?:h\\d{2})?(?:m\\d{2})?s\\)';

/** The one log line that matches `pattern`, failing when there is none or more than one. */
function only(logs: string[], pattern: RegExp): string {
  const hits = logs.filter((l) => pattern.test(l));
  equal(hits.length, 1, `lines matching ${pattern}: ${JSON.stringify(logs)}`);
  return hits[0] as string;
}

test('short writes whole seconds, minutes and hours and never goes below zero', () => {
  deepEqual(
    [0, -5, 400, 12_000, 252_000, 3_600_000, 3_723_000].map(short),
    ['0s', '0s', '0s', '12s', '4m12s', '1h00m00s', '1h02m03s'],
  );
});

test('provisioning steps log passed, failed and not reached verdicts; an unneeded step logs none', async () => {
  const steps = [
    step('good', passed),
    step('bad', { status: 'failed', reason: 'no runner' }),
    step('behind', passed, undefined, { requires: ['bad'] }),
    step('unused', passed),
  ];
  const { logs } = await runLogged([scenario('a', ['R1.1'], ['linux'], passed, ['good', 'behind'])], steps);
  match(only(logs, /^provisioning good:/), new RegExp(`^provisioning good: passed ${DURATION}$`));
  match(only(logs, /^provisioning bad:/), new RegExp(`^provisioning bad: failed ${DURATION}: no runner$`));
  equal(only(logs, /^provisioning behind:/), 'provisioning behind: not reached: provisioning step bad failed: no runner');
  equal(
    logs.some((l) => l.startsWith('provisioning unused')),
    false,
  );
  // A blocked scenario is not reached either.
  equal(
    only(logs, /^scenario a:/),
    'scenario a: not reached: provisioning step behind failed: provisioning step bad failed: no runner',
  );
});

test('scenarios of a concurrent group each log their verdict, in any order; waiting scenarios known up front log none', async () => {
  const c = (id: string, outcome: Outcome | Error): Scenario => ({
    ...scenario(id, ['R1.1'], ['linux'], outcome),
    concurrent: true,
  });
  const list = [c('ok', passed), c('bad', { status: 'failed', reason: 'R9.3: no edge' }), c('slow', new Error('thrown'))];
  const { r, logs } = await runLogged(list);
  match(only(logs, /^scenario ok:/), new RegExp(`^scenario ok: passed ${DURATION}$`));
  match(only(logs, /^scenario bad:/), new RegExp(`^scenario bad: failed ${DURATION}: R9\\.3: no edge$`));
  match(only(logs, /^scenario slow:/), new RegExp(`^scenario slow: failed ${DURATION}: thrown$`));
  equal(r.scenarios.length, 3);

  const { selected } = select(entriesFor([c('w', passed)]), [c('w', passed)], { all: true });
  const waitLogs: string[] = [];
  await run({
    selection: { all: true },
    selected,
    steps: [],
    target,
    host,
    log: (m) => waitLogs.push(m),
    now: () => new Date(0),
    waiting: [{ id: 'R1.1', issues: ['u'] }],
  });
  equal(
    waitLogs.some((l) => l.startsWith('scenario w')),
    false,
  );
});

test('a scenario not run because the budget ran out logs not reached with the budget reason and no duration', async () => {
  const logs: string[] = [];
  const stuck: Scenario = { id: 'stuck', rules: ['R1.1'], platforms: ['linux'], run: never };
  await runBudget([stuck, scenario('later', ['R1.2'], ['linux'], passed)], [], logs);
  match(only(logs, /^scenario stuck:/), new RegExp(`^scenario stuck: failed ${DURATION}: harness budget of 0\\.01 min ran out during this scenario$`));
  equal(only(logs, /^scenario later:/), 'scenario later: not reached: not run: harness budget of 0.01 min ran out');
});

test('teardowns log their verdict, also the ones cut or not run at the final limit', async () => {
  const { logs } = await runLogged(
    [scenario('a', ['R1.1'], ['linux'], passed, ['one', 'two'])],
    [
      step('one', passed, undefined, { teardown: async () => passed }),
      step('two', passed, undefined, { teardown: async () => ({ status: 'failed', reason: 'left a runner' }) }),
    ],
  );
  match(only(logs, /^teardown one:/), new RegExp(`^teardown one: passed ${DURATION}$`));
  match(only(logs, /^teardown two:/), new RegExp(`^teardown two: failed ${DURATION}: left a runner$`));

  const limited: string[] = [];
  await runBudget(
    [scenario('a', ['R1.1'], ['linux'], passed, ['first', 'second'])],
    [
      step('first', passed, undefined, { teardown: async () => passed }),
      step('second', passed, undefined, { teardown: never }),
    ],
    limited,
  );
  match(
    only(limited, /^teardown second:/),
    new RegExp(`^teardown second: failed ${DURATION}: did not finish before the harness's final limit of 0\\.03 min$`),
  );
  equal(
    only(limited, /^teardown first:/),
    "teardown first: not reached: not run: the harness's final limit of 0.03 min ran out",
  );
});

test('a verdict quotes only the first line of its reason, masked, then cut at 200 characters', async () => {
  const token = 'ghp_' + 'A'.repeat(36);
  const long = 'x'.repeat(250);
  const { r, logs } = await runLogged([
    scenario('multi', ['R1.1'], ['linux'], { status: 'failed', reason: 'first line\nsecond line\r\nthird' }),
    scenario('long', ['R1.2'], ['linux'], { status: 'failed', reason: long }),
    scenario('secret', ['R1.3'], ['linux'], {
      status: 'failed',
      reason: `token ${token} at https://x.test/run#proof=abc123 then ${'y'.repeat(190)}`,
    }),
  ]);
  match(only(logs, /^scenario multi:/), new RegExp(`^scenario multi: failed ${DURATION}: first line$`));
  const cut = only(logs, /^scenario long:/);
  ok(cut.endsWith(`: ${'x'.repeat(200)}…`), cut);
  const masked = only(logs, /^scenario secret:/);
  equal(masked.includes(token), false);
  equal(masked.includes('abc123'), false);
  ok(masked.includes('token <token> at https://x.test/run#proof=<hidden> then '), masked);
  // Masked before the cut: the 200 characters come from the masked text.
  ok(masked.endsWith('…'), masked);
  // The result keeps the reasons exactly as before; the verdict line is only in the log.
  deepEqual(
    r.scenarios.map((s) => s.reason),
    ['first line\nsecond line\r\nthird', long, `token ${token} at https://x.test/run#proof=abc123 then ${'y'.repeat(190)}`],
  );
});

test('verdictLine has no reason for passed, no duration when not reached, and no empty reason', () => {
  equal(verdictLine('scenario', 'a', { status: 'failed', reason: '' }), 'scenario a: not reached');
  equal(verdictLine('scenario', 'a', passed), 'scenario a: not reached');
  match(verdictLine('scenario', 'a', { status: 'waiting', reason: 'spec ahead' }, Date.now()), /^scenario a: waiting \(0s\): spec ahead$/);
  match(verdictLine('teardown', 't', passed, Date.now() - 252_000), /^teardown t: passed \(4m1[23]s\)$/);
});

test('work that finishes or is skipped after an interruption logs no verdict', async () => {
  const interrupt = new AbortController();
  const list = [scenario('a', ['R1.1'], ['linux'], passed, ['host']), scenario('b', ['R1.2'], ['linux'], passed)];
  const steps: ProvisioningStep[] = [
    {
      id: 'host',
      run: async () => {
        interrupt.abort(new Error('interrupted by SIGTERM'));
        await new Promise((resolve) => setTimeout(resolve, 5));
        return passed;
      },
    },
  ];
  const { selected } = select(entriesFor(list), list, { all: true });
  const logs: string[] = [];
  await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: (m) => logs.push(m),
    now: () => new Date(0),
    interrupt: interrupt.signal,
  });
  // Let the cut-off body unwind: the step finishes and the scenarios become not run.
  await new Promise((resolve) => setTimeout(resolve, 30));
  deepEqual(logs, ['provisioning host', 'run interrupted: interrupted by SIGTERM']);
});

test('a failure history orders the scenarios, upcoming() follows that order, and results keep registry order', async () => {
  const seen: string[] = [];
  const upcoming: Record<string, string[]> = {};
  const mk = (id: string, rule: string, order?: Scenario['order']): Scenario => ({
    id,
    rules: [rule],
    platforms: ['linux'],
    ...(order ? { order } : {}),
    run: async (ctx) => {
      seen.push(id);
      upcoming[id] = ctx.upcoming();
      return passed;
    },
  });
  const list = [mk('a', 'R1.1'), mk('b', 'R1.2'), mk('c', 'R1.3', { after: ['b'] }), mk('d', 'R1.4')];
  const { selected } = select(entriesFor(list), list, { all: true });
  const logs: string[] = [];
  const r = await run({
    selection: { all: true },
    selected,
    steps: [],
    target,
    host,
    log: (m) => logs.push(m),
    now: () => new Date(0),
    history: {
      window: { runs: 8, since: '2026-11-20' },
      scenarios: { c: { failures: 4, score: 6 }, d: { failures: 1, score: 1 }, gone: { failures: 9, score: 99 } },
    },
  });
  deepEqual(seen, ['b', 'c', 'd', 'a']);
  deepEqual(upcoming, { b: ['c', 'd', 'a'], c: ['d', 'a'], d: ['a'], a: [] });
  deepEqual(
    r.scenarios.map((s) => s.id),
    ['a', 'b', 'c', 'd'],
  );
  equal(logs.filter((l) => l.startsWith('scenario order:')).length, 1);
  equal(logs[0], [
    'scenario order: by failure history (8 runs since 2026-11-20): b c d a; moved: ',
    'b 1 earlier (no history, ahead of c), c 1 earlier (4 recent failures, score 6), ',
    'd 1 earlier (1 recent failures, score 1), a 3 later (no history)',
  ].join(''));
  equal(logs[1], 'scenario b');
});

test('without a history, or with a failed read, the leg runs registry order and logs why, after provisioning', async () => {
  const list = [scenario('a', ['R1.1'], ['linux'], passed, ['host']), scenario('b', ['R1.2'], ['linux'], passed)];
  const { selected } = select(entriesFor(list), list, { all: true });
  const go = async (history?: Parameters<typeof run>[0]['history']) => {
    const logs: string[] = [];
    await run({
      selection: { all: true },
      selected,
      steps: [step('host', passed)],
      target,
      host,
      log: (m) => logs.push(m),
      now: () => new Date(0),
      ...(history ? { history } : {}),
    });
    return logs;
  };
  const none = await go();
  deepEqual(none.slice(0, 4), [
    'provisioning host',
    'provisioning host: passed (0s)',
    'scenario order: registry order (no failure history in the plan): a b',
    'scenario a',
  ]);
  const failed = await go({ reason: `GitHub said 502\nsecond line ${'x'.repeat(300)}` });
  equal(failed[2], 'scenario order: registry order (the failure history could not be read: GitHub said 502): a b');
  const long = await go({ reason: 'y'.repeat(300) });
  equal(long[2], `scenario order: registry order (the failure history could not be read: ${'y'.repeat(200)}…): a b`);
  const still = await go({ window: { runs: 3, since: 's' }, scenarios: { a: { failures: 2, score: 2 } } });
  equal(still[2], 'scenario order: by failure history (3 runs since s), no scenario moved: a b');
});

test('a leg with no scenario to run logs no order line', async () => {
  const logs: string[] = [];
  const { selected } = select([], [], { all: true });
  await run({ selection: { all: true }, selected, steps: [], target, host, log: (m) => logs.push(m), now: () => new Date(0) });
  deepEqual(logs, []);
});

// --- samples ---------------------------------------------------------------------------------

const withRun = (id: string, body: (ctx: RunContext) => Promise<Outcome>, limitMs?: number): Scenario => ({
  id,
  rules: ['R1.1'],
  platforms: ['linux'],
  ...(limitMs === undefined ? {} : { limitMs }),
  run: body,
});

test('samples a scenario keeps come with its result, one copy per name, in order', async () => {
  const r = await runAll([
    withRun('s', async (ctx) => {
      ctx.sample?.('a', 'cmd a', 'first');
      ctx.sample?.('b', 'cmd b', 'text b');
      ctx.sample?.('a', 'cmd a again', 'second');
      return passed;
    }),
    scenario('n', ['R1.2'], ['linux'], passed),
  ]);
  deepEqual(r.scenarios[0]?.samples, [
    { name: 'a', source: 'cmd a again', text: 'second' },
    { name: 'b', source: 'cmd b', text: 'text b' },
  ]);
  equal('samples' in (r.scenarios[1] ?? {}), false);
});

test('samples hide tokens, proof fragments and exact secret values in text and source', async () => {
  const secret = 'hunter2-secret-value';
  const s = withRun('s', async (ctx) => {
    ctx.sample?.('x', `from ${secret}`, `token ghp_${'a'.repeat(36)} and ${secret} and http://127.0.0.1:1/#proof=abc123def`);
    return passed;
  });
  const sel = select(entriesFor([s]), [s], { all: true }).selected;
  const r = await run({
    selection: { all: true },
    selected: sel,
    steps: [],
    target,
    host: { ...host, secretValues: () => [secret] },
    log: () => {},
    now: () => new Date(0),
  });
  const kept = r.scenarios[0]?.samples?.[0];
  ok(kept);
  ok(!JSON.stringify(kept).includes(secret));
  ok(!kept.text.includes('ghp_'));
  ok(!kept.text.includes('abc123def'));
});

test('a sample longer than the cap is cut after hiding and marked truncated', async () => {
  const r = await runAll([
    withRun('s', async (ctx) => {
      ctx.sample?.('big', 'cmd', 'x'.repeat(SAMPLE_CAP + 10));
      ctx.sample?.('small', 'cmd', 'x');
      return passed;
    }),
  ]);
  const [big, small] = r.scenarios[0]?.samples ?? [];
  equal(big?.text.length, SAMPLE_CAP);
  equal(big?.truncated, true);
  equal(small && 'truncated' in small, false);
});

test('samples recorded before a throw or a time limit are kept, and later ones are ignored', async () => {
  let late: RunContext | undefined;
  const { r } = await runLimited([
    withRun('t', async (ctx) => {
      ctx.sample?.('a', 'cmd', 'before throw');
      throw new Error('boom');
    }),
    withRun(
      'l',
      async (ctx) => {
        ctx.sample?.('a', 'cmd', 'before cut');
        late = ctx;
        await new Promise(() => {});
        return passed;
      },
      100,
    ),
  ]);
  deepEqual(r.scenarios[0]?.samples, [{ name: 'a', source: 'cmd', text: 'before throw' }]);
  equal(r.scenarios[0]?.status, 'failed');
  equal(r.scenarios[0]?.reason, 'boom');
  equal(r.scenarios[1]?.status, 'failed');
  late?.sample?.('after', 'cmd', 'too late');
  deepEqual(r.scenarios[1]?.samples, [{ name: 'a', source: 'cmd', text: 'before cut' }]);
});

test('a failure while recording drops the sample and leaves the outcome unchanged', async () => {
  const sel = (() => {
    const s = withRun('s', async (ctx) => {
      ctx.sample?.('bad', 'cmd', 5 as unknown as string);
      ctx.sample?.('good', 'cmd', 'fine');
      return { status: 'failed', reason: 'own reason' };
    });
    return { s, selected: select(entriesFor([s]), [s], { all: true }).selected };
  })();
  const logs: string[] = [];
  const r = await run({
    selection: { all: true },
    selected: sel.selected,
    steps: [],
    target,
    host: { ...host, secretValues: () => [] },
    log: (m) => logs.push(m),
    now: () => new Date(0),
  });
  equal(r.scenarios[0]?.status, 'failed');
  equal(r.scenarios[0]?.reason, 'own reason');
  deepEqual(r.scenarios[0]?.samples, [{ name: 'good', source: 'cmd', text: 'fine' }]);
  ok(logs.some((l) => l.startsWith('sample bad dropped')));

  const throwing = withRun('t', async (ctx) => {
    ctx.sample?.('a', 'cmd', 'text');
    return passed;
  });
  const r2 = await run({
    selection: { all: true },
    selected: select(entriesFor([throwing]), [throwing], { all: true }).selected,
    steps: [],
    target,
    host: {
      ...host,
      secretValues: () => {
        throw new Error('no secrets');
      },
    },
    log: () => {},
    now: () => new Date(0),
  });
  equal(r2.scenarios[0]?.status, 'passed');
  equal('samples' in (r2.scenarios[0] ?? {}), false);
});
