// The checks and caps of the feedback a result keeps (Proposal R8.48).
import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_FINDINGS, MAX_TEXT, MAX_UNFINISHED, parseFeedback } from '../../src/mcp-trial/feedback.ts';
import type { FeedbackReport } from '../../src/mcp-trial/feedback.ts';

const finding = { tool: 'whoami', problem: 'p', expected: 'e' };

test('the two forms are accepted, an empty list included, and every other value is refused', () => {
  deepEqual(parseFeedback({ findings: [], unfinished: [] }), { findings: [], unfinished: [] });
  deepEqual(parseFeedback({ reason: 'why' }), { reason: 'why' });
  for (const bad of [
    null,
    [],
    'text',
    {},
    { findings: [] },
    { findings: [{ tool: 'a', problem: 'b' }], unfinished: [] },
    { findings: [], unfinished: [{ task: 1, why: 'x' }] },
    { findings: 'none', unfinished: [] },
  ])
    equal(parseFeedback(bad), undefined, JSON.stringify(bad));
});

test('lists and texts are capped, what is cut is counted, and a second read changes nothing', () => {
  const report = parseFeedback({
    findings: Array.from({ length: MAX_FINDINGS + 3 }, () => ({ ...finding, problem: 'x'.repeat(MAX_TEXT * 2), extra: 1 })),
    unfinished: Array.from({ length: MAX_UNFINISHED + 2 }, () => ({ task: 't', why: 'w' })),
  }) as FeedbackReport;
  equal(report.findings.length, MAX_FINDINGS);
  equal(report.unfinished.length, MAX_UNFINISHED);
  equal(report.omitted, 5);
  equal(report.findings[0]?.problem.length, MAX_TEXT);
  equal('extra' in (report.findings[0] as object), false);
  deepEqual(parseFeedback(report), report);
});

test('a text is masked before it is cut', () => {
  const secret = 'S'.repeat(40);
  const text = `${'x'.repeat(MAX_TEXT - 10)}${secret}`;
  const out = parseFeedback({ reason: text }, (t) => t.replaceAll(secret, '<hidden>')) as { reason: string };
  ok(!out.reason.includes('SSS'));
  ok(out.reason.endsWith('<hidden>'));
});
