// dashboard-updates' local Job half times its Runner-busy and run-strip windows from fixture E's own
// Job container start: the one whose labels name the execution repository and E's Issue number
// (Proposal R9.23). Other Nibfin-image starts are left out, and when E's start never appears the
// failure names each start left out and E's run state (Proposal R1.14).
import { deepEqual, doesNotMatch, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import {
  describeERun,
  describeLeftOut,
  isJobStartOf,
  jobStartMissing,
  runnerBusyMissed,
  selectJobStart,
  START_LABELS_MAX,
} from '../../scenarios/dashboard/checks.ts';
import type { ContainerStart, ERun } from '../../scenarios/dashboard/checks.ts';

const T0 = Date.parse('2026-11-29T10:00:00Z');
const EXEC = 'taco3064/nibfin-e2e-sandbox';
const IMAGE = 'ghcr.io/taco3064/nibfin@sha256:aa';
const at = (s: number) => T0 + s * 1000;
const iso = (s: number) => new Date(at(s)).toISOString();

const status: ContainerStart = {
  at: at(1),
  name: 'nibfin-status-claude',
  image: IMAGE,
  labels: { 'org.opencontainers.image.revision': 'abc123' },
};
const jobOfE: ContainerStart = {
  at: at(30),
  name: 'nibfin-job-827',
  image: IMAGE,
  labels: { 'x.repo': EXEC, 'x.issue': '827', 'org.opencontainers.image.revision': 'abc123' },
};
const pending: ERun = { issue: 827, runs: [{ id: 46252534302, status: 'pending', conclusion: null }] };

test('an unrelated Nibfin-image start, such as a status container, is not chosen and is left out', () => {
  const sel = selectJobStart([status], EXEC, 827, T0);
  equal(sel.start, undefined);
  deepEqual(sel.mine, []);
  deepEqual(sel.leftOut, [status]);
});

test("E's labelled start is chosen even when an unrelated start came first", () => {
  const sel = selectJobStart([status, jobOfE], EXEC, 827, T0);
  equal(sel.start, jobOfE);
  deepEqual(sel.mine, [jobOfE]);
  deepEqual(sel.leftOut, [status]);
  // The starts are taken in time order, whatever order the watcher holds them in.
  equal(selectJobStart([jobOfE, status], EXEC, 827, T0).start, jobOfE);
});

test("another Issue's or another repository's Job is not E's", () => {
  const other7650: ContainerStart = { ...jobOfE, at: at(10), name: 'j-7650', labels: { r: EXEC, i: '#8270' } };
  const otherRepo: ContainerStart = { ...jobOfE, at: at(12), name: 'j-other', labels: { r: 'taco3064/other', i: '827' } };
  const issueOnly: ContainerStart = { ...jobOfE, at: at(14), name: 'j-issue-only', labels: { i: '827' } };
  equal(isJobStartOf(other7650, EXEC, 827), false);
  equal(isJobStartOf(otherRepo, EXEC, 827), false);
  equal(isJobStartOf(issueOnly, EXEC, 827), false);
  const sel = selectJobStart([other7650, otherRepo, issueOnly, jobOfE], EXEC, 827, T0);
  equal(sel.start, jobOfE);
  deepEqual(
    sel.leftOut.map((s) => s.name),
    ['j-7650', 'j-other', 'j-issue-only'],
  );
});

test('a label value naming both the repository and the Issue is accepted', () => {
  const combined: ContainerStart = { ...jobOfE, labels: { 'x.ref': `${EXEC}#827` } };
  equal(isJobStartOf(combined, EXEC, 827), true);
  equal(isJobStartOf({ ...jobOfE, labels: { 'x.ref': `${EXEC}#8270` } }, EXEC, 827), false);
  // Its only label is named once in the Runner-busy failure text.
  const text = runnerBusyMissed({
    issue: 827,
    start: combined,
    execution: EXEC,
    firstReadAt: undefined,
    run: pending,
    deadlineAt: at(50),
  });
  match(text, new RegExp(`labels x\\.ref=${EXEC}#827;`));
  doesNotMatch(text, /no label names/);
});

test('starts before the window are ignored', () => {
  const early: ContainerStart = { ...jobOfE, at: at(-10), name: 'early' };
  const sel = selectJobStart([early, status], EXEC, 827, T0);
  equal(sel.start, undefined);
  deepEqual(sel.leftOut, [status]);
});

test('the no-match reason names each start left out with its name, time and labels, and E\'s run', () => {
  const unnamed: ContainerStart = { at: at(5), name: '', image: IMAGE, labels: {} };
  const text = jobStartMissing({
    issue: 827,
    execution: EXEC,
    leftOut: [status, unnamed],
    waitedMs: 20 * 60_000,
    run: pending,
    deadlineAt: at(1200),
  });
  match(text, new RegExp(`^no Job container start with labels naming ${EXEC} and #827 was seen in 1200 s`));
  match(
    text,
    new RegExp(
      `\\[1\\] nibfin-status-claude at ${iso(1)}, labels org\\.opencontainers\\.image\\.revision=abc123 \\[2\\] \\(unnamed\\) at ${iso(5)}, the start event carried no labels`,
    ),
  );
  match(text, /E's run: run 46252534302 still pending at the deadline; no self-hosted job$/);
  equal(text.endsWith(describeERun(pending, at(1200))), true);
});

test('the no-match reason says when no Nibfin-image start was seen at all', () => {
  const text = jobStartMissing({ issue: 827, execution: EXEC, leftOut: [], waitedMs: 1000, run: pending, deadlineAt: at(1) });
  match(text, /Nibfin-image starts left out: none;/);
});

test('a long label list is capped with a count of the rest', () => {
  const labels = Object.fromEntries(Array.from({ length: START_LABELS_MAX + 3 }, (_, i) => [`k${i}`, `v${i}`]));
  const text = describeLeftOut([{ ...status, labels }]);
  match(text, new RegExp(`k${START_LABELS_MAX - 1}=v${START_LABELS_MAX - 1} … and 3 more$`));
  doesNotMatch(text, new RegExp(`k${START_LABELS_MAX}=`));
});
