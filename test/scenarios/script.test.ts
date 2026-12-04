// The fixtures' nibfin-script blocks (Proposal R8.26): the format nibfin-core documents, and
// the known results each fixture asks for.
import { deepEqual, equal, match, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { DECISION_OPTIONS, decisionBody } from '../../scenarios/dashboard/decision.ts';
import { invalidConfigBody } from '../../scenarios/dashboard/resolution.ts';
import { FIXTURE_E_BODY } from '../../scenarios/dashboard/updates.ts';
import { IMAGE_SWITCH_BODY } from '../../scenarios/management/image-switch.ts';
import { TASK_BODY } from '../../scenarios/lib/files.ts';
import { scriptBlock, withScript } from '../../scenarios/lib/script.ts';

/** The one script block of a body, parsed; fails unless there is exactly one. */
function scriptOf(body: string): Record<string, Record<string, unknown>> {
  const blocks = [...body.matchAll(/^```nibfin-script\n([\s\S]*?)\n```$/gm)];
  equal(blocks.length, 1, body);
  equal((body.match(/```/g) ?? []).length, 2, body);
  return JSON.parse(blocks[0]?.[1] ?? '') as Record<string, Record<string, unknown>>;
}

test('scriptBlock fences the JSON with an exact nibfin-script opening line; withScript appends one block', () => {
  equal(
    scriptBlock({ 'shape-author': { delay: 5 } }),
    '```nibfin-script\n{\n  "shape-author": {\n    "delay": 5\n  }\n}\n```',
  );
  const body = withScript('Do it.\n\n', { repair: { fail: 'AGENT_RUN_FAILED' } });
  match(body, /^Do it\.\n\n```nibfin-script\n/);
  deepEqual(scriptOf(body), { repair: { fail: 'AGENT_RUN_FAILED' } });
});

test('scriptBlock refuses a delay outside 0–3600 whole seconds and a backtick', () => {
  for (const delay of [-1, 3601, 1.5])
    throws(() => scriptBlock({ 'shape-author': { delay } }), /not whole seconds from 0 to 3600/);
  throws(() => scriptBlock({ repair: { result: { summary: 'a `b`' } } }), /cannot hold a backtick/);
});

test('image-switch holds Shape for 20 min, past the 10-min upgrade-PR wait and the merge', () => {
  match(IMAGE_SWITCH_BODY, new RegExp(`^${TASK_BODY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  deepEqual(scriptOf(IMAGE_SWITCH_BODY), { 'shape-author': { delay: 1200 } });
});

test('fixture E holds Shape for 8 min, so its Job stays busy through the checks and then ends by itself', () => {
  deepEqual(scriptOf(FIXTURE_E_BODY), { 'shape-author': { delay: 480 } });
});

test('the decision fixtures stop Shape blocked, ask the decision with two options and amend the body without a script', () => {
  const body = decisionBody('round-r1');
  match(body, /How exact halves round .* is an open product decision/);
  const script = scriptOf(body);
  deepEqual(Object.keys(script).sort(), ['repair', 'shape-author', 'shape-choice']);
  const author = script['shape-author']?.result as Record<string, unknown>;
  equal(author.outcome, 'blocked');
  match(String(author.reason), /open product decision/);
  equal(script.repair?.delay, 90);
  const repair = script.repair?.result as { outcome: string; class: string; evidence: string[]; options: unknown[] };
  deepEqual([repair.outcome, repair.class], ['DECIDE', 'E']);
  equal(repair.evidence.length > 0 && repair.evidence.every((e) => typeof e === 'string' && e.length > 0), true);
  deepEqual(repair.options, DECISION_OPTIONS);
  equal(DECISION_OPTIONS.filter((o) => o.recommended).length, 1);
  const choice = script['shape-choice']?.result as Record<string, unknown>;
  deepEqual([choice.outcome, choice.blockedBy, choice.notApplied], ['amend', [], []]);
  match(String(choice.body), /src\/round-r1\.js/);
  equal(String(choice.body).includes('nibfin-script'), false);
});

test('the invalid-config fixture has repair hand the refused Job to a person with a linked next step', () => {
  const script = scriptOf(invalidConfigBody('o/exec'));
  const r = script.repair?.result as { outcome: string; class: string; steps: { text: string; link: string }[] };
  deepEqual([r.outcome, r.class], ['FOLLOW_UP', 'F']);
  deepEqual(
    r.steps.map((s) => s.link),
    ['https://github.com/o/exec/blob/main/.nibfin.json'],
  );
});
