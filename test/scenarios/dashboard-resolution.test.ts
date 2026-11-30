import { deepEqual, doesNotMatch, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  autoEligible,
  autoProblem,
  causeShown,
  chooseDialogProblems,
  controlsFromAriaSnapshot,
  decisionOption,
  decisionStopNotExercised,
  elementMissing,
  LAG_MS,
  latestPending,
  needsExpected,
  nextStepLines,
  nibfinPending,
  optionLabel,
  optionOfChoice,
  ownWordsComment,
  ownWordsIndex,
  PENDING_SKEW_MS,
  pendingCause,
  postDecisionVerdict,
  repairControlMissing,
  resolutionCleared,
  resolutionShown,
  shownResolution,
  shownState,
  stateOfRecord,
} from '../../scenarios/dashboard/checks.ts';
import type { ElementRead, LabelEvent } from '../../scenarios/dashboard/checks.ts';
import {
  awaitRecord,
  boundedWait,
  cutBy,
  failUnlessAborted,
  fixtureRuns,
  logQuote,
  notReached,
  RECORD_RESERVE_MS,
  REPLY_CONFIRM_MS,
  replyConfirmMissing,
  replyStep,
  RESOLUTION_LIMIT_MS,
  recordFixtureFailure,
  recordNotStarted,
  recordWaitFailure,
  repairCase,
  repairRunsText,
  runsAfterPending,
  stepsLine,
  waitBudget,
  waitLimit,
  waitNotStarted,
} from '../../scenarios/dashboard/resolution.ts';
import type { IssueRead, ScenarioRateLimits } from '../../scenarios/dashboard/resolution.ts';
import { RateLimitedWait, rateLimitedNotStarted, waitFor } from '../../scenarios/lib/wait.ts';
import type { RateLimitWaited } from '../../src/host/github.ts';
import { createRateLimitTracker } from '../../src/host/ratelimit.ts';
import { defineScenario } from '../../scenarios/dashboard/support.ts';
import { Checks } from '../../scenarios/lib/analysis.ts';
import type { Comment, Job, Run } from '../../scenarios/lib/analysis.ts';
import { parseRecord, resolutionRecord } from '../../scenarios/lib/resolution.ts';
import type { RunContext } from '../../src/types.ts';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
let nextId = 1;
const comment = (body: string, created: number, updated = created): Comment => {
  const id = nextId++;
  return {
    id,
    body,
    created_at: at(created),
    updated_at: at(updated),
    user: { login: 'nibfin-bot' },
    html_url: `https://github.com/o/exec/issues/1#issuecomment-${id}`,
  };
};
const labeled = (ms: number, name = 'pending'): LabelEvent => ({
  event: 'labeled',
  created_at: at(ms),
  label: { name },
});
const unlabeled = (ms: number, name = 'pending'): LabelEvent => ({
  event: 'unlabeled',
  created_at: at(ms),
  label: { name },
});

const PENDING = (n = 1) => `<!-- nibfin:pending -->\nNibfin stopped (${n}).`;
const CHOOSE = [
  '<!-- nibfin:repair -->',
  '分類：產品決策',
  '原因：How halves round is an open product decision left to the Owner.',
  '選項：',
  '1. Round half to even (建議)',
  '2. Round half away from zero',
].join('\n');
const HANDLE = [
  '<!-- nibfin:repair -->',
  '分類：維運或人為操作',
  '原因：The repository .nibfin.json is invalid, so Core refused the Job.',
  '後續建議：',
  '1. Fix `tools` in .nibfin.json to a list.',
  '2. Run `gh nibfin resume`.',
].join('\n');

test('stateOfRecord: no record is 自動排除中, options 等你選擇, next steps 需要你處理, neither no state', () => {
  equal(stateOfRecord(undefined), 'auto');
  equal(stateOfRecord(parseRecord(comment(CHOOSE, 0))), 'choose');
  equal(stateOfRecord(parseRecord(comment(HANDLE, 0))), 'handle');
  equal(stateOfRecord(parseRecord(comment('<!-- nibfin:repair -->\n分類：產品決策\n原因：x', 0))), undefined);
});

test('shownState names one state in Chinese or English, and none when zero or two are named', () => {
  equal(shownState('Add roundHalf · pending · 自動排除中 · checking the failure'), 'auto');
  equal(shownState('pending — Repairing automatically'), 'auto');
  equal(shownState('pending 等你選擇 Repair'), 'choose');
  equal(shownState('pending · waiting for your decision'), 'choose');
  equal(shownState('需要你處理：the config is invalid'), 'handle');
  equal(shownState('pending · Action needed · Repair'), 'handle');
  equal(shownState('Add roundHalf · pending · Repair · Pause'), undefined);
  equal(shownState('自動排除中 等你選擇'), undefined);
});

test('latestPending is the most recent labeled pending event, and undefined without the label', () => {
  const events = [labeled(0), unlabeled(60_000), labeled(120_000), labeled(10_000, 'scope')];
  equal(latestPending(['scope', 'pending'], events), T0 + 120_000);
  equal(latestPending(['scope'], events), undefined);
  equal(latestPending(['pending'], []), undefined);
});

test('nibfinPending: a pending comment written for the latest pending, with the skew for Nibfin writing it first', () => {
  const labels = ['scope', 'pending'];
  equal(nibfinPending(labels, [labeled(0)], []), false, 'fixture D: a harness pending without a pending comment');
  equal(nibfinPending(labels, [labeled(0)], [comment(PENDING(), -30_000)]), true, 'written 30 s before the label');
  const old = comment(PENDING(), 0);
  const reAdded = [labeled(0), unlabeled(5 * 60_000), labeled(10 * 60_000)];
  equal(nibfinPending(labels, reAdded, [old]), false, 'a pending comment of an earlier stop, not updated');
  equal(
    nibfinPending(labels, reAdded, [{ ...old, updated_at: at(10 * 60_000 - PENDING_SKEW_MS / 2) }]),
    true,
    'the same comment updated for the re-add',
  );
  equal(nibfinPending(['scope'], [labeled(0)], [comment(PENDING(), 0)]), false, 'no pending label');
});

test('autoEligible: no pause, a Nibfin pending, and no record older than the Dashboard lag after that pending', () => {
  const labels = ['scope', 'pending'];
  const events = [labeled(0)];
  const pend = comment(PENDING(), -1000);
  equal(autoEligible({ labels: [...labels, 'pause'] }, events, [pend], T0 + 60_000), false);
  match(autoProblem({ labels: [...labels, 'pause'] }, events, [pend], T0 + 60_000) ?? '', /pause/);
  equal(autoEligible({ labels }, events, [pend], T0 + 60_000), true, 'no record yet');
  const record = comment(CHOOSE, 30_000);
  equal(autoEligible({ labels }, events, [pend, record], T0 + 30_000 + LAG_MS + 1), false, 'record older than LAG_MS');
  match(
    autoProblem({ labels }, events, [pend, record], T0 + 30_000 + LAG_MS + 1) ?? '',
    /resolution record .* older than the read/,
  );
  equal(autoEligible({ labels }, events, [pend, record], T0 + 30_000 + LAG_MS - 1), true, 'record newer than LAG_MS');
  // R4.52: resume without a decision, the rerun stops again; the first stop's record is older than the new pending.
  const reAdded = [labeled(0), unlabeled(10 * 60_000), labeled(20 * 60_000)];
  const freshPending = { ...pend, updated_at: at(20 * 60_000 - 1000) };
  equal(
    autoEligible({ labels }, reAdded, [freshPending, comment(HANDLE, 60_000)], T0 + 40 * 60_000),
    true,
    'a record from before a re-added pending is ignored',
  );
  equal(autoEligible({ labels }, events, [], T0 + 60_000), false, 'fixture D');
  match(autoProblem({ labels }, events, [], T0 + 60_000) ?? '', /no Nibfin pending comment/);
});

test('needsExpected leaves out only Issues shown as 自動排除中 and eligible', () => {
  const issue = (n: number) => ({ html_url: `https://github.com/o/exec/issues/${n}`, n });
  const [a, d, p, r] = [issue(1), issue(2), issue(3), issue(4)];
  const held = [a, d, p, r];
  deepEqual(needsExpected(held, []), held, 'no 自動排除中 Issue: every held Issue counts');
  deepEqual(needsExpected(held, [a]), [d, p, r], 'an eligible 自動排除中 Issue is not counted');
  // D shown as auto is not eligible, so the caller passes only eligible ones; it stays counted.
  const shown = [
    { i: a, eligible: autoEligible({ labels: ['pending'] }, [labeled(0)], [comment(PENDING(), 0)], T0 + 1000) },
    { i: d, eligible: autoEligible({ labels: ['pending'] }, [labeled(0)], [], T0 + 1000) },
  ];
  deepEqual(
    needsExpected(
      held,
      shown.filter((x) => x.eligible).map((x) => x.i),
    ),
    [d, p, r],
  );
  // A re-added pending whose only record is older, but which the Dashboard does not show as auto, stays counted.
  deepEqual(needsExpected(held, []).length, 4);
});

test('causeShown matches the first 20 characters loosely; nextStepLines reads the steps under the heading', () => {
  equal(
    causeShown(
      '需要你處理 The repository .nibfin.json is…',
      'The repository .nibfin.json is invalid, so Core refused the Job.',
    ),
    true,
  );
  equal(causeShown('等你選擇 · 半數如何進位是產品決策，交給 Owner', '半數如何進位是產品決策，交給 Owner。'), true);
  equal(causeShown('something else', 'The repository .nibfin.json is invalid'), false);
  equal(causeShown('anything', ''), false);
  deepEqual(nextStepLines(HANDLE), ['Fix `tools` in .nibfin.json to a list.', 'Run `gh nibfin resume`.']);
  deepEqual(
    nextStepLines('<!-- nibfin:repair -->\n## 後續建議\n- 修正 `.nibfin.json`\n- 執行 resume\n## 依據\n- run 1'),
    ['修正 `.nibfin.json`', '執行 resume'],
  );
  deepEqual(nextStepLines('Next steps: fix the file'), ['fix the file']);
  deepEqual(nextStepLines(CHOOSE), []);
});

test('option helpers: labels without the recommendation, choices by number or text, the decision comment', () => {
  const r = parseRecord(comment(CHOOSE, 0));
  equal(r.recommended, 1);
  equal(optionLabel('Round half to even (建議)'), 'Round half to even');
  equal(optionLabel('Round half to even — recommended'), 'Round half to even');
  equal(optionOfChoice('2. Round half away from zero', r.options), 2);
  equal(optionOfChoice('Round half to even (recommended)', r.options), 1);
  equal(optionOfChoice('something else', r.options), undefined);
  equal(decisionOption('<!-- nibfin:decision option=2 -->\nDecided: option 2'), 2);
  equal(decisionOption('1'), 1);
  equal(decisionOption('<!-- nibfin:decision -->\nI choose the first'), undefined);
});

// The 等你選擇 dialog (R9.54 as amended, R4.51): options, the recommended one preselected, and an own-words reply.
const failing = (ps: { ok: boolean; message: string }[]) => ps.filter((p) => !p.ok).map((p) => p.message);
const CHOOSE_TEXT = '產品決策 How halves round is an open product decision 1. Round half to even 2. Round half away from zero';
const OPTION_CHOICES = [
  { name: '1. Round half to even', checked: true },
  { name: '2. Round half away from zero', checked: false },
];

test('chooseDialogProblems passes the options, the recommended one preselected and a free-text field', () => {
  const r = parseRecord(comment(CHOOSE, 0));
  const ps = chooseDialogProblems(
    { text: CHOOSE_TEXT, choices: OPTION_CHOICES, textboxes: 1, controls: [] },
    r,
    7,
  );
  deepEqual(failing(ps), []);
  equal(ps.every((p) => p.rule === 'R9.54'), true);
});

test('chooseDialogProblems fails R9.54 without an own-words control, naming the controls and quoting the dialog', () => {
  const r = parseRecord(comment(CHOOSE, 0));
  const controls = ['radio "1. Round half to even"', 'radio "2. Round half away from zero"', 'button "送出"'];
  const bad = failing(chooseDialogProblems({ text: CHOOSE_TEXT, choices: OPTION_CHOICES, textboxes: 0, controls }, r, 7));
  equal(bad.length, 1);
  match(bad[0] ?? '', /dialog of #7 offers no way to reply in your own words \(R4\.51\)/);
  match(bad[0] ?? '', /controls: radio "1\. Round half to even", radio "2\. Round half away from zero", button "送出"/);
  match(bad[0] ?? '', /dialog: "產品決策 How halves round/);
});

test('an own-words choice is not a missing or extra option and counts as the own-words control', () => {
  const r = parseRecord(comment(CHOOSE, 0));
  for (const name of ['用自己的話回覆', 'Reply in your own words']) {
    const choices = [...OPTION_CHOICES, { name, checked: false }];
    equal(ownWordsIndex(choices, r), 2, name);
    for (const textboxes of [0, 1])
      deepEqual(failing(chooseDialogProblems({ text: CHOOSE_TEXT, choices, textboxes, controls: [] }, r, 7)), [], name);
  }
  const other = [...OPTION_CHOICES, { name: 'Round half down', checked: false }];
  equal(ownWordsIndex(other, r), undefined);
  const bad = failing(chooseDialogProblems({ text: CHOOSE_TEXT, choices: other, textboxes: 1, controls: [] }, r, 7));
  deepEqual(bad, [`the 「排除」 dialog of #7 lists 3 choices, not the record's 2; dialog: "${CHOOSE_TEXT}"`]);
  const preOwn = [
    { name: '1. Round half to even', checked: false },
    { name: '2. Round half away from zero', checked: false },
    { name: '用自己的話回覆', checked: true },
  ];
  deepEqual(failing(chooseDialogProblems({ text: CHOOSE_TEXT, choices: preOwn, textboxes: 1, controls: [] }, r, 7)), [
    'the 「排除」 dialog of #7 preselects choice 3 (no option matched), not the recommended option 1',
  ]);
});

test('ownWordsComment holds the reply verbatim, allowing only Nibfin markers, CRLF and outer whitespace', () => {
  const reply = 'nibfin-e2e rab12cd: decided in my own words, round exact halves to the nearest even integer.';
  equal(ownWordsComment(reply, reply), true);
  equal(ownWordsComment(`<!-- nibfin:decision -->\n${reply}`, reply), true);
  equal(ownWordsComment(`\r\n  ${reply}\r\n`, reply), true);
  const two = 'first line\nsecond line';
  equal(ownWordsComment('first line\r\nsecond line', two), true);
  equal(ownWordsComment('<!-- nibfin:decision option=1 -->\nDecided: option 1', reply), false);
  equal(ownWordsComment('something else entirely', reply), false);
  equal(ownWordsComment(`${reply} Thanks!`, reply), false);
});

test('controlsFromAriaSnapshot lists each control by role and name, unnamed ones too', () => {
  const snapshot = [
    '- dialog "排除":',
    '  - heading "等你選擇" [level=2]',
    '  - text: How halves round',
    '  - radiogroup:',
    '    - radio "1. Round half to even" [checked]',
    '    - radio "2. Round half away from zero"',
    '  - textbox',
    '  - link "run log":',
    '    - /url: https://github.com/o/exec/actions/runs/1',
    '  - button "送出"',
  ].join('\n');
  deepEqual(controlsFromAriaSnapshot(snapshot), [
    'radio "1. Round half to even"',
    'radio "2. Round half away from zero"',
    'textbox (unnamed)',
    'button "送出"',
  ]);
});

test('defineScenario returns the gate outcome without running, and runs when the gate is open', async () => {
  let ran = 0;
  const ctx = { log: () => {} } as unknown as RunContext;
  const s = (gate: { status: 'waiting'; reason: string } | undefined) =>
    defineScenario({ id: 'x', rules: ['R9.52'], gate: async () => gate, run: async () => (ran++, 'ok') });
  deepEqual(await s({ status: 'waiting', reason: 'not delivered' }).run(ctx), {
    status: 'waiting',
    reason: 'not delivered',
  });
  equal(ran, 0);
  deepEqual(await s(undefined).run(ctx), { status: 'passed', reason: 'ok' });
  equal(ran, 1);
});

// The record wait (R9.52, R4.49, R3.42): the unfinished record and its in-place updates are waited past.
const UNFINISHED = "<!-- nibfin:repair -->\nCategory: being classified - Reason: Nibfin's repair agent is looking at this stop";
const recordComment = (body: string, updated: number): Comment => ({
  id: 42,
  body,
  created_at: at(60_000),
  updated_at: at(updated),
  user: { login: 'nibfin-bot' },
  html_url: 'https://github.com/o/exec/issues/9#issuecomment-42',
});
const issueState = (comments: Comment[], labels = ['scope', 'pending']): IssueRead => ({
  state: 'open',
  labels,
  comments,
  record: resolutionRecord(comments, T0),
});
/** A fake clock for waitFor, and a read that returns each state in turn and then the last one. */
function scripted(states: IssueRead[]) {
  let t = T0;
  let i = 0;
  const reads = { count: 0 };
  const read = async () => {
    reads.count++;
    return states[Math.min(i++, states.length - 1)] as IssueRead;
  };
  const options = {
    what: 'a finished resolution record on #9',
    deadlineMs: 15 * 60_000,
    intervalMs: 20_000,
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
  };
  return { read, options, reads, now: () => t };
}

test('awaitRecord waits past the unfinished record and accepts the same comment once updated with a class', async () => {
  const s = scripted([
    issueState([]),
    issueState([recordComment(UNFINISHED, 60_000)]),
    issueState([recordComment(UNFINISHED, 80_000)]),
    issueState([recordComment(HANDLE, 120_000)]),
  ]);
  const got = await awaitRecord(s.read, 9, T0, s.options);
  equal(s.reads.count, 4);
  equal(got.record.id, 42);
  equal(got.record.class, 'operations-or-manual');
  equal(got.comments.length, 1);
});

test('awaitRecord names the unfinished record when it never names a class before the deadline', async () => {
  const s = scripted([issueState([recordComment(UNFINISHED, 60_000)])]);
  await rejects(awaitRecord(s.read, 9, T0, s.options), (e: Error) => {
    match(e.message, /latest resolution record https:\/\/github\.com\/o\/exec\/issues\/9#issuecomment-42 on #9/);
    match(e.message, /never named one of the six R4\.41 classes within 15 min/);
    match(e.message, /being classified/);
    return true;
  });
});

test('awaitRecord still ends early when pending goes, naming the unfinished record', async () => {
  const s = scripted([issueState([recordComment(UNFINISHED, 60_000)], ['scope'])]);
  await rejects(
    awaitRecord(s.read, 9, T0, s.options),
    /#9 lost pending before its resolution record https:\S+issuecomment-42 named a class/,
  );
  const none = scripted([{ ...issueState([]), state: 'closed' }]);
  await rejects(awaitRecord(none.read, 9, T0, none.options), /#9 closed before a resolution record appeared/);
});

test('a product-decision fixture whose finished record has no options names its pending cause, class and record', () => {
  const pend = comment('<!-- nibfin:pending -->\nNibfin stopped: STAGE_HOST_MEMORY_LOW, the host is low on memory.', 0);
  const older = comment('<!-- nibfin:pending -->\nNibfin stopped: STAGE_BLOCKED.', -60_000);
  const r = parseRecord(comment(HANDLE, 30_000));
  deepEqual(pendingCause([pend, older]), { url: pend.html_url, codes: ['STAGE_HOST_MEMORY_LOW'] });
  const why = decisionStopNotExercised({ name: 'product-decision', n: 526 }, r, [older, pend]);
  match(why, /product-decision fixture #526 stopped with pending cause STAGE_HOST_MEMORY_LOW/);
  match(why, new RegExp(pend.html_url.replace(/[.#/]/g, '\\$&')));
  match(why, /classed 維運或人為操作 with no options/);
  match(why, new RegExp(`finished record ${r.url.replace(/[.#/]/g, '\\$&')}`));
  doesNotMatch(why, /STAGE_BLOCKED/);
  match(decisionStopNotExercised({ name: 'x', n: 1 }, r, []), /stopped with no pending comment/);
  match(
    decisionStopNotExercised({ name: 'x', n: 1 }, r, [comment(PENDING(), 0)]),
    /no cause code in its latest pending comment/,
  );
});

test('elementMissing says the element was not found and names the view and its update marker', () => {
  const m = elementMissing(
    { name: 'product-decision', n: 526, title: 'Add roundHalf' },
    'repo view, update marker manual, refreshed 4 time(s) by its Refresh control, last at 2026-11-28T10:05:00.000Z',
  );
  match(m, /#526's element "Add roundHalf" was not found in the repo view, update marker manual, refreshed 4 time/);
  doesNotMatch(m, /""/);
});

// ---- record waits bounded by the harness budget, failures naming what was seen, stopping on abort ----

const MIN = 60_000;
const STAGE = 150 * MIN;

test('waitBudget takes the smaller of the deadline and the time left minus the reserve', () => {
  equal(RECORD_RESERVE_MS, 20 * MIN);
  deepEqual(waitBudget(STAGE, T0 + 30 * MIN, T0), { ms: 10 * MIN, limit: 'budget', leftMs: 30 * MIN });
  deepEqual(waitBudget(STAGE, T0 + 300 * MIN, T0), { ms: STAGE, limit: 'stage', leftMs: 300 * MIN });
  deepEqual(waitBudget(STAGE, undefined, T0), { ms: STAGE, limit: 'stage' });
  const short = waitBudget(STAGE, T0 + 15 * MIN, T0);
  ok(short.ms <= 0);
  equal(short.limit, 'budget');
  deepEqual(waitLimit(short, STAGE), { by: 'budget', leftMs: 15 * MIN, reserveMs: RECORD_RESERVE_MS });
  deepEqual(waitLimit(waitBudget(STAGE, undefined, T0), STAGE), { by: 'stage', deadlineMs: STAGE });
});

test('a record wait bounded by the time left stops polling at the bounded time', async () => {
  const s = scripted([issueState([recordComment(UNFINISHED, 60_000)])]);
  const b = waitBudget(STAGE, T0 + 30 * MIN, T0);
  await rejects(awaitRecord(s.read, 9, T0, { ...s.options, deadlineMs: b.ms }), /within 10 min after pending/);
  equal(s.now() - T0, 10 * MIN);
  equal(s.reads.count, 10 * MIN / 20_000 + 1);
});

test('a fixture or wait skipped for lack of budget names the minutes left and the reserve', () => {
  const left = waitBudget(STAGE, T0 + 12 * MIN, T0).leftMs;
  match(notReached('product-decision', 668, left), /product-decision fixture #668 was not reached for lack of harness budget: 12 min left before the work limit, 20 min kept/);
  match(notReached('invalid-config', undefined, left), /the invalid-config fixture was not reached .*, so it was not filed$/);
  match(waitNotStarted(left), /the wait was not started for lack of harness budget: 12 min left/);
  match(
    notReached('own-words decision', 669, left, 'scenario'),
    /#669 was not reached for lack of time within the scenario's own time limit: 12 min left before the scenario's own time limit of 90 min, 20 min kept/,
  );
});

test('the work limit is named as the scenario own time limit or the harness budget', () => {
  equal(RESOLUTION_LIMIT_MS, 90 * MIN);
  // The scenario's own limit, counted from the harness's start a few seconds before the run began.
  equal(cutBy(T0 - 5_000 + RESOLUTION_LIMIT_MS, T0, RESOLUTION_LIMIT_MS), 'scenario');
  // A work limit well before that is the harness budget's.
  equal(cutBy(T0 + 40 * MIN, T0, RESOLUTION_LIMIT_MS), 'budget');
  const b = waitBudget(STAGE, T0 + 50 * MIN, T0, 'scenario');
  deepEqual(b, { ms: 30 * MIN, limit: 'scenario', leftMs: 50 * MIN });
  deepEqual(waitLimit(b, STAGE), { by: 'scenario', leftMs: 50 * MIN, reserveMs: RECORD_RESERVE_MS });
  const m = recordWaitFailure({
    fixture: { name: 'product-decision', n: 668 },
    cause: 'no record',
    now: T0,
    issue: 'open',
    record: undefined,
    states: 'none',
    limit: waitLimit(b, STAGE),
  });
  match(m, /limit: the scenario's own time limit: 50 min left before the scenario's own time limit of 90 min, 20 min kept/);
});

test('recordWaitFailure names the fixture, pending age, labels and runs, the record, the states and the limit', () => {
  const record = resolutionRecord(
    [recordComment(`<!-- nibfin:repair -->\n${'x'.repeat(400)}<!-- hidden -->TAIL`, 60_000)],
    T0,
  );
  const issue = 'o/exec#668 open [scope, pending] runs: shape completed/success, repair in_progress';
  const base = {
    fixture: { name: 'product-decision', n: 668 },
    cause: 'no resolution record on #668 within 10 min',
    pendingAt: T0,
    now: T0 + 42 * MIN,
    issue,
    states: '自動排除中 at 2026-11-28T10:01:00.000Z',
  };
  const m = recordWaitFailure({ ...base, record, limit: { by: 'budget', leftMs: 30 * MIN, reserveMs: RECORD_RESERVE_MS } });
  match(m, /^the product-decision fixture #668 reached no finished resolution record: no resolution record on #668 within 10 min/);
  match(m, /pending added 2026-11-28T10:00:00\.000Z, on for 42 min/);
  match(m, /issue: o\/exec#668 open \[scope, pending\] runs: shape completed\/success, repair in_progress/);
  match(m, /latest resolution record https:\/\/github\.com\/o\/exec\/issues\/9#issuecomment-42: x+/);
  match(m, /Dashboard states seen: 自動排除中 at 2026-11-28T10:01:00\.000Z/);
  match(m, /limit: the harness budget: 30 min left before the work limit, 20 min kept for the scenario's remaining work$/);
  doesNotMatch(m, /hidden|TAIL|<!--/);
  ok(!m.includes('x'.repeat(301)));

  const none = recordWaitFailure({ ...base, pendingAt: undefined, record: undefined, limit: { by: 'stage', deadlineMs: STAGE } });
  match(none, /pending not seen/);
  match(none, /no resolution record after pending was added/);
  match(none, /limit: the stage deadline of 150 min$/);
  match(recordWaitFailure({ ...base, record: 'HTTP 502', limit: { by: 'stage', deadlineMs: STAGE } }), /record unreadable: HTTP 502/);
});

test('failUnlessAborted records the problem, but after an abort rethrows its reason and stops before the next write', () => {
  const c = new Checks();
  failUnlessAborted(new AbortController().signal, c, 'R9.52', 'the fixture reached no record');
  match(c.outcome('ok').reason, /^R9\.52: the fixture reached no record$/);

  const aborted = new AbortController();
  aborted.abort(new Error('harness budget of 190 min ran out'));
  const after = new Checks();
  const writes: string[] = [];
  throws(() => {
    failUnlessAborted(aborted.signal, after, 'R9.52', 'should not be recorded');
    writes.push('putFile .nibfin.json');
  }, /harness budget of 190 min ran out/);
  deepEqual(writes, []);
  equal(after.failed, false);
});

// The runs after pending, named when a record wait ends without a finished record (R9.52, R4.40, R1.14).
const EXEC = 'o/exec';
const fakeRun = (id: number, stage: string, created: number, extra: Partial<Run> = {}): Run => ({
  id,
  repo: EXEC,
  name: 'Nibfin shared runner',
  display_title: `Nibfin · ${EXEC}#803 · ${stage}`,
  path: '.github/workflows/nibfin-shared-runner.yml',
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
  created_at: at(created),
  head_sha: 'abc',
  ...extra,
});
const fakeJob = (id: number, runId: number, extra: Partial<Job> = {}): Job => ({
  id,
  run_id: runId,
  name: 'stage',
  status: 'completed',
  conclusion: 'success',
  labels: [],
  runner_name: null,
  created_at: at(id * 1000),
  started_at: at(id * 1000 + 100),
  completed_at: at(id * 1000 + 200),
  ...extra,
});
const reader = (runs: Run[], jobs: Record<number, Job[] | Error>, logs: Record<number, string | Error> = {}, secrets: string[] = []) => {
  const read: number[] = [];
  return {
    read,
    r: {
      exec: EXEC,
      runs: async () => runs,
      jobs: async (id: number) => {
        const j = jobs[id];
        if (j instanceof Error) throw j;
        return j ?? [];
      },
      log: async (id: number) => {
        read.push(id);
        const l = logs[id];
        if (l instanceof Error) throw l;
        return l ?? '';
      },
      secrets,
    },
  };
};
const ROUTE_RUNS = [fakeRun(11, 'route', MIN), fakeRun(12, 'shape', 2 * MIN, { conclusion: 'failure' }), fakeRun(13, 'route', 3 * MIN)];

test('fixtureRuns keeps repair and unknown stage words and drops other Issues and runs before pending', () => {
  const runs = [
    fakeRun(1, 'route', -MIN),
    fakeRun(2, 'repair', MIN),
    fakeRun(3, 'triage', 2 * MIN),
    fakeRun(4, 'route', 3 * MIN, { display_title: `Nibfin · ${EXEC}#804 · route` }),
    fakeRun(5, 'route', 4 * MIN, { repo: 'o/peer' }),
    fakeRun(6, 'wake', 5 * MIN, { display_title: `Nibfin · ${EXEC}#803 · wake` }),
    fakeRun(7, 'route', 0, { display_title: `Nibfin · o/other#803 · route` }),
  ];
  deepEqual(
    fixtureRuns(runs, EXEC, 803, T0).map((r) => [r.id, r.stage]),
    [[2, 'repair'], [3, 'triage'], [6, 'wake']],
  );
  deepEqual(fixtureRuns(runs, EXEC, 803, undefined).map((r) => r.id), [1, 2, 3, 6]);
});

test('logQuote strips timestamps and ANSI codes, redacts secrets before the cut and keeps two distinct lines', () => {
  const secret = 'S3CRET-VALUE';
  const log = [
    '2026-11-28T10:00:01.1234567Z \x1b[31mError\x1b[0m: CONFIG_INVALID .nibfin.json: "agents" must be an object',
    '2026-11-28T10:00:02.0000000Z unrelated line',
    `2026-11-28T10:00:03.0000000Z refused with ${secret} and ghp_${'a'.repeat(30)} ${'y'.repeat(400)}`,
    '2026-11-28T10:00:01.1234567Z \x1b[31mError\x1b[0m: CONFIG_INVALID .nibfin.json: "agents" must be an object',
    '2026-11-28T10:00:04.0000000Z refused again',
  ].join('\n');
  const q = logQuote(log, [secret]);
  equal(q.length, 2);
  equal(q[0], 'Error: CONFIG_INVALID .nibfin.json: "agents" must be an object');
  match(q[1] as string, /^refused with \*\*\* and <token> y+$/);
  equal(q[1]?.length, 200);
  doesNotMatch(q.join(' '), /S3CRET|ghp_/);
});

test('with no repair run the text lists every run and job, says no repair Job was dispatched and names the Core next step', async () => {
  const { r } = reader(ROUTE_RUNS, {
    11: [fakeJob(1, 11)],
    12: [fakeJob(2, 12, { name: 'agent', conclusion: 'failure' })],
    13: [fakeJob(3, 13)],
  }, { 2: '2026-11-28T10:00:01Z Error: CONFIG_INVALID refused the shape Job' });
  const got = await runsAfterPending(r, 803, T0);
  equal(repairCase(got), 'none');
  const t = repairRunsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /run 11 "Nibfin shared runner" \(\.github\/workflows\/nibfin-shared-runner\.yml\) stage route completed\/success created 2026-11-28T10:01:00\.000Z: job "stage" completed\/success created 2026-11-28T10:00:01\.000Z started 2026-11-28T10:00:01\.100Z completed 2026-11-28T10:00:01\.200Z/);
  match(t, /run 12 .* stage shape completed\/failure .*job "agent" completed\/failure .*; log: "Error: CONFIG_INVALID refused the shape Job"/);
  match(t, /case: no repair Job was dispatched/);
  match(t, /next step: R4\.40 has the repair stage judge by the reason code CONFIG_INVALID first, so the unfinished record is a Core repair-stage defect for taco3064\/nibfin-core$/);
  doesNotMatch(repairRunsText({ ...got, recordCodes: [] }), /next step/);
});

test('a refused repair Job is named with a bounded quote of its log and the Core next step', async () => {
  const runs = [...ROUTE_RUNS, fakeRun(14, 'repair', 4 * MIN, { conclusion: 'failure' })];
  const { r } = reader(runs, { 11: [fakeJob(1, 11)], 12: [], 13: [], 14: [fakeJob(4, 14, { name: 'repair', conclusion: 'failure' })] }, {
    4: `2026-11-28T10:04:01Z CONFIG_INVALID: .nibfin.json is not valid, refusing the Job ${'z'.repeat(500)}`,
  });
  const got = await runsAfterPending(r, 803, T0);
  equal(repairCase(got), 'refused');
  const t = repairRunsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /stage repair completed\/failure .*job "repair" completed\/failure .*; log: "CONFIG_INVALID: \.nibfin\.json is not valid, refusing the Job z+"/);
  ok(!/z{200}/.test(t));
  match(t, /case: a repair Job was refused or failed/);
  match(t, /next step: .*Core repair-stage defect/);
});

test('a successful repair Job with an unfinished record is named without blaming the reason code', async () => {
  const runs = [...ROUTE_RUNS, fakeRun(14, 'repair', 4 * MIN)];
  const { r, read } = reader(runs, { 11: [], 12: [], 13: [], 14: [fakeJob(4, 14, { name: 'repair' })] }, { 4: 'all good' });
  const got = await runsAfterPending(r, 803, T0);
  deepEqual(read, [4]);
  equal(repairCase(got), 'succeeded');
  const t = repairRunsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /case: a repair Job succeeded but the record stayed unfinished/);
  doesNotMatch(t, /next step/);
});

test('a queued repair Job is named as running', async () => {
  const runs = [fakeRun(14, 'repair', 4 * MIN, { status: 'queued', conclusion: null })];
  const { r, read } = reader(runs, { 14: [fakeJob(4, 14, { status: 'queued', conclusion: null, completed_at: null })] });
  const got = await runsAfterPending(r, 803, T0);
  deepEqual(read, []);
  match(repairRunsText({ ...got, recordCodes: [] }), /case: a repair Job is still queued or running/);
});

test('unreadable runs, job lists and logs are named, not thrown, and the case is not guessed', async () => {
  const runs = [fakeRun(13, 'route', 3 * MIN), fakeRun(14, 'repair', 4 * MIN)];
  const listFails = reader(runs, { 13: [], 14: new Error('GitHub GET jobs: 502') });
  const got = await runsAfterPending(listFails.r, 803, T0);
  equal(repairCase(got), 'unknown');
  const t = repairRunsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /run 14 .* stage repair .*: jobs unreadable: GitHub GET jobs: 502/);
  match(t, /case: not shown, because a run or job list could not be read/);

  const logFails = reader(runs, { 13: [], 14: [fakeJob(4, 14, { conclusion: 'failure' })] }, { 4: new Error('GitHub GET logs: 404') });
  match(repairRunsText({ ...(await runsAfterPending(logFails.r, 803, T0)), recordCodes: [] }), /log unreadable: GitHub GET logs: 404/);

  const snapshotFails = {
    ...listFails.r,
    runs: async (): Promise<Run[]> => {
      throw new Error('rate limited');
    },
  };
  const none = await runsAfterPending(snapshotFails, 803, T0);
  match(repairRunsText({ ...none, recordCodes: [] }), /^runs unreadable: rate limited; case: not shown/);
});

test('runsAfterPending reads at most 12 runs and 6 logs, newest first, and says how many runs it left out', async () => {
  const runs = Array.from({ length: 15 }, (_, i) => fakeRun(100 + i, 'route', (i + 1) * MIN, { conclusion: 'failure' }));
  const jobs = Object.fromEntries(runs.map((run, i) => [run.id, [fakeJob(i + 1, run.id, { conclusion: 'failure' })]]));
  const { r, read } = reader(runs, jobs);
  const got = await runsAfterPending(r, 803, T0);
  equal(got.entries.length, 12);
  equal(got.omitted, 3);
  deepEqual(read, [15, 14, 13, 12, 11, 10]);
  match(repairRunsText({ ...got, recordCodes: [] }), /3 older runs left out; case: no repair Job was dispatched/);
});

test('recordWaitFailure adds the runs after pending before the limit, and leaves the message unchanged without them', () => {
  const base = {
    fixture: { name: 'invalid-config', n: 803 },
    cause: 'never finished',
    pendingAt: T0,
    now: T0 + 15 * MIN,
    issue: 'open',
    record: undefined,
    states: 'none',
    limit: { by: 'stage' as const, deadlineMs: 15 * MIN },
  };
  const without = recordWaitFailure(base);
  doesNotMatch(without, /runs after pending/);
  match(without, /Dashboard states seen: none; limit: the stage deadline of 15 min$/);
  match(recordWaitFailure({ ...base, runs: 'no run of the fixture; case: no repair Job was dispatched' }),
    /Dashboard states seen: none; runs after pending: no run of the fixture; case: no repair Job was dispatched; limit: the stage deadline of 15 min$/);
});

test('replyStep previews the reply before sending it, and sends directly when the dialog has no preview step (R9.21, R9.54)', () => {
  deepEqual(replyStep(['Cancel', 'Preview reply', 'Close']), { kind: 'preview', name: 'Preview reply' });
  deepEqual(replyStep(['Send reply', 'Preview reply', 'Cancel']), { kind: 'preview', name: 'Preview reply' });
  for (const name of ['Submit', 'Confirm', 'Send reply', 'Apply', 'Proceed'])
    deepEqual(replyStep(['Cancel', name, 'Close']), { kind: 'submit', name });
  equal(replyStep(['Cancel', 'Close', '(unnamed)']), undefined);
  equal(replyStep(['Back', 'Dismiss']), undefined);
  equal(replyStep([]), undefined);
});

test('stepsLine finds the dialog step list among its elements and ignores ordinary text', () => {
  // The dialog's own text and an enclosing section hold the list too; the innermost element is the list.
  const dialog = '排除 #802 Inputs › Preview › Progress › Read-back Choose an option';
  const section = 'Inputs › Preview › Progress › Read-back Choose an option';
  equal(
    stepsLine([dialog, '排除 #802', section, '  Inputs ›  Preview › Progress › Read-back ', 'Inputs', 'Choose an option']),
    'Inputs › Preview › Progress › Read-back',
  );
  equal(stepsLine(['Inputs > Progress > Read-back']), 'Inputs > Progress > Read-back');
  equal(stepsLine(['Option 1 › recommended', 'Reply in your own words']), undefined);
  equal(stepsLine(['']), undefined);
  equal(stepsLine([]), undefined);
});

test('replyConfirmMissing names the dialog state when no confirm step appears after the preview (R9.54, R1.14)', () => {
  const base = {
    where: 'the 「排除」 dialog of #802',
    steps: 'Inputs › Preview › Progress › Read-back',
    heading: '排除 #802',
    buttons: ['Cancel', 'Preview reply', 'Close'],
    preview: { name: 'Preview reply', elapsedMs: 31_200 },
    waitedMs: REPLY_CONFIRM_MS + 1_200,
    text: `Inputs › Preview › Progress › Read-back\n${'y'.repeat(1000)}`,
  };
  const m = replyConfirmMissing(base);
  match(m, /^expected a submit or confirm control \(.*submit.* or .*confirm.*\) in the 「排除」 dialog of #802; observed none within 31 s after clicking "Preview reply" 31 s ago/);
  match(m, /step list "Inputs › Preview › Progress › Read-back"/);
  match(m, /heading "排除 #802"/);
  match(m, /buttons shown: "Cancel", "Preview reply", "Close"/);
  match(m, /dialog: "Inputs › Preview/);
  ok(!m.includes('y'.repeat(400)));
  doesNotMatch(m, /Timeout|exceeded/);

  const bare = replyConfirmMissing({ ...base, steps: undefined, heading: undefined, buttons: undefined, preview: undefined, waitedMs: 15_000 });
  match(bare, /observed none within 15 s with no preview control clicked/);
  match(bare, /no step list shown/);
  match(bare, /heading none/);
  match(bare, /the buttons shown could not be read/);

  const c = new Checks();
  c.fail('R9.54', m);
  match(c.outcome('ok').reason, /^R9\.54: expected a submit or confirm control/);
});

// ---- The post-decision R9.54 check: shown state and pending marker, and where a removal was lost ----

const READ_AT = Date.parse('2026-11-30T10:00:00Z');
const shownRead = (text: string, linkTexts: string[] = []): ElementRead => ({ present: true, text, linkTexts });
const RECORD_LINK = 'pending comment of #1207';
const clearedText = `Fix the storage format #1207 Shape Deliver Done paused Resume 排除 ${RECORD_LINK}`;
const stillWaiting = `Fix the storage format #1207 pending Waiting for your choice: the Issue leaves the storage format open 排除 ${RECORD_LINK}`;
const late = (read: ElementRead) => ({ marker: 'repo view, update marker live, so it was not refreshed', read, at: READ_AT + 5000 });

test("the record link's wording with no pending marker counts as cleared (R9.54)", () => {
  const r = shownRead(clearedText, ['#1207', RECORD_LINK]);
  equal(resolutionCleared(r), true);
  const s = shownResolution(r);
  equal(s.pendingMarker, false);
  equal(s.anyState, false);
  doesNotMatch(s.judged, /pending/i);
});

test('a 等你選擇 state still shown is not cleared, nor is a missing or empty element (R9.52, R9.54)', () => {
  equal(resolutionCleared(shownRead(stillWaiting, ['#1207', RECORD_LINK])), false);
  equal(resolutionCleared(shownRead('Fix the storage format 等你選擇 排除', [])), false);
  equal(shownResolution(shownRead('Fix it 等你選擇', [])).state, 'choose');
  equal(resolutionCleared({ present: false, text: '', linkTexts: [] }), false);
  equal(resolutionCleared(shownRead('   ', [])), false);
  match(resolutionShown(shownRead(stillWaiting, [RECORD_LINK])), /state 等你選擇 and the pending marker/);
  equal(resolutionShown({ present: false, text: '', linkTexts: [] }), 'no element drawn');
});

test('the post-decision verdict names GitHub when it still had pending, with its runs (R1.14)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pending', 'pause'], runs: 'no run of the fixture; case: no repair Job was dispatched' },
    server: { ...shownRead(stillWaiting, [RECORD_LINK]), at: READ_AT },
    late: late(shownRead(stillWaiting, [RECORD_LINK])),
  });
  match(v, /^verdict: GitHub still had pending; GitHub labels after the window: pending, pause; runs: no run of the fixture/);
  match(v, /original page \(repo view, update marker live/);
  doesNotMatch(v, /late:/);
});

test('the post-decision verdict names the server data when a fresh page still shows pending (R1.14)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pause'] },
    server: { ...shownRead(stillWaiting, [RECORD_LINK]), at: READ_AT },
    late: late(shownRead(stillWaiting, [RECORD_LINK])),
  });
  match(v, /^verdict: server data still shows pending; GitHub labels after the window: pause; server data \(a fresh page on the same Dashboard at 2026-11-30T10:00:00\.000Z\): state 等你選擇 and the pending marker: "/);
});

test('the post-decision verdict names the original page when the server data cleared it (R1.14)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pause'] },
    server: { ...shownRead(clearedText, [RECORD_LINK]), at: READ_AT },
    late: late(shownRead(stillWaiting, [RECORD_LINK])),
  });
  match(v, /^verdict: server data cleared it but the original page did not redraw; /);
  match(v, /server data .*: no state and no pending marker/);
});

test('the post-decision verdict is unreadable when GitHub or the server data cannot be read (R1.14)', () => {
  const page = late(shownRead(stillWaiting, [RECORD_LINK]));
  match(
    postDecisionVerdict({ github: { unreadable: 'HTTP 502' }, server: { ...shownRead(clearedText), at: READ_AT }, late: page }),
    /^verdict: unreadable: GitHub read failed: HTTP 502; GitHub labels unreadable: HTTP 502/,
  );
  match(
    postDecisionVerdict({
      github: { labels: ['pause'] },
      server: { unreadable: 'a fresh page on http://127.0.0.1:1/ offered no repo view within 20 s: "Sign in"' },
      late: page,
    }),
    /^verdict: unreadable: a fresh page on http:\/\/127\.0\.0\.1:1\/ offered no repo view within 20 s: "Sign in"; /,
  );
  match(
    postDecisionVerdict({ github: { labels: ['pause'] }, server: { present: false, text: '', linkTexts: [], at: READ_AT }, late: page }),
    /^verdict: unreadable: the fresh page drew no element for the fixture; .*server data .*: no element drawn/,
  );
});

test('a change the original page shows only on its extra read is still a failure, named as late (R9.54, R9.24)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pause'] },
    server: { ...shownRead(clearedText, [RECORD_LINK]), at: READ_AT },
    late: late(shownRead(clearedText, [RECORD_LINK])),
  });
  match(v, /^verdict: server data cleared it but the original page did not redraw; /);
  match(v, /; late: the original page showed the change only at 2026-11-30T10:00:05\.000Z, after the 90 s window$/);
});

test('a missing 「排除」 names the collapsed row, how opening it went, the buttons and the state (R9.53)', () => {
  const m = repairControlMissing({
    where: 'the own-words fixture #1208',
    drawn: true,
    collapsed: true,
    opened: 'click failed',
    buttons: [],
    state: 'state 等你選擇 and the pending marker',
  });
  equal(
    m,
    'expected a 「排除」 button in the own-words fixture #1208; observed none; the element was a collapsed row; opening it: click failed; no buttons shown; state shown: state 等你選擇 and the pending marker',
  );
  match(
    repairControlMissing({ where: 'x', drawn: false, collapsed: false, opened: 'not tried', buttons: undefined, state: 'no element drawn' }),
    /the element was not drawn; opening it: not tried; the buttons shown could not be read; state shown: no element drawn$/,
  );
});

// A window lost to the harness's GitHub rate-limit waits is run state, not an R9.52 verdict (R1.14).
const rlWait = (startedAt: number, ms: number, path = '/repos/o/exec/issues/1228/comments'): RateLimitWaited => ({
  method: 'GET',
  path,
  status: 403,
  startedAt,
  ms,
  until: startedAt + ms,
});
const fixture1228 = { name: 'invalid-config', n: 1228 };

test('a RateLimitedWait from the pending wait is recorded as run state with the fixture, not as R9.52', async () => {
  let t = T0;
  const tracker = createRateLimitTracker();
  const rl: ScenarioRateLimits = { spent: [], rateLimits: tracker, workEndsAt: T0 + 40 * MIN, by: 'budget' };
  const what = '#1228 to get pending and a comment after its Job was refused';
  const pending = boundedWait(waitBudget(15 * MIN, rl.workEndsAt, T0), 15 * MIN, what, rl);
  equal(pending.extendUntil, T0 + 20 * MIN);
  const error = await waitFor(
    async () => {
      // The client's wait inside the read: 1575 s, until the limit resets.
      tracker.record(rlWait(t, 1575_000));
      t += 1575_000;
      return { labels: [] as string[] };
    },
    (x) => x.labels.includes('pending'),
    { what, ...pending, intervalMs: 20_000, now: () => t, sleep: async (ms) => void (t += ms) },
  ).catch((e: unknown) => e);
  ok(error instanceof RateLimitedWait);
  deepEqual(rl.spent, [rlWait(T0, 1575_000)]);
  const c = new Checks();
  const causes: string[] = [];
  await recordFixtureFailure(new AbortController().signal, c, fixture1228, error, async (cause) => {
    causes.push(cause);
    return 'the invalid-config fixture #1228 reached no finished resolution record: …';
  });
  const reason = c.outcome('ok').reason;
  match(reason, /^run state: the invalid-config fixture #1228 got no full window: the wait for #1228 to get pending/);
  match(reason, new RegExp(`GET /repos/o/exec/issues/1228/comments waited 1575 s until ${new Date(T0 + 1575_000).toISOString()}`));
  doesNotMatch(reason, /R9\.52/);
  equal(causes.length, 1);
});

test('a wait failure not caused by rate limiting is still recorded under R9.52 with its own cause', async () => {
  const c = new Checks();
  await recordFixtureFailure(undefined, c, fixture1228, new Error('#1228 got no pending with a comment within 15 min: timed out'), async (cause) => `observed: ${cause}`);
  match(c.outcome('ok').reason, /^R9\.52: observed: #1228 got no pending with a comment within 15 min: timed out$/);
  const aborted = new AbortController();
  aborted.abort(new Error('work limit'));
  const after = new Checks();
  await rejects(recordFixtureFailure(aborted.signal, after, fixture1228, rateLimitedNotStarted('x', [rlWait(T0, MIN)], 'b'), async () => ''), /work limit/);
  equal(after.failed, false);
});

test('awaitRecord passes a RateLimitedWait on whole, without comment text', async () => {
  const s = scripted([issueState([recordComment(UNFINISHED, 60_000)])]);
  const cut = [rlWait(T0 - 30 * MIN, 26 * MIN, '/repos/o/exec/issues/9/events')];
  const err = await awaitRecord(s.read, 9, T0, { ...s.options, deadlineMs: 5 * MIN, cutBy: cut }).catch((e: unknown) => e);
  ok(err instanceof RateLimitedWait);
  match(err.message, /^run state: the wait for a finished resolution record on #9 timed out after 300 s/);
  doesNotMatch(err.message, /last seen/);
});

test('a later wait the work bound does not start is run state when earlier rate-limit time covers the shortfall', () => {
  const rl: ScenarioRateLimits = { spent: [rlWait(T0 - 40 * MIN, 26 * MIN)], workEndsAt: T0 + 15 * MIN, by: 'budget' };
  const b = waitBudget(15 * MIN, rl.workEndsAt, T0);
  ok(b.ms <= 0);
  throws(
    () => boundedWait(b, 15 * MIN, 'a finished resolution record on #1228', rl),
    (e: unknown) =>
      e instanceof RateLimitedWait &&
      /^run state: the wait for a finished resolution record on #1228 was not started: .*waited 1560 s until .*; the wait was not started for lack of harness budget: 15 min left/.test(e.message),
  );
  // A bound that cuts a started wait short passes the earlier waits on as cutBy.
  const shorter = waitBudget(15 * MIN, T0 + 30 * MIN, T0);
  deepEqual(boundedWait(shorter, 15 * MIN, 'x', { ...rl, workEndsAt: T0 + 30 * MIN }).cutBy, rl.spent);

  const c = new Checks();
  recordNotStarted(c, rl.spent, 15 * MIN, b.ms, 'the invalid-config fixture', notReached('invalid-config', undefined, b.leftMs));
  match(c.outcome('ok').reason, /^run state: the wait for the invalid-config fixture was not started: .*; the invalid-config fixture was not reached for lack of harness budget/);
});

test('without recorded rate-limit time, or with too little, a budget cut is still the R9.52 budget text', () => {
  const b = waitBudget(15 * MIN, T0 + 15 * MIN, T0);
  for (const spent of [[], [rlWait(T0 - 40 * MIN, 5 * MIN)]]) {
    const rl: ScenarioRateLimits = { spent, workEndsAt: T0 + 15 * MIN, by: 'budget' };
    throws(
      () => boundedWait(b, 15 * MIN, 'x', rl),
      (e: unknown) => e instanceof Error && !(e instanceof RateLimitedWait) && e.message === waitNotStarted(b.leftMs),
    );
    const c = new Checks();
    recordNotStarted(c, spent, 15 * MIN, b.ms, 'the invalid-config fixture', notReached('invalid-config', undefined, b.leftMs));
    match(c.outcome('ok').reason, /^R9\.52: the invalid-config fixture was not reached for lack of harness budget/);
  }
  // A full-length bound without rate-limit time keeps today's deadline and no cut.
  const full = boundedWait(waitBudget(15 * MIN, undefined, T0), 15 * MIN, 'x', { spent: [], by: 'budget' });
  equal(full.deadlineMs, 15 * MIN);
  equal(full.extendUntil, undefined);
  equal(full.cutBy, undefined);
});
