// The mcp-status scenario (Proposal R14.17, R14.19, R14.23, R14.37): its judges and its refusal to write
// without an MCP session.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { IssueJob } from '../../scenarios/lib/issue-jobs.ts';
import {
  compatibleValidator,
  expectedStage,
  fixtureStageProblems,
  issueProblems,
  localOnlyProblems,
  needsYouProblems,
  repeatedProblems,
  summaryProblems,
} from '../../scenarios/mcp/status-checks.ts';
import type { Fixture } from '../../scenarios/mcp/status-checks.ts';
import { mcpStatus } from '../../scenarios/mcp/status.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext } from '../../src/types.ts';

test('the stage comes from the labels alone, in any case', () => {
  const cases: [string[], string | null][] = [
    [[], null],
    [['request'], 'scope'],
    [['shaped', 'delivered'], null],
    [['Request', 'shaped'], 'scope'],
    [['scope'], 'shape'],
    [['scope', 'request'], 'shape'],
    [['Scope', 'Shaped'], 'deliver'],
    [['scope', 'delivered'], 'done'],
    [['scope', 'shaped', 'DELIVERED'], 'done'],
  ];
  for (const [labels, stage] of cases) equal(expectedStage(labels), stage, labels.join());
});

const closed = (properties: object, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  oneOf: [{ $ref: '#/$defs/status.PersonView' }, { $ref: '#/$defs/status.RepoView' }],
  $defs: {
    'status.Issue': closed({ number: { type: 'integer' }, pause: { type: 'boolean' } }, ['number', 'pause']),
    'status.PersonView': closed({ repos: { type: 'array' }, host: { type: 'object' } }, ['host', 'repos']),
    'status.RepoView': closed(
      {
        host: { type: 'object' },
        repo: { type: 'string' },
        issues: { type: ['array', 'null'], items: { $ref: '#/$defs/status.Issue' } },
        permission: { type: ['string', 'null'] },
        nibfinRepos: { type: ['array', 'null'] },
      },
      ['host', 'repo', 'issues', 'permission', 'nibfinRepos'],
    ),
  },
};

test('a compatible answer may add fields and omit the local ones, but keeps every field the schema has', () => {
  const validate = compatibleValidator(schema, 'RepoView');
  const view = { repo: 'o/r', issues: [{ number: 1, pause: false, stage: 'shape' }], permission: null, nibfinRepos: [], summary: {} };
  deepEqual(validate(view), []);
  match(validate({ ...view, repo: 1 }).join(), /\/repo must be string/);
  match(validate({ ...view, issues: [{ number: 1 }] }).join(), /\/issues\/0 must have required property 'pause'/);
  match(validate({ ...view, permission: undefined }).join(), /required property 'permission'/);
  // The schema itself is left as it was.
  equal(schema.$defs['status.RepoView'].additionalProperties, false);
});

test('local-only data is named with its path', () => {
  deepEqual(localOnlyProblems({ repo: 'o/r', health: {} }), []);
  deepEqual(localOnlyProblems({ host: {}, latestImage: {}, a: [{ memory: 1, image: 'x' }] }), [
    'shows the local-only field /host',
    'shows the local-only field /latestImage',
    'shows the local-only field /a/0/memory',
    'shows the local-only field /a/0/image',
  ]);
});

test('an Issue with a wrong stage, runs or a runs error is named', () => {
  deepEqual(issueProblems({ labels: ['scope'], stage: 'shape', runs: null, jobs: [] }), []);
  const problems = issueProblems({ labels: ['scope'], stage: 'done', runs: [], runsError: { code: 'RUNS_NOT_READ' }, jobs: {} });
  equal(problems.length, 4);
  match(problems[0] ?? '', /stage "done", expected "shape"/);
  match(problems.join(), /runsError/);
});

const repoView = (issues: Record<string, unknown>[], more: Record<string, unknown> = {}) => ({
  repo: 'o/r',
  issues,
  summary: {
    open: issues.length,
    stages: {
      shape: issues.filter((i) => i.stage === 'shape').length,
      deliver: 0,
      done: 0,
    },
    issues: issues.map((i) => ({ number: i.number, stage: i.stage, state: null, latestRun: 'none' })),
  },
  ...more,
});

test('summary counts must agree with the Issues, and returned numbers must be well-formed', () => {
  const view = repoView([{ number: 1, stage: 'shape' }]);
  deepEqual(summaryProblems(view, 'RepoView'), []);
  const wrong = { ...view, summary: { ...view.summary, open: 2, stages: { shape: 0, deliver: 0, done: 0 } } };
  match(summaryProblems(wrong, 'RepoView').join(), /summary\.open 2.*summary\.stages\.shape 0/);
  const stale = { ...view, summary: { ...view.summary, issues: [{ number: 1, stage: 'done', state: 'act' }] } };
  equal(summaryProblems(stale, 'RepoView').length, 2);
  const queue = { health: { worker: { answered: true, queue: { queued: -1, hostsOnline: 2, hostsTotal: 1 } } } };
  match(summaryProblems({ ...view, ...queue }, 'RepoView').join(), /queued -1.*hostsOnline 2 above/);

  const person = { repos: [], summary: { open: 0, stages: { shape: 0, deliver: 0, done: 0 }, issues: [], stations: null } };
  deepEqual(summaryProblems(person, 'PersonView'), []);
  const busy = { ...person, summary: { ...person.summary, stations: { total: 1, busy: 2 } } };
  match(summaryProblems(busy, 'PersonView').join(), /busy 2 above summary\.stations\.total 1/);
});

const fixture = (number: number, need?: Fixture['need']): Fixture => ({
  key: need ?? 'done',
  repo: 'o/r',
  number,
  stage: 'shape',
  ...(need ? { need } : {}),
});
const needs = [fixture(1, 'pause'), fixture(2, 'pending'), fixture(3, 'failed'), fixture(4, 'control')];
const record: IssueJob = { repo: 'o/r', issue: 3, stage: 'repair', state: 'done', result: 'AGENT_RUN_FAILED', endedAt: '2026-12-01T11:00:00Z' };

function marked() {
  const job = (stage: string, result: string, hour: number) => ({ stage, result, endedAt: `2026-12-01T${hour}:00:00.000Z` });
  const view = repoView([
    { number: 1, stage: 'shape', pause: true, pending: false },
    { number: 2, stage: 'shape', pause: false, pending: true, repair: { state: 'act' } },
    { number: 3, stage: 'shape', pause: false, pending: true, jobs: [job('shape', 'success', 10), job('repair', 'AGENT_RUN_FAILED', 11)] },
    { number: 4, stage: 'shape', pause: false, pending: false },
  ]);
  Object.assign(view.summary.issues[2] ?? {}, { latestRun: 'failed' });
  return view;
}

test('each needs-you fixture is marked by its data and the control is not', () => {
  deepEqual(needsYouProblems(marked(), 'RepoView', needs, [record]), { problems: [], notReached: [] });

  const wrong = marked();
  const [pause, pending, failed, control] = wrong.issues;
  Object.assign(pause ?? {}, { pause: false });
  Object.assign(pending ?? {}, { repair: { state: 'repairing' } });
  Object.assign(failed ?? {}, { jobs: [{ stage: 'repair', result: 'ISSUE_CLOSED', endedAt: record.endedAt }] });
  Object.assign(control ?? {}, { pending: true });
  Object.assign(wrong.summary.issues[3] ?? {}, { latestRun: 'failed' });
  const { problems } = needsYouProblems(wrong, 'RepoView', needs, [record]);
  equal(problems.length, 5, problems.join('; '));
});

test('a latestRun or a job that disagrees with the records fails', () => {
  const view = marked();
  Object.assign(view.summary.issues[2] ?? {}, { latestRun: 'succeeded' });
  const { problems } = needsYouProblems(view, 'RepoView', needs, [{ ...record, result: 'JOB_FAILED' }]);
  match(problems.join(), /latestRun "succeeded".*with result "AGENT_RUN_FAILED", expected the failed repair job with JOB_FAILED/);
});

test('unread pending state, jobs or records are not reached', () => {
  const view = marked();
  Object.assign(view.issues[1] ?? {}, { pendingCommentError: { code: 'X' } });
  Object.assign(view.issues[2] ?? {}, { jobsError: { code: 'Y' } });
  const got = needsYouProblems(view, 'RepoView', needs, [record]);
  deepEqual(got.problems, []);
  equal(got.notReached.length, 2);
  equal(needsYouProblems(marked(), 'RepoView', needs, []).notReached.length, 1);
});

test('a missing fixture fails, and is not reached when the list is not whole', () => {
  const all = [...needs, fixture(5)];
  equal(needsYouProblems(repoView([]), 'RepoView', all, []).problems.length, 4);
  equal(fixtureStageProblems(repoView([]), 'RepoView', all).problems.length, 1);
  for (const more of [{ truncated: true }, { issuesError: { code: 'X' } }]) {
    const view = repoView([], more);
    equal(needsYouProblems(view, 'RepoView', all, []).notReached.length, 4);
    deepEqual(fixtureStageProblems(view, 'RepoView', all).problems, []);
  }
  match(
    fixtureStageProblems(repoView([{ number: 5, stage: 'done' }]), 'RepoView', [fixture(5)]).problems.join(),
    /stage "done", expected "shape"/,
  );
});

const job = (hour: number, result = 'success', stage = 'deliver') => ({
  stage,
  result,
  endedAt: `2026-12-01T${hour}:00:00.000Z`,
});
const redone = (number: number, more: Record<string, unknown> = {}) => ({
  number,
  url: `https://github.com/o/r/issues/${number}`,
  labels: ['scope', 'shaped'],
  jobs: [job(12), job(10), job(13, 'JOB_FAILED'), job(14, 'success', 'shape')],
  ...more,
});
const entry = (number: number, more: Record<string, unknown> = {}) => ({
  repo: 'O/R',
  number,
  url: `https://github.com/o/r/issues/${number}`,
  delivers: 2,
  lastDeliverEndedAt: '2026-12-01T12:00:00Z',
  ...more,
});
/** The problems of the same list in both views, which must be judged alike. */
const repeatedIn = (issues: Record<string, unknown>[], repeated: unknown): string[] => {
  const problems = repeatedProblems({ repo: 'o/r', issues, summary: { repeated } }, 'RepoView');
  deepEqual(repeatedProblems({ repos: [{ repo: 'o/r', issues }], summary: { repeated } }, 'PersonView'), problems);
  return problems;
};

test('a repeated list naming exactly the Issues redone without delivery passes, in any order', () => {
  deepEqual(repeatedIn([], []), []);
  deepEqual(repeatedIn([redone(1), redone(2)], [entry(2), entry(1)]), []);
  const others = [
    redone(1, { labels: ['scope', 'Delivered'] }),
    redone(2, { jobs: [job(10)] }),
    redone(3, { jobs: [job(10, 'JOB_FAILED'), job(11, 'ISSUE_CLOSED')] }),
    redone(4, { jobs: [job(10, 'success', 'shape'), job(11, 'success', 'repair')] }),
    redone(5, { jobs: undefined, jobsError: { code: 'X' } }),
  ];
  deepEqual(repeatedIn(others, []), []);
  equal(repeatedIn(others, [1, 2, 3, 4, 5].map((n) => entry(n))).length, 5);
});

test('a repeated list that is absent, or not an array, is one problem', () => {
  for (const repeated of [undefined, null, {}]) {
    const problems = repeatedIn([redone(1)], repeated);
    equal(problems.length, 1);
    match(problems.join(), /no summary\.repeated array/);
  }
  equal(repeatedProblems({ repo: 'o/r', issues: [] }, 'RepoView').length, 1);
});

test('a missing, extra, duplicated or malformed repeated entry is named', () => {
  match(repeatedIn([redone(1)], []).join(), /no summary\.repeated entry for o\/r#1/);
  match(repeatedIn([redone(1)], [entry(1), entry(9)]).join(), /entry O\/R#9 for no listed Issue/);
  match(repeatedIn([redone(1)], [entry(1), entry(1)]).join(), /second summary\.repeated entry O\/R#1/);
  match(repeatedIn([], ['o/r#1']).join(), /entry 0 that is not an object/);
  equal(repeatedIn([redone(1)], [entry(1, { repo: undefined })]).length, 2);
});

test('a wrong or absent count, URL or end time of a repeated entry is named', () => {
  const cases: [string, unknown][] = [
    ['delivers', 3],
    ['delivers', undefined],
    ['url', 'https://github.com/o/r/issues/2'],
    ['url', undefined],
    ['lastDeliverEndedAt', '2026-12-01T14:00:00.000Z'],
    ['lastDeliverEndedAt', 'later'],
    ['lastDeliverEndedAt', undefined],
  ];
  for (const [field, value] of cases) {
    const problems = repeatedIn([redone(1)], [entry(1, { [field]: value })]);
    equal(problems.length, 1, `${field} ${String(value)}`);
    match(problems.join(), new RegExp(`O/R#1 with ${field} `));
  }
});

test('a Worker that refuses the token is a precondition not reached, before any write', async () => {
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch: async () => new Response('unauthorized', { status: 401 }),
  } as unknown as HostServices;
  // The context has no GitHub client, so a write would throw.
  const out = await mcpStatus(host).run({ signal: new AbortController().signal } as unknown as RunContext);
  equal(out.status, 'failed');
  ok(out.reason.startsWith('precondition not reached: '), out.reason);
  match(out.reason, /returned 401/);
});
