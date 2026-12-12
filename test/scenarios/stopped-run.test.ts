// Which texts name a Nibfin run that stopped because its Issue was closed: the neutral stopped
// wording in either language, or the raw result code as a word of its own (Proposal R9.76, R4.58).
import { equal } from 'node:assert/strict';
import { test } from 'node:test';
import { namesStoppedRun, namesStoppedWording, STOPPED_RESULT } from '../../scenarios/dashboard/stopped-run.ts';

test('the stopped wording in either language names a stopped run', () => {
  for (const text of ['已停止：Issue 已關閉', 'Stopped: Issue closed', 'Stopped because the Issue was closed'])
    equal(namesStoppedRun(text), true, text);
});

test('a stop without its reason, or a closed Issue without a stop, does not', () => {
  for (const text of ['Stopped', '已停止', 'Issue closed', 'Issue 已關閉', 'The latest job failed'])
    equal(namesStoppedRun(text), false, text);
});

test('the result code names a stopped run only as a whole word', () => {
  equal(STOPPED_RESULT, 'ISSUE_CLOSED');
  equal(namesStoppedRun('shape of #7: ISSUE_CLOSED'), true);
  for (const text of ['PLAN_ISSUE_CLOSED', 'ISSUE_CLOSED_LATE']) equal(namesStoppedRun(text), false, text);
});

test('the stopped wording alone does not take the code for it', () => {
  equal(namesStoppedWording('Stopped: Issue closed'), true);
  equal(namesStoppedWording('已停止：Issue 已關閉'), true);
  equal(namesStoppedWording('shape of #7: ISSUE_CLOSED'), false);
});
