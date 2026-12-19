import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { configRejections } from '../../scenarios/config-rejections.ts';
import { Checks as AnalysisChecks } from '../../scenarios/lib/analysis.ts';
import { Check, outcomeOf, precondition } from '../../scenarios/lib/check.ts';
import { Checks } from '../../scenarios/lib/checks.ts';
import { failedRules } from '../../scenarios/lib/failed-rules.ts';
import { withAccepted } from './config-cases.ts';
import { ctxFor, simulate, until } from './sim.ts';

test('the failing rules are listed only when every failure is one rule', () => {
  deepEqual(failedRules(['R1.1', 'R1.2', 'R1.1']), { failedRules: ['R1.1', 'R1.2'] });
  for (const rules of [[], [undefined], ['R1.1', undefined], ['run state'], ['R1.1, R1.2']])
    deepEqual(failedRules(rules), {}, JSON.stringify(rules));
});

test('Check: product verdicts list their rules; anything not judged leaves the field out', async () => {
  const judged = new Check();
  judged.that(false, 'R1.1', 'x');
  judged.fail('R1.2', 'y');
  deepEqual(judged.outcome('s'), { status: 'failed', reason: 'R1.1: x; R1.2: y', failedRules: ['R1.1', 'R1.2'] });
  equal('failedRules' in outcomeOf(judged, ['z'], 's'), false);
  equal('failedRules' in precondition('z'), false);

  const additions: ((c: Check) => unknown)[] = [
    (c) => c.that(false, 'R1.2', 'read failed', true),
    (c) => c.unjudged('R1.2', 'timed out'),
    (c) => c.part('R1.2', async () => Promise.reject(new Error('boom'))),
    (c) => c.problems.push('R1.2: pushed directly'),
    (c) => c.fail('R1.2, R1.3', 'two rules'),
    // The same text recorded as a verdict and as not judged counts as not judged.
    (c) => c.unjudged('R1.1', 'x'),
  ];
  for (const add of additions) {
    const c = new Check();
    c.fail('R1.1', 'x');
    await add(c);
    const out = c.outcome('s');
    equal(out.status, 'failed');
    equal('failedRules' in out, false, out.reason);
  }
});

test('Checks: a check that was not judged leaves the failing rules out', () => {
  const c = new Checks();
  c.hold('R1.1', 'x', false);
  deepEqual(c.outcome().failedRules, ['R1.1']);
  c.hold('R1.2', 'y', false, '', true);
  equal('failedRules' in c.outcome(), false);
});

test('analysis Checks: verdicts list their rules; a run state or a situation that did not happen does not', () => {
  const judged = new AnalysisChecks();
  judged.check('R1.1', false, 'x');
  judged.none('R1.2', ['y']);
  deepEqual(judged.outcome('s').failedRules, ['R1.1', 'R1.2']);
  for (const add of [
    (c: AnalysisChecks) => c.notExercised('R1.2', 'n'),
    (c: AnalysisChecks) => c.runState('slow'),
  ]) {
    const c = new AnalysisChecks();
    c.fail('R1.1', 'x');
    add(c);
    equal('failedRules' in c.outcome('s'), false);
  }
});

test('config-rejections: a judged failing case names its rule; a case that was not judged names none', async () => {
  const bad = { labels: ['pending'], comments: ['<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n- Run: job {job}\n\nx'], log: '' };
  const judged = withAccepted(() => bad, { runners: 2 });
  const out = await configRejections(() => judged.kit).run({ ...ctxFor(), start: judged.start });
  equal(out.status, 'failed');
  ok((out as { failedRules?: string[] }).failedRules?.includes('R7.7'), out.reason);

  const held = simulate(() => ({ ...bad, hold: new Promise<void>(() => {}) }), { runners: 2 });
  const running = configRejections(() => held.kit).run({ ...ctxFor(), start: held.start });
  await until(() => held.timeline.some((e) => e.startsWith('start ')), 'a started Job');
  held.abort();
  const cut = await running;
  equal(cut.status, 'failed');
  equal('failedRules' in cut, false, cut.reason);
});
