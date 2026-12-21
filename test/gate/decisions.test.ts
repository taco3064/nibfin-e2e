import { equal } from 'node:assert/strict';
import { test } from 'node:test';
import { decisionTable } from '../../src/gate/decisions.ts';

/** The subject cell of a one-row decision table. */
const cellOf = (subject: string) =>
  decisionTable('t', [{ subject, decision: 'd', reason: 'r' }])
    .split('\n')[4]
    ?.replace(/^\| /, '')
    .replace(/ \| d \| r \|$/, '');

test('a backslash before a pipe cannot cancel the pipe escape', () => {
  equal(cellOf(String.raw`a\|b`), String.raw`a\\\|b`);
});

test('a backslash alone is escaped', () => {
  equal(cellOf('a\\b'), 'a\\\\b');
});

test('a cell without backslashes keeps one line, escaped pipes, replaced backticks and the cap', () => {
  equal(cellOf('a|b `c`\r\nd\ne'), "a\\|b 'c' ⏎ d ⏎ e");
  equal(cellOf('x'.repeat(500)), 'x'.repeat(500));
  equal(cellOf('x'.repeat(499) + '|'), 'x'.repeat(499) + '\\ …');
});
