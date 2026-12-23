import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { parseShapeLine } from '../../src/gate/citations.ts';
import { parseCommitRef, parseIssueRef } from '../../src/gate/impact.ts';
import { validateResult } from '../../src/gate/report.ts';
import { DELIVERED_REPOS } from '../../src/host/config.ts';
import { PLATFORMS, STATUSES } from '../../src/types.ts';
import { map, passed, scenario, step } from '../fixtures.ts';

// Fixed seeds and run counts: the same code gives the same result on every run.
const SEED = 20261223;
const params = (numRuns: number) => ({ seed: SEED, numRuns });

const json = fc.jsonValue();
const scenarios = [scenario('a', ['R3.1', 'R3.2'], ['linux'], passed), scenario('b', ['R3.2', 'R5.13'], ['windows'], passed)];
const steps = [step('host', passed), step('nibfin', passed)];
const registry = { entries: map, scenarios, steps };

const pick = (known: string[]) => fc.oneof(fc.constantFrom(...known), fc.string({ maxLength: 4 }), json);
const entry = (ids: string[]) =>
  fc.record(
    {
      id: pick(ids),
      status: fc.oneof(fc.constantFrom(...STATUSES), fc.string({ maxLength: 4 })),
      reason: fc.oneof(fc.string({ maxLength: 6 }), json),
      blockedBy: pick(['host', 'nibfin']),
      causedBy: pick(['a', 'b']),
      failedRules: fc.oneof(fc.array(pick(['R3.1', 'R9.9']), { maxLength: 3 }), json),
      rules: fc.oneof(fc.array(pick(['R3.1', 'R3.2', 'R5.13']), { maxLength: 3 }), json),
    },
    { requiredKeys: ['id', 'status', 'reason'] },
  );
const list = (ids: string[]) => fc.oneof(fc.array(entry(ids), { maxLength: 3 }), json);
const resultFile = fc.record(
  {
    meta: fc.oneof(
      fc.record(
        { platform: fc.oneof(fc.constantFrom(...PLATFORMS), fc.string()), runner: fc.oneof(fc.string(), json), realAi: fc.oneof(fc.boolean(), json) },
        { requiredKeys: ['platform'] },
      ),
      json,
    ),
    provisioning: list(['host', 'nibfin']),
    scenarios: list(['a', 'b']),
    teardown: list(['host', 'nibfin']),
    interrupted: json,
    error: json,
  },
  { requiredKeys: ['meta', 'provisioning', 'scenarios', 'teardown'] },
);

const okEntry = (id: string, withRules: boolean) =>
  fc.record({
    id: fc.constant(id),
    status: fc.constantFrom(...STATUSES),
    reason: fc.string({ maxLength: 6 }),
    ...(withRules ? { rules: fc.subarray(['R3.1', 'R3.2', 'R5.13']) } : {}),
  });
const validResult = fc.record({
  meta: fc.record({ platform: fc.constantFrom(...PLATFORMS), runner: fc.option(fc.string(), { nil: undefined }) }),
  provisioning: fc.tuple(okEntry('host', false), okEntry('nibfin', false)).map((l) => l.slice(0, 2)),
  scenarios: fc.subarray(['a', 'b']).chain((l) => fc.tuple(...l.map((id) => okEntry(id, true)))),
  teardown: fc.constant([]),
});

test('fuzz: validateResult gives a usable result or an error for any text', () => {
  let usable = 0;
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.json(), resultFile.map((r) => JSON.stringify(r)), validResult.map((r) => JSON.stringify(r))), (text) => {
      const result = validateResult('result.json', text, registry);
      if ('error' in result) {
        equal(typeof result.error, 'string');
        return;
      }
      usable++;
      ok((PLATFORMS as readonly string[]).includes(result.platform));
      ok(Array.isArray(result.provisioning) && Array.isArray(result.scenarios) && Array.isArray(result.teardown));
    }),
    params(500),
  );
  ok(usable > 0, 'some generated results must be accepted');
});

const ids = fc.array(fc.stringMatching(/^R[1-9]\d?\.[1-9]\d?$/), { minLength: 1, maxLength: 4 });
const shapeLine = fc.oneof(
  ids.map((l) => `Proposal rules: ${l.join(', ')}`),
  fc.constant('Proposal rules: none'),
  ids.map((l) => `Proposal rules:  ${l.join(',')} `),
  ids.map((l) => `Proposal rules: ${l[0]}-${l[0]}, ${l.join(', ')} extra`),
  fc.string({ maxLength: 20 }).map((s) => `proposal rules: ${s}`),
  fc.string({ maxLength: 20 }),
);
const body = fc.tuple(fc.array(shapeLine, { maxLength: 4 }), fc.constantFrom('\n', '\r\n')).map(([l, eol]) => l.join(eol));

test('fuzz: parseShapeLine gives one of its four states for any body', () => {
  const seen = new Set<string>();
  fc.assert(
    fc.property(fc.oneof(fc.string(), body), (text) => {
      const result = parseShapeLine(text);
      seen.add(result.state);
      ok(['line', 'none', 'missing-line', 'malformed-line'].includes(result.state));
      if (result.state === 'line') {
        ok(result.ids.length > 0);
        equal(new Set(result.ids).size, result.ids.length);
      }
      if (result.state === 'malformed-line') equal(typeof result.text, 'string');
    }),
    params(500),
  );
  deepEqual([...seen].sort(), ['line', 'malformed-line', 'missing-line', 'none']);
});

const repo = fc.oneof(fc.constantFrom(...DELIVERED_REPOS), fc.stringMatching(/^[A-Za-z0-9_.-]{1,6}\/[A-Za-z0-9_.-]{1,6}$/));

test('fuzz: parseIssueRef gives a ref in a delivered repository or an error', () => {
  let parsed = 0;
  const shaped = fc.tuple(repo, fc.oneof(fc.nat(), fc.nat().map((n) => `00${n}`), fc.constant(0))).map(([r, n]) => `${r}#${n}`);
  fc.assert(
    fc.property(fc.oneof(fc.string(), shaped), (text) => {
      const result = parseIssueRef(text);
      if ('error' in result) {
        equal(typeof result.error, 'string');
        return;
      }
      parsed++;
      ok(DELIVERED_REPOS.includes(result.repo));
      ok(Number.isInteger(result.number) && result.number > 0);
    }),
    params(300),
  );
  ok(parsed > 0, 'some generated references must be accepted');
});

test('fuzz: parseCommitRef gives a ref in a delivered repository or an error', () => {
  let parsed = 0;
  const hex = fc.oneof(
    fc.stringMatching(/^[0-9a-f]{40}$/),
    fc.stringMatching(/^[0-9a-f]{0,50}$/),
    fc.stringMatching(/^[0-9A-F]{40}$/),
  );
  const shaped = fc.tuple(repo, hex).map(([r, sha]) => `${r}@${sha}`);
  fc.assert(
    fc.property(fc.oneof(fc.string(), shaped), (text) => {
      const result = parseCommitRef(text);
      if ('error' in result) {
        equal(typeof result.error, 'string');
        return;
      }
      parsed++;
      ok(DELIVERED_REPOS.includes(result.repo));
      ok(/^[0-9a-f]{40}$/.test(result.sha));
    }),
    params(300),
  );
  ok(parsed > 0, 'some generated references must be accepted');
});
