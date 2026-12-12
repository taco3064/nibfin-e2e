// status-views' parsing on a recorded `gh nibfin status` text and the `status --json` read with it.
import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { Check } from '../../scenarios/lib/check.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { issuesOf } from '../../scenarios/management/status-no-host.ts';
import type { PersonView } from '../../scenarios/management/status-view-checks.ts';
import { findRepoSection, judgeHostText, repoSection, textIssueNumbers } from '../../scenarios/management/status-view-checks.ts';
import { contextOf, realSamples } from '../fixtures/real/load.ts';

const real = realSamples('status-views');
const execution = contextOf(real, 'status-views', 'execution');
const text = real.get('status-text').text;
const json = real.get('status-json').text;

test('real status: the fixture keeps a registered: line naming the execution repository before its header', () => {
  const lines = text.split(/\r?\n/);
  const registered = lines.findIndex((l) => /^\s*registered:/.test(l) && l.includes(execution));
  const header = lines.findIndex((l) => l.trim() === execution);
  ok(registered >= 0, 'no registered: line names the execution repository, so the #1482 case is not covered');
  ok(header > registered, 'the execution repository has no header line after its registered: line');
});

test('real status: the section header is the repository name alone, never a registered: line', () => {
  const found = findRepoSection(text, execution);
  ok(found, `no section for ${execution}`);
  equal(found.header.trim().replace(/^github\.com\//, ''), execution);
  ok(!found.header.includes('registered:'));
  ok(found.lines.length > 0);
});

test("real status: the section's Issue numbers are the JSON's, and another repository's lines are left out", () => {
  const fromText = textIssueNumbers(repoSection(text, execution)).sort((a, b) => a - b);
  const fromJson = issuesOf(JSON.parse(json) as PersonView, execution)
    .map((i) => i.number)
    .sort((a, b) => a - b);
  ok(fromJson.length > 0);
  deepEqual(fromText, fromJson);
});

test('real status: the recorded JSON parses as the host status', () => {
  const status = parseHostStatus(json);
  ok(status.workers.length > 0);
});

test('real status: the text shows the station with the JSON\'s concurrent jobs and busy count', () => {
  const c = new Check();
  judgeHostText(c, 'gh nibfin status', text, parseHostStatus(json));
  deepEqual(c.problems, []);
});
