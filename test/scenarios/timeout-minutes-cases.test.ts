import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { configRejections } from '../../scenarios/config-rejections.ts';
import { SETTINGS_FILE } from '../../scenarios/lib/files.ts';
import { ACCEPTED, ACCEPTED_CASES, REJECTIONS, caseOf, isAccepted } from './config-cases.ts';
import { ctxFor, simulate } from './sim.ts';
import type { JobPlan } from './sim.ts';

const REJECTED_NAME = 'verify timeoutMinutes of 0';
const ACCEPTED_NAME = 'verify timeoutMinutes as positive integers';
const REJECTED = REJECTIONS.find((k) => k.name === REJECTED_NAME);
const ACCEPTED_TIMEOUT = ACCEPTED_CASES.find((k) => k.name === ACCEPTED_NAME);

interface Stage {
  workflow?: string;
  run?: string;
  timeoutMinutes?: unknown;
}
const parsed = (k: { files: { path: string; content?: string }[] } | undefined) => {
  const [file] = k?.files ?? [];
  return JSON.parse(file?.content ?? 'null') as { waitForCi?: unknown; verify: Record<string, Stage> };
};
const limits = (k: Parameters<typeof parsed>[0]) => Object.values(parsed(k).verify).map((s) => s.timeoutMinutes);
const positive = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0;

test('timeoutMinutes cases: both write only .nibfin/settings.json, with waitForCi true', () => {
  for (const k of [REJECTED, ACCEPTED_TIMEOUT]) {
    ok(k);
    deepEqual(k.files.map((f) => f.path), [SETTINGS_FILE]);
    equal(parsed(k).waitForCi, true);
  }
});

test('timeoutMinutes cases: every accepted value is a positive integer and the rejected one is not', () => {
  deepEqual(limits(ACCEPTED_TIMEOUT), [1, 30]);
  ok(limits(ACCEPTED_TIMEOUT).every(positive));
  deepEqual(limits(REJECTED), [0]);
  ok(!limits(REJECTED).some(positive));
});

test('timeoutMinutes cases: the rejected file with a positive value is a file of the accepted shape', () => {
  const fixed = parsed(REJECTED);
  const accepted = parsed(ACCEPTED_TIMEOUT);
  (fixed.verify.test as Stage).timeoutMinutes = 1;
  deepEqual(fixed, { waitForCi: true, verify: { test: accepted.verify.test } });
});

test('timeoutMinutes cases: both are judged under R7.15 only and name the file and the key', () => {
  equal(REJECTED?.rule, 'R7.15');
  deepEqual(REJECTED?.names, ['.nibfin/settings.json', 'timeoutMinutes']);
  deepEqual(ACCEPTED_TIMEOUT?.rules, ['R7.15']);
  deepEqual(ACCEPTED_TIMEOUT?.unnamed, ['.nibfin/settings.json', 'timeoutMinutes']);
});

/** A pending comment in Core's format, naming the Job that wrote it (`{job}` becomes its id). */
const pending = (text: string): JobPlan => ({
  labels: ['pending'],
  comments: [`<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n- Run: job {job}\n\n${text}`],
  log: '',
});
const ALL_NAMES = [...new Set(['.nibfin/settings.json', ...REJECTIONS.flatMap((k) => k.names)])].join(', ');

/** Runs the scenario with every case passing except `target`, whose Job leaves `plan`. */
async function runWith(target: string, plan: JobPlan) {
  const sim: ReturnType<typeof simulate> = simulate((_repo, issue) => {
    const name = caseOf(sim, issue);
    if (name === target) return plan;
    return isAccepted(name) ? ACCEPTED : pending(`.nibfin/settings.json ${ALL_NAMES}`);
  });
  return configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
}

const rejectedChecks = [
  'the Issue gets pending',
  'the comment names .nibfin/settings.json, timeoutMinutes',
  'no agent ran',
].map((what) => `R7.15: ${REJECTED_NAME}: ${what}`);
const acceptedChecks = [
  'the Issue does not get pending',
  'no rejection comment names .nibfin/settings.json or timeoutMinutes',
  'the Job went past the configuration check (an agent ran)',
].map((what) => `R7.15: ${ACCEPTED_NAME}: ${what}`);

test('timeoutMinutes cases: the rejected case passes on pending, a comment naming both items and no agent', async () => {
  const text = '.nibfin/settings.json: $.verify.test.timeoutMinutes: expected a positive integer';
  const out = await runWith(REJECTED_NAME, pending(text));
  equal(out.status, 'passed', out.reason);
  for (const check of rejectedChecks) ok(out.reason.includes(check), check);
});

test('timeoutMinutes cases: the rejected case fails when the comment omits timeoutMinutes', async () => {
  const out = await runWith(REJECTED_NAME, pending('.nibfin/settings.json is invalid'));
  equal(out.status, 'failed', out.reason);
  ok(out.reason.includes(`${rejectedChecks[1]} (observed: missing timeoutMinutes; `), out.reason);
});

test('timeoutMinutes cases: the rejected case fails when the Issue gets no pending and an agent ran', async () => {
  const out = await runWith(REJECTED_NAME, ACCEPTED);
  equal(out.status, 'failed', out.reason);
  for (const check of rejectedChecks) ok(out.reason.includes(`${check} (observed: `), check);
});

test('timeoutMinutes cases: the accepted case passes under R7.15, not R7.1, on a published Shape with no pending', async () => {
  const out = await runWith(ACCEPTED_NAME, ACCEPTED);
  equal(out.status, 'passed', out.reason);
  for (const check of acceptedChecks) ok(out.reason.includes(check), check);
  equal(out.reason.includes(`R7.1: ${ACCEPTED_NAME}`), false);
});

test('timeoutMinutes cases: the accepted case fails on a rejection naming timeoutMinutes', async () => {
  const text = '.nibfin/settings.json: $.verify.test.timeoutMinutes: unknown key';
  const out = await runWith(ACCEPTED_NAME, pending(text));
  equal(out.status, 'failed', out.reason);
  ok(out.reason.includes(`${acceptedChecks[0]} (observed: `), out.reason);
  ok(out.reason.includes(`${acceptedChecks[1]} (observed: `), out.reason);
  ok(out.reason.includes('names .nibfin/settings.json, timeoutMinutes: '), out.reason);
});

test('timeoutMinutes cases: the accepted case fails when no agent ran', async () => {
  const out = await runWith(ACCEPTED_NAME, { labels: [], comments: [], log: '' });
  equal(out.status, 'failed', out.reason);
  ok(out.reason.includes(`${acceptedChecks[2]} (observed: `), out.reason);
});
