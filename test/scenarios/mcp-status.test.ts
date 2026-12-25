// The mcp-status scenario (Proposal R14.17, R14.19, R14.23): its judges and its refusal to write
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
  summaryProblems,
} from '../../scenarios/mcp/status-checks.ts';
import type { Fixture } from '../../scenarios/mcp/status-checks.ts';
import { mcpStatus, reposOf } from '../../scenarios/mcp/status.ts';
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
    needs_you: 0,
    paused: 0,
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

  const person = { repos: [], summary: { open: 0, needs_you: 0, paused: 0, stages: { shape: 0, deliver: 0, done: 0 }, issues: [], stations: null } };
  deepEqual(summaryProblems(person, 'PersonView'), []);
  const busy = { ...person, summary: { ...person.summary, stations: { total: 1, busy: 2 } } };
  match(summaryProblems(busy, 'PersonView').join(), /busy 2 above summary\.stations\.total 1/);
});

// Each case: the labels, the repair state, and whether it counts as waiting or as paused.
const COUNTED: [string[], string | undefined, number, number][] = [
  [['scope', 'pause'], undefined, 0, 1],
  [['Pending'], 'act', 1, 0],
  [['pending'], 'choose', 1, 0],
  // A pending state that was not read gives no repair.
  [['pending'], undefined, 1, 0],
  [['pending'], 'repairing', 0, 0],
  [['pending', 'Pause'], 'act', 1, 0],
  [['pending', 'pause'], undefined, 1, 0],
  [['pending', 'pause'], 'repairing', 0, 1],
  [['scope'], undefined, 0, 0],
];

test('each listed Issue is counted in at most one of needs_you and paused, in both views', () => {
  for (const [labels, state, needsYou, paused] of COUNTED) {
    const issue = { number: 1, stage: 'shape', labels, ...(state ? { repair: { state } } : {}) };
    const base = repoView([issue]);
    Object.assign(base.summary.issues[0] ?? {}, { state: state ?? null });
    const views = { RepoView: base, PersonView: { repos: [{ repo: 'o/r', issues: [issue] }], summary: base.summary } };
    Object.assign(base.summary.issues[0] ?? {}, { repo: 'o/r' });
    const of = (view: 'RepoView' | 'PersonView', counts: object) =>
      summaryProblems({ ...views[view], summary: { ...base.summary, ...counts } }, view);
    for (const view of ['RepoView', 'PersonView'] as const) {
      const what = `${view} ${labels.join()} ${String(state)}`;
      deepEqual(of(view, { needs_you: needsYou, paused }), [], what);
      match(of(view, { needs_you: needsYou + 1, paused }).join(), /summary\.needs_you/, what);
      match(of(view, { needs_you: needsYou, paused: paused + 1 }).join(), /summary\.paused/, what);
    }
  }
});

test('paused Issues counted as waiting, an Issue in both counts and an absent count fail', () => {
  const listed = (labels: string[]) => repoView([{ number: 1, stage: 'shape', labels }]);
  const counted = (labels: string[], counts: object) => {
    const view = listed(labels);
    return summaryProblems({ ...view, summary: { ...view.summary, ...counts } }, 'RepoView').join('; ');
  };
  match(counted(['pause'], { needs_you: 1, paused: 0 }), /needs_you 1, but the listed Issues give 0.*paused 0, but .* give 1/);
  match(counted(['pending', 'pause'], { needs_you: 1, paused: 1 }), /^has summary\.paused 1, but the listed Issues give 0$/);
  match(counted([], { needs_you: undefined, paused: undefined }), /needs_you absent.*paused absent/);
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

test('a pause fixture that is also pending is not among the paused', () => {
  const view = marked();
  Object.assign(view.issues[0] ?? {}, { pending: true });
  match(needsYouProblems(view, 'RepoView', needs, [record]).problems.join(), /pause fixture .* pending true, expected false/);
});

test('a successful route job after the failed one is not the newest record', () => {
  const route: IssueJob = { ...record, stage: 'route', result: 'success', endedAt: '2026-12-01T12:00:00Z' };
  const records = [record, route];
  deepEqual(needsYouProblems(marked(), 'RepoView', needs, records), { problems: [], notReached: [] });

  const hidden = marked();
  Object.assign(hidden.issues[2] ?? {}, { jobs: [{ stage: 'route', result: 'success', endedAt: route.endedAt }] });
  match(needsYouProblems(hidden, 'RepoView', needs, records).problems.join(), /newest job of stage "route".*expected the failed repair job/);

  equal(needsYouProblems(marked(), 'RepoView', needs, [route]).notReached.length, 1);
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

test('every repository an answer names is collected, those of blockers included', () => {
  const blocked = (repo: string) => [{ number: 1, blockedBy: [{ repo, number: 4 }] }];
  deepEqual(reposOf({ issues: blocked('Acme/Secret') }), ['acme/secret']);
  deepEqual(reposOf({ repos: [{ repo: 'o/r', issues: blocked('x/y') }], manualIssues: [{ repo: 'o/m' }] }), ['o/r', 'o/m', 'x/y']);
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
