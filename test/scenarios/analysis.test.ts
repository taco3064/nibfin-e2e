// The pure readings the issue-fixture kit shares: comment markers and per-rule checks.
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import {
  Checks,
  describeComments,
  markerOf,
} from '../../scenarios/lib/analysis.ts';

test('comment markers, and a description of the comments a wait read', () => {
  equal(markerOf('text <!-- nibfin:pending --> more'), 'pending');
  equal(markerOf('plain'), undefined);
  const c = (body: string) => ({ id: 1, body, created_at: 'c', updated_at: 'u', user: null, html_url: 'h' });
  equal(describeComments([]), 'read 0 comments');
  equal(
    describeComments([c('<!-- nibfin:pending -->\nNibfin stopped.'), c('plain')]),
    'read 2 comments: #1 marker pending "Nibfin stopped."; #2 no marker "plain"',
  );
  match(describeComments([c('x'.repeat(100))], { stamps: true }), /^read 1 comment: #1 no marker \(created c, updated u, h\) "x{80}…"$/);
});

test('Checks: problems fail with their rule; not exercised is a failure; notes are kept', () => {
  const c = new Checks();
  c.check('R1.1', true, 'unused');
  c.note('first clause only');
  deepEqual(c.outcome('ok'), { status: 'passed', reason: 'ok (first clause only)' });
  c.notExercised('R4.23', 'started early');
  c.none('R3.20', ['a', 'b']);
  deepEqual(c.outcome('ok'), {
    status: 'failed',
    reason: 'R4.23: not exercised: started early; R3.20: a; R3.20: b (first clause only)',
  });
});
