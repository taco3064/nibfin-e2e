import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { validateMap } from '../src/coverage.ts';
import { parsePlan } from '../src/plan-file.ts';
import { PLATFORMS } from '../src/types.ts';

// Fixed seeds and run counts: the same code gives the same result on every run.
const SEED = 20261223;
const params = (numRuns: number) => ({ seed: SEED, numRuns });

const json = fc.jsonValue();
const ruleId = fc.oneof(
  fc.stringMatching(/^R(0|[1-9]\d{0,2})\.[1-9]\d{0,2}$/),
  fc.stringMatching(/^R?\d{0,3}[.,]?\d{0,3}x?$/),
  json,
);
const names = fc.array(fc.oneof(fc.constantFrom(...PLATFORMS), fc.string()), { maxLength: 5 });
const mapEntry = fc.oneof(
  fc.record({ id: ruleId, notE2e: fc.oneof(fc.string(), fc.constant(''), json) }, { requiredKeys: ['id'] }),
  fc.record(
    { id: ruleId, platforms: fc.oneof(names, json), scenarios: fc.oneof(fc.array(fc.string({ maxLength: 3 })), json), extra: json },
    { requiredKeys: ['id'] },
  ),
  json,
);

test('fuzz: validateMap gives entries or errors for any JSON value', () => {
  fc.assert(
    fc.property(fc.oneof(json, fc.array(json), fc.array(mapEntry, { maxLength: 8 })), (raw) => {
      const { entries, errors } = validateMap(raw);
      ok(Array.isArray(errors) && errors.every((e) => typeof e === 'string'));
      if (errors.length > 0) deepEqual(entries, []);
      else equal(entries, raw);
    }),
    params(300),
  );
});

test('fuzz: validateMap accepts at least some shaped maps', () => {
  const valid = fc.uniqueArray(
    fc.record({
      id: fc.stringMatching(/^R(0|[1-9]\d{0,2})\.[1-9]\d{0,2}$/),
      notE2e: fc.string({ minLength: 1 }).filter((s) => s.trim() !== ''),
    }),
    { selector: (e) => e.id, maxLength: 5 },
  );
  fc.assert(
    fc.property(valid, (raw) => {
      deepEqual(validateMap(raw), { entries: raw, errors: [] });
    }),
    params(100),
  );
});

const strings = fc.array(fc.string({ maxLength: 4 }), { maxLength: 4 });
const selection = fc.oneof(
  fc.constant({ all: true }),
  fc.record({ all: fc.constant(false), rules: strings }),
  fc.record(
    { all: fc.constant(false), rules: strings, scenarios: fc.oneof(fc.record({ windows: strings, linux: strings }), json) },
    { requiredKeys: ['all', 'rules'] },
  ),
  json,
);
const waiting = fc.array(
  fc.oneof(fc.record({ id: fc.string({ maxLength: 4 }), issues: strings }), json),
  { maxLength: 4 },
);
const score = fc.oneof(fc.double(), fc.integer(), fc.constantFrom(-1, 0, 1e308, null));
const history = fc.oneof(
  fc.record({
    window: fc.record({ runs: score, since: fc.oneof(fc.string(), json) }),
    scenarios: fc.dictionary(
      fc.oneof(fc.string({ maxLength: 4 }), fc.constantFrom('__proto__', 'constructor')),
      fc.record({ failures: score, score }),
    ),
  }),
  fc.record({ reason: fc.oneof(fc.string(), json) }),
  json,
);
const plan = fc.record(
  { selection, waiting, realAi: fc.oneof(fc.boolean(), json), history },
  { requiredKeys: ['selection'] },
);

test('fuzz: parsePlan gives a plan or an error for any JSON value and shaped plans', () => {
  let parsed = 0;
  fc.assert(
    fc.property(fc.oneof(json, plan), (raw) => {
      const result = parsePlan(raw);
      if ('error' in result) {
        equal(typeof result.error, 'string');
        return;
      }
      parsed++;
      equal(typeof result.selection.all, 'boolean');
      ok(Array.isArray(result.waiting));
      equal(typeof result.realAi, 'boolean');
    }),
    params(500),
  );
  ok(parsed > 0, 'some generated plans must be accepted');
});
