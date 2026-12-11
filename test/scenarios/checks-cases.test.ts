import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { names } from '../../scenarios/config-rejections.ts';
import { SETTINGS_FILE } from '../../scenarios/lib/files.ts';
import { ACCEPTED_CASES, REJECTIONS } from './config-cases.ts';

const REJECTED = REJECTIONS.find((k) => k.name === 'checks not an array of commands');
const ACCEPTED = ACCEPTED_CASES.find((k) => k.name === 'checks declared as commands');
const parsed = (k: { files: { path: string; content?: string }[] } | undefined) => {
  const [file] = k?.files ?? [];
  return JSON.parse(file?.content ?? 'null') as { checks?: unknown };
};

test('checks cases: both write only .nibfin/settings.json, with nothing but checks', () => {
  for (const k of [REJECTED, ACCEPTED]) {
    ok(k);
    deepEqual(k.files.map((f) => f.path), [SETTINGS_FILE]);
  }
  deepEqual(Object.keys(parsed(REJECTED)), ['checks']);
  deepEqual(Object.keys(parsed(ACCEPTED)), ['checks']);
});

test('checks cases: the accepted case declares a non-empty array of non-empty strings, judged under R7.1 and R7.23', () => {
  const { checks } = parsed(ACCEPTED);
  ok(Array.isArray(checks) && checks.length > 0 && checks.every((c) => typeof c === 'string' && c.length > 0));
  deepEqual(ACCEPTED?.rules, ['R7.1', 'R7.23']);
  deepEqual(ACCEPTED?.unnamed, ['.nibfin/settings.json', 'checks']);
});

test('checks cases: the rejected case is not an array of strings, under R7.23, and names the file and checks', () => {
  const { checks } = parsed(REJECTED);
  ok(!(Array.isArray(checks) && checks.every((c) => typeof c === 'string')));
  equal(REJECTED?.rule, 'R7.23');
  deepEqual(REJECTED?.names, ['.nibfin/settings.json', 'checks']);
});

test("checks cases: names() finds the items in Core's current diagnostics, and not checks inside a longer word", () => {
  for (const problem of ['$.checks: expected a non-empty array of commands', '$.checks[1]: expected a non-empty string']) {
    const text = `.nibfin/settings.json is invalid:\n- ${problem}`;
    for (const item of REJECTED?.names ?? []) ok(names(text, item), `${problem}: ${item}`);
  }
  equal(names('.nibfin/settings.json: rechecks is wrong', 'checks'), false);
});
