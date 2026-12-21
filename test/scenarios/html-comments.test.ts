import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { decisionOption, nextStepLines } from '../../scenarios/dashboard/checks.ts';
import type { Comment } from '../../scenarios/lib/analysis.ts';
import { withoutHtmlComments } from '../../scenarios/lib/html-comments.ts';
import { parseRecord } from '../../scenarios/lib/resolution.ts';

const comment = (body: string): Comment => ({
  id: 1,
  body,
  created_at: '2026-11-26T10:00:00Z',
  updated_at: '2026-11-26T10:00:00Z',
  user: { login: 'nibfin-bot' },
  html_url: 'https://github.com/o/r/issues/1#issuecomment-1',
});

test('HTML comments are removed and no comment opening is left', () => {
  equal(withoutHtmlComments('<!-- a -->\r\nx\n  y'), '\r\nx\n  y');
  equal(withoutHtmlComments('<!-- a <!-- b --> c'), ' c');
  equal(withoutHtmlComments('<!<!-- x -->-- y -->z'), 'z');
  equal(withoutHtmlComments('<!-- open\n1. A\n2. B'), ' open\n1. A\n2. B');
  equal(withoutHtmlComments('a<!-- one\ntwo\n-->b'), 'ab');
  equal(withoutHtmlComments('<!<!----q'), 'q');
});

// Removing the inner comment joins the outer characters into a new one.
const JOINED = '<!<!-- x -->-- hidden -->';

test('a record, its next steps and a decision number are read past a comment joined by a removal', () => {
  const record = parseRecord(comment(`${JOINED}\n後續建議：\n1. Run it.`));
  equal(record.nextSteps, true);
  deepEqual(record.options, []);
  deepEqual(nextStepLines(`## 後續建議\n${JOINED}\n1. Run it.`), ['Run it.']);
  equal(decisionOption(`${JOINED}2`), 2);
});

test('the options after a comment that never ends are still read', () => {
  const record = parseRecord(comment('原因：a stray <!-- quoted\n選項：\n1. Keep\n2. Drop'));
  deepEqual(record.options.map(({ n, text }) => ({ n, text })), [
    { n: 1, text: 'Keep' },
    { n: 2, text: 'Drop' },
  ]);
});
