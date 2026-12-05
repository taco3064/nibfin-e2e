import { equal } from 'node:assert/strict';
import { test } from 'node:test';
import { cap, fence, MAX_REASON } from '../../src/gate/file.ts';

test('fence is longer than any backtick run inside', () => {
  equal(fence('plain'), '```text\nplain\n```');
  equal(fence('a ```` b'), '`````text\na ```` b\n`````');
});

test('cap keeps text up to the limit and says how much a longer one lost', () => {
  equal(cap('a'.repeat(MAX_REASON)), 'a'.repeat(MAX_REASON));
  equal(cap('abcdef', 4), 'abcd\n… (truncated, 2 more characters)');
});
