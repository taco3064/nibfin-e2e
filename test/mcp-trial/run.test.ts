// The trial's place in a run: after the last scenario, before the teardown, deciding nothing
// (Proposal R8.48, R8.50).
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/cli.ts';
import type { McpFeedback } from '../../src/mcp-trial/feedback.ts';
import { TRIAL_LIMIT_MS } from '../../src/mcp-trial/trial.ts';
import type { Trial } from '../../src/mcp-trial/trial.ts';
import { QuotaError } from '../../src/quota.ts';
import { run } from '../../src/run.ts';
import type { RunInput, RunResult } from '../../src/run.ts';
import { select } from '../../src/select.ts';
import type { MapEntry, RunContext, RunTarget } from '../../src/types.ts';
import { fakeHostContext as host, map, passed, scenario, scenarios, step } from '../fixtures.ts';

const target: RunTarget = { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: true };
const feedback: McpFeedback = { findings: [], unfinished: [] };

async function runWith(trial: Trial | undefined, extra: Partial<RunInput> = {}, calls: string[] = []) {
  const list = [{ ...scenario('s', ['R1.1'], ['linux'], passed, ['one']), run: async () => (calls.push('scenario'), passed) }];
  const entries: MapEntry[] = [{ id: 'R1.1', platforms: ['linux'], scenarios: ['s'] }];
  const { selected } = select(entries, list, { all: true });
  const steps = [step('one', passed, undefined, { teardown: async () => (calls.push('teardown'), passed) })];
  const checkpoints: RunResult[] = [];
  const logs: string[] = [];
  const r = await run({
    selection: { all: true },
    selected,
    steps,
    target,
    host,
    log: (m) => logs.push(m),
    now: () => new Date(0),
    onProgress: (p) => checkpoints.push(p),
    ...(trial ? { trial } : {}),
    ...extra,
  });
  return { r, calls, checkpoints, logs };
}

/** The result without the feedback: what must not depend on the trial. */
const rest = (r: RunResult) => {
  const copy = { ...r };
  delete copy.mcpFeedback;
  return copy;
};

test('it runs between the last scenario and the teardown, and changes nothing but its key', async () => {
  const calls: string[] = [];
  const cleaned: string[] = [];
  const { r, checkpoints } = await runWith(
    async (ctx) => {
      calls.push('trial');
      ctx.defer(async () => void cleaned.push('cleanup'));
      return feedback;
    },
    {},
    calls,
  );
  deepEqual(calls, ['scenario', 'trial', 'teardown']);
  deepEqual(cleaned, ['cleanup']);
  deepEqual(r.mcpFeedback, feedback);
  deepEqual(checkpoints[0]?.mcpFeedback, { reason: 'the MCP trial had not ended when this result was written' });
  const without = await runWith(undefined);
  equal('mcpFeedback' in without.r, false);
  deepEqual(rest(r), without.r);
  const failing = await runWith(async () => {
    throw new Error('podman broke');
  });
  deepEqual(failing.r.mcpFeedback, { reason: 'podman broke' });
  deepEqual(rest(failing.r), without.r);
  equal(failing.r.gate?.passed, true);
});

test('it is skipped when less than 15 minutes are left before the work limit', async () => {
  let ran = false;
  const { r } = await runWith(async () => ((ran = true), feedback), { budgetMs: 40 * 60_000, teardownReserveMs: 30 * 60_000 });
  equal(ran, false);
  deepEqual(r.mcpFeedback, { reason: 'skipped: less than 15 min was left before the work limit' });
});

test('at its own time limit it is aborted, what arrives afterwards is dropped, and the teardown follows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let signal: AbortSignal | undefined;
  const calls: string[] = [];
  const running = runWith(
    (ctx: RunContext) => {
      signal = ctx.signal;
      calls.push('trial');
      return new Promise<McpFeedback>((resolve) => ctx.signal.addEventListener('abort', () => resolve(feedback)));
    },
    { budgetMs: 220 * 60_000, teardownReserveMs: 30 * 60_000 },
    calls,
  );
  while (!calls.includes('trial')) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(TRIAL_LIMIT_MS);
  const { r } = await running;
  equal(signal?.aborted, true);
  match((r.mcpFeedback as { reason: string }).reason, /^time limit of 12 min ran out/);
  deepEqual(calls, ['scenario', 'trial', 'teardown']);
  equal(r.gate?.passed, true);
});

test('an interruption aborts the trial and records why, without a teardown', async () => {
  const interrupt = new AbortController();
  let aborted = false;
  const interrupted = await runWith(
    (ctx) =>
      new Promise<McpFeedback>((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          resolve(feedback);
        });
        interrupt.abort(new Error('interrupted by SIGTERM'));
      }),
    { interrupt: interrupt.signal },
  );
  equal(aborted, true);
  deepEqual(interrupted.r.mcpFeedback, {
    reason: 'the run was interrupted before the MCP trial ended: interrupted by SIGTERM',
  });
  deepEqual(interrupted.calls, ['scenario']);
});

test('a quota stop aborts the trial, names it and keeps the teardown', async () => {
  const quota = new AbortController();
  const stop = { source: 'staging Worker', where: 'POST /mcp', message: 'm', recovery: 'soon', seenAt: '', during: [], reason: 'quota used up' } as const;
  const { r, calls } = await runWith(
    (ctx) =>
      new Promise<McpFeedback>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(feedback));
        quota.abort(new QuotaError({ ...stop, during: [] }));
      }),
    { quota: quota.signal, settleMs: 100 },
  );
  deepEqual(r.quotaStop?.during, ['MCP trial']);
  deepEqual(r.mcpFeedback, { reason: 'stopped: quota used up' });
  deepEqual(calls, ['scenario', 'teardown']);
});

test('only a full run with real AI on Linux starts it', async () => {
  const started = async (argv: string[], nodePlatform = 'linux') => {
    let ran = false;
    let stdout = '';
    await main([...argv, '--gh-nibfin-commit', 'c'.repeat(40)], {
      loadMap: () => ({ entries: map, errors: [] }),
      scenarios,
      steps: [],
      host,
      nodePlatform,
      stdout: (s) => (stdout += s),
      stderr: () => {},
      trial: async () => ((ran = true), feedback),
    });
    equal(ran, 'mcpFeedback' in (JSON.parse(stdout) as object));
    return ran;
  };
  equal(await started(['--all', '--real-ai']), true);
  equal(await started(['--all', '--real-ai'], 'win32'), false);
  equal(await started(['--all']), false);
  equal(await started(['--rule', 'R3.1']), false);
});
