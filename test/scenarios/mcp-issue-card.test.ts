// The mcp-issue-card scenario (Proposal R14.20, R14.41): its judges and its refusal to write without an MCP
// session.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { DECISION_OPTIONS, decisionBody, decisionScript } from '../../scenarios/dashboard/decision.ts';
import type { IssueJob } from '../../scenarios/lib/issue-jobs.ts';
import type { McpToolAnswer } from '../../scenarios/lib/mcp.ts';
import {
  answerProblems,
  autoReadProblems,
  autoRefusalProblems,
  autoViewProblems,
  blockerCountProblems,
  cardProblems,
  chooseReadProblems,
  chooseViewProblems,
  exclusionStateProblems,
  jobProblems,
  previewProblems,
  unchangedProblems,
} from '../../scenarios/mcp/issue-card-checks.ts';
import type { CardFixture, RestFixture } from '../../scenarios/mcp/issue-card-checks.ts';
import { mcpIssueCard } from '../../scenarios/mcp/issue-card.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext } from '../../src/types.ts';

type Json = Record<string, unknown>;

const f: CardFixture = { repo: 'o/exec', number: 7, role: 'blocked' };
const url = 'https://github.com/o/exec/issues/7';
const rest = (more: Partial<RestFixture> = {}): RestFixture => ({
  state: 'open',
  title: 'T',
  html_url: url,
  labels: ['scope', 'pending'],
  comments: [],
  ...more,
});
const blockedBy = [{ number: 1, state: 'OPEN' }, { number: 2, state: 'CLOSED' }];
const viewOf = (issue: Json = {}, summary: Json = {}, more: Json = {}): Json => ({
  permission: 'ADMIN',
  issues: [{ number: 7, title: 'T', url, stage: 'shape', blockedBy: [], ...issue }],
  summary: { issues: [{ number: 7, openBlockers: 0, latestRun: 'none', ...summary }] },
  liveJobs: [],
  ...more,
});

test('the decision fixture keeps its body and takes a replaced script', () => {
  equal(decisionBody('a'), decisionBody('a', decisionScript('a')));
  const script = decisionScript('a');
  ok(decisionBody('a', { ...script, repair: { ...script.repair, delay: 1200 } }).includes('1200'));
});

test('the card has the title, link, stage and open blocker count GitHub gives', () => {
  const blockers = { open: 1, closed: 2 };
  const listed = rest({ blockedBy: [{ number: 1, state: 'open' }, { number: 2, state: 'closed' }] });
  deepEqual(cardProblems(viewOf({ blockedBy }, { openBlockers: 1 }), f, listed, blockers), []);
  match(cardProblems(viewOf({ title: 'U' }), f, rest()).join(), /has title "U"/);
  match(cardProblems(viewOf({ url: 'x' }), f, rest()).join(), /has url "x"/);
  match(cardProblems(viewOf({ stage: 'done' }), f, rest()).join(), /has stage "done"/);
  match(cardProblems(viewOf({ blockedBy }, { openBlockers: 2 }), f, listed, blockers).join('; '), /openBlockers 2, but blockedBy.*GitHub lists 1.*expected 1/);
  match(cardProblems(viewOf({ blockedBy: [blockedBy[0]] }, { openBlockers: 1 }), f, listed, blockers).join(), /blocker #2 as CLOSED/);
  match(cardProblems({ issues: [], summary: {} }, f, rest()).join('; '), /not listed in issues.*summary\.issues/);
  deepEqual(blockerCountProblems(viewOf({ blockedBy }, { openBlockers: 1 })), []);
  match(blockerCountProblems(viewOf({ blockedBy })).join(), /#7 has openBlockers 0, but 1 OPEN/);
});

const at = (n: number) => `2026-12-13T10:0${n}:00Z`;
const job = (n: number, more: Json = {}): Json => ({ stage: 'shape', result: 'success', startedAt: at(n - 1), endedAt: at(n), ...more });
const record = (n: number, result = 'success'): IssueJob => ({
  repo: 'o/exec',
  issue: 7,
  stage: 'shape',
  state: 'done',
  result,
  startedAt: at(n - 1),
  endedAt: at(n),
});
const idle = { before: undefined, after: undefined };

test('the latest job is the newest record and a running job is shown', () => {
  const view = viewOf({ jobs: [job(5), job(3)] });
  deepEqual(jobProblems(view, f, [record(3), record(5)], [record(5), record(3)], idle), { problems: [], notReached: [] });
  match(jobProblems(viewOf({ jobs: [job(3), job(5)] }), f, [record(3)], [record(3)], idle).problems.join(), /not newest first/);
  match(jobProblems(view, f, [record(5, 'X')], [record(5, 'X')], idle).problems.join(), /newest Worker record/);
  match(jobProblems(viewOf({ jobs: [{ stage: 'shape' }] }), f, [], [], idle).problems.join(), /without a stage, result and ISO times/);
  const changed = jobProblems(view, f, [record(3)], [record(5)], idle);
  deepEqual(changed.problems, []);
  match(changed.notReached.join(), /changed while the view was read/);

  const live = { before: 'repair', after: 'repair' };
  const running = viewOf({ jobs: [] }, { latestRun: 'running' }, { liveJobs: [{ issue: 7, state: 'running', stage: 'repair' }] });
  deepEqual(jobProblems(running, f, [], [], live, true), { problems: [], notReached: [] });
  match(jobProblems(viewOf({ jobs: [] }), f, [], [], live, true).problems.join('; '), /liveJobs shows.*latestRun "none"/);
  equal(jobProblems(running, f, [], [], { before: 'repair', after: undefined }, true).notReached.length, 1);
  match(jobProblems(running, f, [], [], idle).problems.join(), /no job of it runs/);
});

test('a successful route job is not the latest job', () => {
  const routed = (n: number, result = 'success'): IssueJob => ({ ...record(n, result), stage: 'route' });
  const failed = record(3, 'AGENT_RUN_FAILED');
  const records = [failed, routed(5)];
  const shown = (...jobs: Json[]) => jobProblems(viewOf({ jobs }), f, records, records, idle);
  deepEqual(shown(job(3, { result: 'AGENT_RUN_FAILED' })), { problems: [], notReached: [] });
  match(shown(job(5, { stage: 'route' })).problems.join(), /newest job .*"route".*newest Worker record is .*AGENT_RUN_FAILED/);

  const failedRoute = [failed, routed(5, 'JOB_FAILED')];
  const view = viewOf({ jobs: [job(5, { stage: 'route', result: 'JOB_FAILED' })] });
  deepEqual(jobProblems(view, f, failedRoute, failedRoute, idle).problems, []);

  const only = [routed(5)];
  deepEqual(jobProblems(viewOf({ jobs: [] }), f, only, only, idle), { problems: [], notReached: [] });
  const given = jobProblems(viewOf({ jobs: [job(5, { stage: 'route' })] }), f, only, only, idle);
  match(given.problems.join(), /no Worker record counts as the newest finished job/);
});

test('the card job and the record are compared by the whole second of their end', () => {
  const ended = (endedAt: string, more: Partial<IssueJob> = {}): IssueJob => ({ ...record(5), endedAt, ...more });
  const view = viewOf({ jobs: [job(5, { endedAt: '2026-12-13T10:05:00.661Z' })] });
  const judge = (before: IssueJob, after = before) => jobProblems(view, f, [before], [after], idle);
  deepEqual(judge(record(5)), { problems: [], notReached: [] });
  deepEqual(judge(record(5), ended('2026-12-13T10:05:00.999Z')), { problems: [], notReached: [] });
  for (const other of [ended('2026-12-13T10:05:01Z'), ended(at(5), { stage: 'repair' }), ended(at(5), { result: 'X' })])
    match(judge(other).problems.join(), /o\/exec#7 \(blocked\) has newest job .*10:05:00\.661Z.*newest Worker record is /);
});

const options = (recommended: number[]) => DECISION_OPTIONS.map((o, i) => ({ title: o.title, recommended: recommended.includes(i + 1) }));
const chooseView = (repair: Json = {}, more: Json = {}) =>
  viewOf({ pending: true, repair: { state: 'choose', record: 'r', options: options([1]), ...repair } }, { state: 'choose' }, more);
const chooseRead = (more: Json = {}): Json => ({
  state: 'choose',
  options: options([1]),
  record: { ref: 'abc' },
  you: { can_answer: true },
  ...more,
});

test('a waiting choice lists the two options with only the first recommended, to a writer', () => {
  deepEqual(chooseViewProblems(chooseView(), f, 'r'), []);
  deepEqual(chooseReadProblems(chooseRead(), f), []);
  match(chooseReadProblems(chooseRead({ options: options([2]) }), f).join(), /recommends option\(s\) \[2\]/);
  match(chooseReadProblems(chooseRead({ options: options([]) }), f).join(), /recommends option\(s\) \[\]/);
  match(chooseViewProblems(chooseView({ options: undefined }), f, 'r').join(), /has options \[\]/);
  match(chooseViewProblems(chooseView(), f, 'other').join(), /repair\.record/);
  match(chooseReadProblems(chooseRead({ record: {} }), f).join(), /record\.ref absent/);
  match(chooseReadProblems(chooseRead({ you: { can_answer: false } }), f).join(), /can_answer false/);
  match(chooseViewProblems(chooseView({}, { permission: 'READ' }), f, 'r').join(), /permission "READ"/);
});

test('the exclusion read names the state as view_repo does', () => {
  deepEqual(exclusionStateProblems(chooseRead(), f, 'choose'), []);
  deepEqual(exclusionStateProblems({ state: 'repairing' }, f, 'repairing'), []);
  match(exclusionStateProblems(chooseRead({ state: 'waiting-for-choice' }), f, 'choose').join(), /state "waiting-for-choice", expected "choose"/);
  match(exclusionStateProblems({ state: 'needs-person' }, f, 'repairing').join(), /state "needs-person", expected "repairing"/);
});

const tool = (more: Partial<McpToolAnswer>): McpToolAnswer => ({
  call: 'POST /mcp tools/call exclusion',
  status: 200,
  start: '',
  isError: false,
  text: '',
  ...more,
});

test('an Issue in 自動排除中 is shown and refuses an answer', () => {
  deepEqual(autoViewProblems(viewOf({ repair: { state: 'repairing', reason: 'why' } }), f), []);
  match(autoViewProblems(viewOf({ repair: { state: 'choose', reason: 'why', options: options([1]) } }), f).join('; '), /"choose".*expected none/);
  deepEqual(autoReadProblems({ state: 'repairing', options: [] }, f), []);
  match(autoReadProblems({ state: 'choose', options: options([1]) }, f).join('; '), /has options .*expected none/);
  deepEqual(autoRefusalProblems(tool({ isError: true, structuredContent: { code: 'NOT_WAITING_FOR_CHOICE' } }), f), []);
  deepEqual(autoRefusalProblems(tool({ isError: true, text: 'NOT_WAITING_FOR_CHOICE: repairing' }), f), []);
  match(autoRefusalProblems(tool({ structuredContent: { ref: 'abc' } }), f).join(), /got an answer: \{"ref":"abc"\}/);
  match(autoRefusalProblems(tool({ isError: true, structuredContent: { code: 'NOT_PENDING' } }), f).join(), /NOT_PENDING/);
});

const marker = '<!-- nibfin:decision option=1 -->\nChose option 1.';
const preview = (comment: string) =>
  tool({ structuredContent: { ref: 'abc', changes: [{ item: 'decision', comment }, { item: 'pending', after: 'removed' }] } });

test('a preview shows the decision comment as answered and the removal of pending', () => {
  deepEqual(previewProblems(preview(marker), { option: 1 }), []);
  deepEqual(previewProblems(preview('my words'), { reply: ' my words ' }), []);
  match(previewProblems(preview('Chose it.'), { option: 1 }).join(), /does not choose option 1/);
  match(previewProblems(preview('other words'), { reply: 'my words' }).join(), /not the reply as written/);
  match(previewProblems(tool({ structuredContent: { changes: [] } }), { option: 1 }).join('; '), /ref absent.*absent.*after absent/);
  match(previewProblems(tool({ isError: true, text: 'RECORD_CHANGED' }), { option: 1 }).join(), /expected a preview/);
});

const answered = (readBack: Json = {}) =>
  tool({
    structuredContent: {
      comment: { id: 9, url: 'u' },
      labels_removed: ['pending'],
      read_back: { decision: { confirmed: true }, labels: { confirmed: true, remaining: [] }, ...readBack },
    },
  });
const written = (body: string, author = 'Owner', labels = ['scope']) => rest({ labels, comments: [{ id: 9, body, author }] });

test('the answer is written and read back as GitHub has it', () => {
  deepEqual(answerProblems(answered(), { option: 1 }, written(marker), 'owner'), []);
  deepEqual(answerProblems(answered(), { reply: 'my words' }, written('my words'), 'owner'), []);
  match(answerProblems(answered(), { option: 1 }, written(marker, 'Owner', ['pending']), 'owner').join('; '), /still has pending.*disagrees/);
  match(answerProblems(answered(), { option: 1 }, written(marker, 'else'), 'owner').join('; '), /is by "else".*disagrees/);
  match(answerProblems(answered(), { reply: 'my words' }, written('<!-- nibfin:decision option=1 -->\nmy words'), 'owner').join(), /option marker/);
  const unconfirmed = answered({ decision: { confirmed: false } });
  match(answerProblems(unconfirmed, { option: 1 }, written(marker), 'owner').join('; '), /expected confirmed.*disagrees/);
  match(answerProblems(tool({ isError: true, text: 'NOT_PENDING' }), { option: 1 }, written(marker), 'owner').join(), /expected a written answer/);
});

test('a preview or a refusal writes nothing', () => {
  deepEqual(unchangedProblems(rest(), rest()), []);
  match(unchangedProblems(rest(), written(marker, 'Owner', ['scope'])).join('; '), /0 comment\(s\) before.*removed pending/);
});

test('a Worker that refuses the token is a precondition not reached, before any write', async () => {
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch: async () => new Response('unauthorized', { status: 401 }),
  } as unknown as HostServices;
  // The context has no GitHub client, so a write would throw.
  const out = await mcpIssueCard(host).run({ signal: new AbortController().signal } as unknown as RunContext);
  equal(out.status, 'failed');
  ok(out.reason.startsWith('precondition not reached: '), out.reason);
  match(out.reason, /returned 401/);
});
