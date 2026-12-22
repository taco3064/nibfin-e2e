import { deepEqual, doesNotMatch, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  autoProblem,
  causeShown,
  chooseDialogProblems,
  controlsFromAriaSnapshot,
  decisionOption,
  dialogAfterSubmit,
  decisionStopNotExercised,
  elementMissing,
  LAG_MS,
  latestPending,
  needsExpected,
  nextStepActions,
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
  servedIssue,
  shownResolution,
  shownState,
  stateOfRecord,
} from '../../scenarios/dashboard/checks.ts';
import type { ElementRead, LabelEvent, ServedIssue, ServerRead } from '../../scenarios/dashboard/checks.ts';
import {
  awaitRecord,
  boundedWait,
  decisionStateText,
  cutBy,
  failUnlessAborted,
  fixtureJobs,
  logQuote,
  removeInvalidConfig,
  notReached,
  RECORD_RESERVE_MS,
  REPLY_CONFIRM_MS,
  openerSkipped,
  replyConfirmMissing,
  replyStep,
  RESOLUTION_LIMIT_MS,
  recordFixtureFailure,
  recordNotStarted,
  recordWaitFailure,
  repairCase,
  repairJobsText,
  jobsAfterPending,
  stepsLine,
  waitBudget,
  waitLimit,
  waitNotStarted,
} from '../../scenarios/dashboard/resolution.ts';
import type { IssueRead, ScenarioRateLimits } from '../../scenarios/dashboard/resolution.ts';
import { RateLimitedWait, rateLimitedNotStarted, waitFor } from '../../scenarios/lib/wait.ts';
import type { RateLimitWaited } from '../../src/host/github.ts';
import { createRateLimitTracker } from '../../src/host/ratelimit.ts';
import { defineScenario, escapeRe } from '../../scenarios/dashboard/support.ts';
import { Checks } from '../../scenarios/lib/analysis.ts';
import type { Comment } from '../../scenarios/lib/analysis.ts';
import type { IssueJob } from '../../scenarios/lib/issue-jobs.ts';
import { jobId } from './nibfin-host.ts';
import { OLD_SETTINGS_FILE, SETTINGS_FILE } from '../../scenarios/lib/files.ts';
import { writeMainFiles } from '../../scenarios/lib/fixture.ts';
import { idleWorker } from './fake.ts';
import { mainFiles, setup } from './kit.ts';
import type { Kit as IssueKit } from '../../scenarios/lib/issue-kit.ts';
import { parseRecord, resolutionRecord } from '../../scenarios/lib/resolution.ts';
import type { RunContext } from '../../src/types.ts';

const T0 = Date.parse('2026-11-28T10:00:00Z');

/** Whether an Issue may show 自動排除中: `autoProblem` finds nothing wrong. */
const autoEligible = (...args: Parameters<typeof autoProblem>) => autoProblem(...args) === undefined;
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
  '原因：The repository .nibfin/settings.json is invalid, so Core refused the Job.',
  '後續建議：',
  '1. Fix `tools` in .nibfin/settings.json to a list.',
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
      '需要你處理 The repository .nibfin/settings.json is…',
      'The repository .nibfin/settings.json is invalid, so Core refused the Job.',
    ),
    true,
  );
  equal(causeShown('等你選擇 · 半數如何進位是產品決策，交給 Owner', '半數如何進位是產品決策，交給 Owner。'), true);
  equal(causeShown('something else', 'The repository .nibfin/settings.json is invalid'), false);
  equal(causeShown('anything', ''), false);
  deepEqual(nextStepLines(HANDLE), ['Fix `tools` in .nibfin/settings.json to a list.', 'Run `gh nibfin resume`.']);
  deepEqual(
    nextStepLines('<!-- nibfin:repair -->\n## 後續建議\n- 修正 `.nibfin/settings.json`\n- 執行 resume\n## 依據\n- run 1'),
    ['修正 `.nibfin/settings.json`', '執行 resume'],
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
  match(why, new RegExp(escapeRe(pend.html_url)));
  match(why, /classed 維運或人為操作 with no options/);
  match(why, new RegExp(`finished record ${escapeRe(r.url)}`));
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

test('recordWaitFailure names the fixture, pending age, labels and jobs, the record, the states and the limit', () => {
  const record = resolutionRecord(
    [recordComment(`<!-- nibfin:repair -->\n${'x'.repeat(400)}<!-- hidden -->TAIL`, 60_000)],
    T0,
  );
  const issue = 'o/exec#668 open [scope, pending] jobs: shape success, repair running';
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
  match(m, /issue: o\/exec#668 open \[scope, pending\] jobs: shape success, repair running/);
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
    writes.push('putFile .nibfin/settings.json');
  }, /harness budget of 190 min ran out/);
  deepEqual(writes, []);
  equal(after.failed, false);
});

// The jobs after pending, named when a record wait ends without a finished record (R9.52, R4.40, R1.14).
const EXEC = 'o/exec';
const job = (id: number, stage: string, started: number, extra: Partial<IssueJob> = {}): IssueJob => ({
  id: jobId(id),
  repo: EXEC,
  issue: 803,
  stage,
  state: 'done',
  host: 'desk-1a2b3c4d',
  startedAt: at(started),
  endedAt: at(started + 1000),
  result: 'success',
  ...extra,
});
const reader = (jobs: IssueJob[], logs: Record<number, string | Error> = {}, queued: number | null = 0) => {
  const read: string[] = [];
  return {
    read,
    r: {
      repo: EXEC,
      jobs: async () => ({ jobs, worker: idleWorker(), ...(queued === null ? {} : { queued }) }),
      log: async (id: string) => {
        read.push(id);
        const l = logs[Number(id.slice(-12))];
        if (l instanceof Error) throw l;
        return l ?? '';
      },
      secrets: [],
    },
  };
};
const BEFORE_REPAIR = [job(11, 'route', MIN), job(12, 'shape', 2 * MIN, { result: 'CONFIG_INVALID', exitCode: 1 }), job(13, 'route', 3 * MIN)];

test('fixtureJobs keeps repair and unknown stage words and drops other Issues and jobs before pending', () => {
  const jobs = [
    job(3, 'triage', 2 * MIN),
    job(1, 'route', -MIN),
    job(2, 'repair', MIN),
    job(4, 'route', 3 * MIN, { issue: 804 }),
    job(5, 'route', 4 * MIN, { repo: 'o/peer' }),
  ];
  deepEqual(fixtureJobs(jobs, EXEC, 803, T0).map((j) => j.stage), ['repair', 'triage']);
  deepEqual(fixtureJobs(jobs, EXEC, 803, undefined).map((j) => j.stage), ['route', 'repair', 'triage']);
});

test('logQuote strips timestamps and ANSI codes, redacts secrets before the cut and keeps two distinct lines', () => {
  const secret = 'S3CRET-VALUE';
  const log = [
    '2026-11-28T10:00:01.1234567Z \x1b[31mError\x1b[0m: CONFIG_INVALID .nibfin/settings.json: "agents" must be an object',
    '2026-11-28T10:00:02.0000000Z unrelated line',
    `2026-11-28T10:00:03.0000000Z refused with ${secret} and ghp_${'a'.repeat(30)} ${'y'.repeat(400)}`,
    '2026-11-28T10:00:01.1234567Z \x1b[31mError\x1b[0m: CONFIG_INVALID .nibfin/settings.json: "agents" must be an object',
    '2026-11-28T10:00:04.0000000Z refused again',
  ].join('\n');
  const q = logQuote(log, [secret]);
  equal(q.length, 2);
  equal(q[0], 'Error: CONFIG_INVALID .nibfin/settings.json: "agents" must be an object');
  match(q[1] as string, /^refused with \*\*\* and <token> y+$/);
  equal(q[1]?.length, 200);
  doesNotMatch(q.join(' '), /S3CRET|ghp_/);
});

test('logQuote keeps a line whose only refusal marker is the .nibfin/settings.json name', () => {
  const q = logQuote('2026-11-28T10:00:01Z .nibfin/settings.json is invalid: "tools" must be an object\n2026-11-28T10:00:02Z unrelated line', []);
  deepEqual(q, ['.nibfin/settings.json is invalid: "tools" must be an object']);
});

test('removing the invalid config deletes both .nibfin/settings.json and a stale root .nibfin.json from main', async () => {
  const h = setup();
  await writeMainFiles(
    h.kit.github,
    EXEC,
    [
      { path: SETTINGS_FILE, content: '{"tools": 1}\n' },
      { path: OLD_SETTINGS_FILE, content: '{}\n' },
    ],
    'add',
  );
  ok(mainFiles(h, EXEC)?.has(SETTINGS_FILE));
  ok(mainFiles(h, EXEC)?.has(OLD_SETTINGS_FILE));
  await removeInvalidConfig({ gh: h.kit.github } as unknown as IssueKit, EXEC);
  equal(mainFiles(h, EXEC)?.has(SETTINGS_FILE), false);
  equal(mainFiles(h, EXEC)?.has(OLD_SETTINGS_FILE), false);
  ok(mainFiles(h, EXEC)?.has('README.md'));
  const before = h.fake.writes.length;
  await removeInvalidConfig({ gh: h.kit.github } as unknown as IssueKit, EXEC);
  equal(h.fake.writes.length, before);
});

test('with no repair job the text lists every job, says no repair Job was dispatched and names the Core next step', async () => {
  const { r, read } = reader(BEFORE_REPAIR, { 12: '2026-11-28T10:00:01Z Error: CONFIG_INVALID refused the shape Job' });
  const got = await jobsAfterPending(r, 803, T0);
  deepEqual(read, [jobId(12)]);
  equal(repairCase(got), 'none');
  const t = repairJobsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /^route job \S+011 of o\/exec#803: done on desk-1a2b3c4d, started 2026-11-28T10:01:00\.000Z, ended 2026-11-28T10:01:01\.000Z \(success\) \| /);
  match(t, /shape job \S+012 of o\/exec#803: done .* \(CONFIG_INVALID, exit code 1\); log: "Error: CONFIG_INVALID refused the shape Job"/);
  match(t, /case: no repair Job was dispatched/);
  match(t, /next step: R4\.40 has the repair stage judge by the reason code CONFIG_INVALID first, so the unfinished record is a Core repair-stage defect for taco3064\/nibfin-core$/);
  doesNotMatch(repairJobsText({ ...got, recordCodes: [] }), /next step/);
});

test('with no repair job and a queue that is not empty or not readable the case is not guessed', async () => {
  for (const queued of [1, null]) {
    const got = await jobsAfterPending(reader(BEFORE_REPAIR, {}, queued).r, 803, T0);
    equal(repairCase(got), 'unknown');
    match(repairJobsText({ ...got, recordCodes: [] }), /case: not shown, because .* the queue still holds jobs of unnamed Issues$/);
  }
});

test('a refused repair Job is named with a bounded quote of its log and the Core next step', async () => {
  const { r } = reader([...BEFORE_REPAIR, job(14, 'repair', 4 * MIN, { result: 'CONFIG_INVALID' })], {
    14: `2026-11-28T10:04:01Z CONFIG_INVALID: .nibfin/settings.json is not valid, refusing the Job ${'z'.repeat(500)}`,
  });
  const got = await jobsAfterPending(r, 803, T0);
  equal(repairCase(got), 'refused');
  const t = repairJobsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /repair job \S+014 .* \(CONFIG_INVALID\); log: "CONFIG_INVALID: \.nibfin\/settings\.json is not valid, refusing the Job z+"/);
  ok(!/z{200}/.test(t));
  match(t, /case: a repair Job was refused or failed/);
  match(t, /next step: .*Core repair-stage defect/);
});

test('a successful repair Job with an unfinished record is named without blaming the reason code', async () => {
  const { r, read } = reader([job(13, 'route', 3 * MIN), job(14, 'repair', 4 * MIN)], { 14: 'all good' });
  const got = await jobsAfterPending(r, 803, T0);
  deepEqual(read, [jobId(14)]);
  equal(repairCase(got), 'succeeded');
  const t = repairJobsText({ ...got, recordCodes: ['CONFIG_INVALID'] });
  match(t, /case: a repair Job succeeded but the record stayed unfinished/);
  doesNotMatch(t, /next step/);
});

test('a running or held repair Job is named with its state and its log is not read', async () => {
  for (const [state, code, text] of [['running', undefined, 'running'], ['held', 'RESULT_NOT_SENT', 'held with RESULT_NOT_SENT']] as const) {
    const open = { state, endedAt: undefined, result: undefined, ...(code ? { code } : {}) };
    const { r, read } = reader([job(14, 'repair', 4 * MIN, open)]);
    const got = await jobsAfterPending(r, 803, T0);
    deepEqual(read, []);
    const t = repairJobsText({ ...got, recordCodes: [] });
    match(t, new RegExp(`repair job \\S+ of o/exec#803: ${text} on desk-1a2b3c4d, started `));
    match(t, /case: a repair Job is still running or held/);
  }
});

test('unreadable jobs and logs, and a job without an id, are named, not thrown', async () => {
  const failed = { result: 'JOB_FAILED' };
  const { r, read } = reader([job(13, 'route', 3 * MIN, { ...failed, id: undefined }), job(14, 'repair', 4 * MIN, failed)], {
    14: new Error('podman exec exited 1: no log'),
  });
  const t = repairJobsText({ ...(await jobsAfterPending(r, 803, T0)), recordCodes: [] });
  deepEqual(read, [jobId(14)]);
  match(t, /route job \(id not known\) .*; log unreadable: its job id is not known, so its host log is not reachable \| repair job/);
  match(t, /repair job .*; log unreadable: podman exec exited 1: no log; case: a repair Job was refused or failed$/);

  const listFails = {
    ...r,
    jobs: async (): Promise<never> => {
      throw new Error('the job records could not be read');
    },
  };
  const none = await jobsAfterPending(listFails, 803, T0);
  equal(repairCase(none), 'unknown');
  match(repairJobsText({ ...none, recordCodes: [] }), /^jobs unreadable: the job records could not be read; case: not shown/);
  // Without the jobs, the unfinished record is not blamed on Core's repair stage.
  doesNotMatch(repairJobsText({ ...none, recordCodes: ['CONFIG_INVALID'] }), /next step/);
});

test('jobsAfterPending keeps at most 12 jobs and reads 6 logs, newest first, and says how many jobs it left out', async () => {
  const jobs = Array.from({ length: 15 }, (_, i) => job(i + 1, 'route', (i + 1) * MIN, { result: 'JOB_FAILED' }));
  const { r, read } = reader(jobs);
  const got = await jobsAfterPending(r, 803, T0);
  equal(got.entries.length, 12);
  equal(got.omitted, 3);
  deepEqual(read, [15, 14, 13, 12, 11, 10].map(jobId));
  match(repairJobsText({ ...got, recordCodes: [] }), /3 older jobs left out; case: no repair Job was dispatched/);
});

test('recordWaitFailure adds the jobs after pending before the limit, and leaves the message unchanged without them', () => {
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
  doesNotMatch(without, /jobs after pending/);
  match(without, /Dashboard states seen: none; limit: the stage deadline of 15 min$/);
  match(recordWaitFailure({ ...base, jobs: 'no job of the fixture; case: no repair Job was dispatched' }),
    /Dashboard states seen: none; jobs after pending: no job of the fixture; case: no repair Job was dispatched; limit: the stage deadline of 15 min$/);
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

const served = (issue: ServedIssue, trigger = "the view's Refresh control clicked at 2026-11-30T09:59:59.000Z"): ServerRead => ({
  trigger,
  at: READ_AT,
  issue,
});
const STATE = 'decision comment: absent; pending: still on; pending label events since the submit at x: none; jobs since the submit: no job of the fixture';

test('the post-decision verdict names GitHub when it still had pending, with the state after the decision (R1.14)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pending', 'pause'], state: STATE },
    server: served({ listed: true, labels: ['pending'], pending: true }),
    late: late(shownRead(stillWaiting, [RECORD_LINK])),
  });
  match(v, /^verdict: GitHub still had pending; GitHub labels after the window: pending, pause; decision comment: absent; pending: still on/);
  match(v, /original page \(repo view, update marker live/);
  doesNotMatch(v, /late:|repair Job succeeded/);
});

test("the post-decision verdict names the server's data when it still has pending (R1.14)", () => {
  const v = postDecisionVerdict({
    github: { labels: ['pause'] },
    server: served({ listed: true, labels: ['pending'], pending: true }),
    late: late(shownRead(stillWaiting, [RECORD_LINK])),
  });
  match(v, /^verdict: server data still has pending; GitHub labels after the window: pause; the Dashboard server's data, read through the page's own status read \(the view's Refresh control clicked at 2026-11-30T09:59:59\.000Z\) at 2026-11-30T10:00:00\.000Z: listed, labels pending, pending yes/);
});

test('the post-decision verdict names the original page when the server data cleared it (R1.14)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pause'] },
    server: served({ listed: true, labels: ['pause'], pending: false }),
    late: late(shownRead(stillWaiting, [RECORD_LINK])),
  });
  match(v, /^verdict: server data cleared it but the original page did not redraw; /);
  match(v, /listed, labels pause, pending no/);
  match(
    postDecisionVerdict({ github: { labels: [] }, server: served({ listed: true, labels: [] }), late: late(shownRead(clearedText)) }),
    /server data cleared it/,
  );
});

test('the post-decision verdict is unreadable when GitHub or the server data cannot be read or lists no pending state (R1.14)', () => {
  const page = late(shownRead(stillWaiting, [RECORD_LINK]));
  match(
    postDecisionVerdict({ github: { unreadable: 'HTTP 502' }, server: served({ listed: false }), late: page }),
    /^verdict: unreadable: GitHub read failed: HTTP 502; GitHub labels unreadable: HTTP 502/,
  );
  const github = { labels: ['pause'] };
  match(
    postDecisionVerdict({ github, server: served({ listed: false }), late: page }),
    /^verdict: unreadable: the Dashboard server's data does not list the Issue; .*: the Issue is not listed/,
  );
  match(
    postDecisionVerdict({ github, server: served({ listed: true }), late: page }),
    /^verdict: unreadable: .*lists the Issue with neither labels nor pending; .*labels not given, pending not given/,
  );
  match(
    postDecisionVerdict({
      github,
      server: { unreadable: "the Dashboard's status read answered HTTP 401 with unauthorized: no session", trigger: 'x', lastPassive: 'at 2026-11-30T09:58:00.000Z: the Issue is not listed' },
      late: page,
    }),
    /^verdict: unreadable: the Dashboard's status read answered HTTP 401 with unauthorized: no session; .*\(x\) unreadable: .*HTTP 401.*; newest earlier read: at 2026-11-30T09:58:00\.000Z: the Issue is not listed/,
  );
  const none = postDecisionVerdict({
    github,
    server: { unreadable: 'the page sent no status read for the repository within 15 s after the trigger (none (no Refresh control))', trigger: 'none (no Refresh control)' },
    late: page,
  });
  match(none, /no status read for the repository within 15 s after the trigger \(none \(no Refresh control\)\)/);
  doesNotMatch(none, /fresh page/);
});

test('a change the original page shows only on its extra read is still a failure, named as late (R9.54, R9.24)', () => {
  const v = postDecisionVerdict({
    github: { labels: ['pause'] },
    server: served({ listed: true, labels: ['pause'], pending: false }),
    late: late(shownRead(clearedText, [RECORD_LINK])),
    dialog: 'dialog after submit: closed',
  });
  match(v, /^verdict: server data cleared it but the original page did not redraw; /);
  match(v, /dialog after submit: closed; late: the original page showed the change only at 2026-11-30T10:00:05\.000Z, after the 90 s window$/);
});

test('servedIssue reads the Issue as the served status lists it (R9.54)', () => {
  const doc = {
    issues: [
      { number: 7, labels: ['pause', { name: 'pending' }], pending: true },
      { number: 8, labels: [] },
      { number: 9 },
    ],
  };
  deepEqual(servedIssue(doc, 7), { listed: true, labels: ['pause', 'pending'], pending: true });
  deepEqual(servedIssue(doc, 8), { listed: true, labels: [] });
  deepEqual(servedIssue(doc, 9), { listed: true });
  deepEqual(servedIssue(doc, 10), { listed: false });
  deepEqual(servedIssue({}, 7), { listed: false });
  deepEqual(servedIssue(undefined, 7), { listed: false });
});

const JOB = '0f6a97ff1234-abcd';
const ACTIONS = [
  'Re-run', 'Run again', 'Run repair', 'Run the fix for me', 'Retry', 'Apply fix', '',
  'Re-run job 0f6a97ff', 'Re-run log 0f6a97ff', '重新執行 0f6a97ff', 'Run 0f6a97ff', 'Run job 0f6a97ff',
  'Execute 0f6a97ff', 'Stop job 0f6a97ff', 'Resolve job 0f6a97ff', 'Approve 0f6a97ff', 'Continue 0f6a97ff',
  'Delete log 0f6a97ff', 'Run log', 'Open log',
];

test('the run-record opener is not an R9.55 action, with or without the record naming its job id (R9.53, R9.55, R4.59)', () => {
  const openers = ['Run log · job 0f6a97ff…', '執行紀錄 · 工作 0f6a97ff', 'Open log 0f6a97ff1234-abcd', 'View run record for job 0f6a97ff', 'job 0f6a97ff', '0f6a97ff'];
  deepEqual(nextStepActions([...openers, 'Close', 'Cancel', 'Resume'], JOB), []);
  deepEqual(nextStepActions(['Run log · job 0f6a97ff…', 'job 0f6a97ff', '執行紀錄 · 工作 0f6a97ff', 'View run record for job 0f6a97ff', 'Close']), []);
});

test('every other button stays an R9.55 action (R9.55)', () => {
  deepEqual(nextStepActions(ACTIONS, JOB), ACTIONS);
  deepEqual(nextStepActions([...ACTIONS, '0f6a97ff', 'Open log 0f6a97ff1234-abcd']), [...ACTIONS, '0f6a97ff', 'Open log 0f6a97ff1234-abcd']);
});

test('decisionStateText states the decision, pending events and jobs since the submit, never the repair case (R4.45, R9.54)', () => {
  const submitAt = Date.parse('2026-11-30T10:00:00Z');
  const jobs = { entries: [], omitted: 0, queued: 0 };
  const events = [
    { event: 'labeled', created_at: '2026-11-30T09:00:00Z', label: { name: 'pending' } },
    { event: 'unlabeled', created_at: '2026-11-30T10:00:20Z', label: { name: 'pending' } },
    { event: 'labeled', created_at: '2026-11-30T10:00:30Z', label: { name: 'pause' } },
  ];
  const absent = decisionStateText({ submitAt, labels: ['pending'], events: events.slice(0, 1), jobs });
  match(absent, /^decision comment: absent; pending: still on; pending label events since the submit at 2026-11-30T10:00:00\.000Z: none; jobs since the submit: no job of the fixture$/);
  const present = decisionStateText({ submitAt, decision: 'https://x/issues/1#issuecomment-5', labels: [], events, jobs });
  match(present, /decision comment: present https:\/\/x\/issues\/1#issuecomment-5; pending: removed; .*: unlabeled at 2026-11-30T10:00:20\.000Z; jobs/);
  doesNotMatch(present, /(?<!un)labeled at|pause/);
  for (const t of [absent, present]) doesNotMatch(t, /repair Job succeeded|case:/);
  match(decisionStateText({ submitAt, labels: [], events: [], jobs: { ...jobs, unreadable: 'HTTP 500' } }), /jobs unreadable: HTTP 500/);
});

test('dialogAfterSubmit names whether the dialog closed, or its step, progress and error (R9.54)', () => {
  match(dialogAfterSubmit({ visible: false, closedAt: READ_AT, status: [] }), /^dialog after submit: closed at 2026-11-30T10:00:00\.000Z$/);
  match(dialogAfterSubmit({ status: [] }), /could not be read/);
  const open = dialogAfterSubmit({
    visible: true,
    step: 'Inputs › Preview › Progress › Read-back',
    heading: 'Choose',
    status: ['Reading back…', 'Error: HTTP 403'],
    buttons: ['Close'],
    text: 'Reading back…',
  });
  match(open, /^dialog after submit: still open on step "Inputs › Preview › Progress › Read-back", heading "Choose", progress\/read-back\/error texts "Reading back…", "Error: HTTP 403", /);
  match(open, /"Close".*text "Reading back…"$/);
  match(dialogAfterSubmit({ visible: true, status: [] }), /step none shown, heading none, progress\/read-back\/error texts none/);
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

test('a missing 「排除」 adds the session, write access, loading and view when they were read (R9.53, R1.14)', () => {
  const base = { where: 'x', drawn: true, collapsed: false, opened: 'not tried' as const, buttons: [] as string[], state: 'state 等你選擇' };
  const m = repairControlMissing({ ...base, session: 'HTTP 401', writeAccess: '0 pause/resume button(s)', loading: 'header loading', view: 'repo view, update marker manual' });
  equal(m, repairControlMissing(base) + '; session: HTTP 401; write access: 0 pause/resume button(s); loading: header loading; view: repo view, update marker manual');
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

test('replyStep never takes the run-record opener as its preview or send control (R9.53, R9.54, R4.59)', () => {
  const job = '333ce742aaaa';
  deepEqual(replyStep(['Run record · job 333ce742…', 'Submit', 'Close'], job), { kind: 'submit', name: 'Submit' });
  deepEqual(replyStep(['Run record · job 333ce742…', 'Submit', 'Close']), { kind: 'submit', name: 'Submit' });
  deepEqual(replyStep(['Run log', 'Confirm']), { kind: 'submit', name: 'Confirm' });
  deepEqual(replyStep(['Run log', 'Preview reply', 'Send reply']), { kind: 'preview', name: 'Preview reply' });
  equal(replyStep(['Run log · job 0f6a97ff…', 'Close']), undefined);
  equal(replyStep(['Run record', 'Cancel']), undefined);
  deepEqual(openerSkipped(['Run log · job 0f6a97ff…', 'Close']), ['Run log · job 0f6a97ff…']);
  deepEqual(openerSkipped(['Run record', 'Submit', 'Cancel']), ['Run record']);
  deepEqual(openerSkipped(['Submit', 'Cancel']), []);
});

test('replyConfirmMissing names the buttons skipped as run-record openers (R9.54, R1.14)', () => {
  const base = {
    where: 'the dialog',
    steps: undefined,
    heading: undefined,
    buttons: ['Run log', 'Close'],
    preview: undefined,
    waitedMs: 15_000,
    text: 'x',
  };
  ok(replyConfirmMissing({ ...base, skipped: ['Run log'] }).includes('skipped as run-record opener: "Run log"'));
  ok(!replyConfirmMissing(base).includes('skipped as run-record opener'));
});
