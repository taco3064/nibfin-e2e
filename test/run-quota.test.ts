// A used-up Cloudflare quota stops the whole run at once: work in flight unwinds, nothing later starts,
// teardown still runs and the result records the stop (Proposal R8.40).
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import { createQuotaWatch } from '../src/quota.ts';
import type { QuotaWatch } from '../src/quota.ts';
import { run } from '../src/run.ts';
import type { RunInput, RunResult } from '../src/run.ts';
import { select } from '../src/select.ts';
import type { MapEntry, ProvisioningStep, RunContext, RunTarget, Scenario } from '../src/types.ts';
import { fakeHostContext as host, map, passed, scenario, scenarioA, step } from './fixtures.ts';

const target: RunTarget = { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false };
const RECOVERY = 'at 2026-12-15T00:00:00Z';
const REASON = `the Cloudflare quota is used up; it recovers ${RECOVERY}`;

const report = (watch: QuotaWatch) =>
  watch.ghNibfin(
    JSON.stringify({ code: 'worker_quota_exceeded', message: `used up; it recovers ${RECOVERY}` }),
    'gh nibfin status',
  );

/** Runs `list` with every scenario's rule selected. */
async function runAll(list: Scenario[], steps: ProvisioningStep[], extra: Partial<RunInput> = {}) {
  const entries: MapEntry[] = list.map((s) => ({ id: s.rules[0] as string, platforms: ['linux'], scenarios: [s.id] }));
  const { selected } = select(entries, list, { all: true });
  const logs: string[] = [];
  const r = await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: (m) => logs.push(m),
    budgetMs: 60_000,
    settleMs: 100,
    ...extra,
  });
  return { r, logs };
}

const outcomes = (list: { id: string; status: string; reason: string }[]) => list.map((s) => [s.id, s.status, s.reason]);

/** Work that reports the quota and then waits for its signal, as a stuck wait would. */
const reportAndWait = (watch: QuotaWatch) => async (ctx: RunContext) => {
  report(watch);
  return new Promise<never>((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)));
};

const withTeardown = (id: string, calls: string[], extra: Partial<ProvisioningStep> = {}) =>
  step(id, passed, undefined, {
    teardown: async () => {
      calls.push(`teardown ${id}`);
      return passed;
    },
    ...extra,
  });

test('a quota report during a provisioning step stops the run, and teardown runs', async () => {
  const watch = createQuotaWatch(() => {});
  const calls: string[] = [];
  const steps = [
    withTeardown('first', calls),
    { ...withTeardown('stuck', calls, { requires: ['first'] }), run: reportAndWait(watch) },
    withTeardown('later', calls, { requires: ['stuck'] }),
  ];
  const { r, logs } = await runAll([scenario('s', ['R1.1'], ['linux'], passed, ['later'])], steps, { quota: watch.signal });
  deepEqual(outcomes(r.provisioning), [
    ['first', 'passed', 'ok'],
    ['stuck', 'failed', `stopped: ${REASON}`],
    ['later', 'failed', `not run: ${REASON}`],
  ]);
  deepEqual(outcomes(r.scenarios), [['s', 'failed', `not run: ${REASON}`]]);
  deepEqual(calls, ['teardown stuck', 'teardown first']);
  deepEqual(r.quotaStop?.during, ['step stuck']);
  equal(r.quotaStop?.recovery, RECOVERY);
  equal(r.quotaStop?.source, 'gh nibfin');
  equal(r.quotaStop?.where, 'gh nibfin status');
  equal('interrupted' in r, false);
  equal(r.gate?.passed, false);
  equal(r.gate?.reasons[0], `stopped: ${REASON} (reported by gh nibfin status); 1 scenario not run`);
  equal(logs.filter((l) => l.startsWith('Cloudflare quota used up (reported by gh nibfin status during step stuck)')).length, 1);
});

test('a quota report in a concurrent group stops all of it, with or without a budget', async () => {
  for (const budgetMs of [60_000, undefined]) {
    const watch = createQuotaWatch(() => {});
    let limited = 0;
    const together = (id: string, rule: string, work: Scenario['run']): Scenario => ({
      ...scenario(id, [rule], ['linux'], passed),
      concurrent: true,
      run: work,
    });
    const list = [
      // The report comes after every scenario of the group started.
      together('reports', 'R1.1', async () => (await Promise.resolve(), report(watch), passed)),
      together('deaf', 'R1.2', () => new Promise(() => {})),
      scenario('later', ['R1.3'], ['linux'], passed),
    ];
    const { r, logs } = await runAll(list, [], { quota: watch.signal, budgetMs, onLimit: () => limited++ });
    deepEqual(outcomes(r.scenarios), [
      ['reports', 'failed', `stopped: ${REASON}`],
      ['deaf', 'failed', `stopped: ${REASON}`],
      ['later', 'failed', `not run: ${REASON}`],
    ]);
    deepEqual(r.quotaStop?.during, ['scenario reports', 'scenario deaf']);
    equal(limited, 1);
    ok(logs.includes('scenario deaf did not settle within 0 s after the quota stop'));
  }
});

test('a quota report first seen during teardown is recorded and skips no teardown', async () => {
  const watch = createQuotaWatch(() => {});
  const calls: string[] = [];
  const steps = [
    withTeardown('one', calls),
    withTeardown('two', calls, {
      teardown: async (ctx) => {
        report(watch);
        equal(ctx.signal.aborted, false);
        calls.push('teardown two');
        return passed;
      },
    }),
  ];
  const { r } = await runAll([scenario('s', ['R1.1'], ['linux'], passed, ['one', 'two'])], steps, { quota: watch.signal });
  deepEqual(calls, ['teardown two', 'teardown one']);
  deepEqual(outcomes(r.scenarios), [['s', 'passed', 'ok']]);
  deepEqual(r.quotaStop?.during, ['teardown two']);
  deepEqual(r.gate?.reasons, [`stopped: ${REASON} (reported by gh nibfin status); 0 scenarios not run`]);
});

test('an interrupt after a quota stop keeps the stop in the interrupted result', async () => {
  const watch = createQuotaWatch(() => {});
  const interrupt = new AbortController();
  const list = [
    {
      ...scenario('s', ['R1.1'], ['linux'], passed),
      run: async () => {
        report(watch);
        interrupt.abort(new Error('interrupted by SIGTERM'));
        return passed;
      },
    },
  ];
  const { r } = await runAll(list, [], { quota: watch.signal, interrupt: interrupt.signal });
  equal(r.interrupted?.reason, 'interrupted by SIGTERM');
  equal(r.quotaStop?.reason, REASON);
});

test('a quota stop is in the checkpoints, and a run without a report has none', async () => {
  const watch = createQuotaWatch(() => {});
  const checkpoints: RunResult[] = [];
  const list = [{ ...scenario('s', ['R1.1'], ['linux'], passed), run: async () => (report(watch), passed) }];
  await runAll(list, [], { quota: watch.signal, onProgress: (p) => checkpoints.push(p) });
  equal(checkpoints.at(-1)?.quotaStop?.reason, REASON);
  const { r } = await runAll([scenario('s', ['R1.1'], ['linux'], passed)], [], { quota: createQuotaWatch(() => {}).signal });
  equal('quotaStop' in r, false);
  equal(r.gate?.passed, true);
});

test('the harness exits 1 after writing a quota-stopped result', async () => {
  const watch = createQuotaWatch(() => {});
  let stdout = '';
  let stderr = '';
  const exits: number[] = [];
  // Every scenario passes, and the report comes in teardown: only the quota stop fails the run.
  const code = await main(['--rule', 'R3.1', '--gh-nibfin-commit', 'c'.repeat(40)], {
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios: [{ ...scenarioA, requires: ['s'] }, scenario('b', ['R3.2', 'R5.13'], ['windows'], passed)],
    steps: [step('s', passed, undefined, { teardown: async () => (report(watch), passed) })],
    host,
    nodePlatform: 'linux',
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    quota: watch.signal,
    exit: (c) => exits.push(c),
  });
  equal(code, 1);
  deepEqual(exits, [1]);
  equal((JSON.parse(stdout) as RunResult).quotaStop?.recovery, RECOVERY);
  match(stderr, /Cloudflare quota used up \(reported by gh nibfin status during teardown s\).*it recovers at 2026-12-15/);
});
