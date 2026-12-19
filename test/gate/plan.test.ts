import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { makePlan } from '../../src/gate/plan.ts';
import type { Plan, PlanRequest } from '../../src/gate/plan.ts';
import { map, scenarios } from '../fixtures.ts';
import { FakeGate } from './fake.ts';
import type { FakeIssue } from './fake.ts';

const CORE = 'taco3064/nibfin-core';
const GH = 'taco3064/gh-nibfin';

function delivered(gh: FakeGate, body: string, comments: FakeIssue['comments'] = []) {
  return gh.addIssue(CORE, { title: 'work', state: 'closed', labels: ['delivered'], body, comments });
}

const shape = (text: string, user = 'taco3064') => ({
  body: `<!-- nibfin:shape -->\n## Goal\n${text}\n`,
  user,
  updated_at: '2026-11-26T00:00:00Z',
  html_url: 'https://github.com/taco3064/nibfin-core/issues/1#shape',
});

async function plan(gh: FakeGate, request: PlanRequest): Promise<Plan> {
  const out = await makePlan(gh, map, scenarios, request, undefined, () => Date.parse('2026-11-28T12:00:00Z'));
  if ('usage' in out) throw new Error(out.usage.join('; '));
  return out.plan;
}

const ref = { mode: 'delivered' as const, ref: { repo: CORE, number: 1 } };

test('a delivered Issue selects the Shape line; rules cited by open scope Issues wait; uncovered selected rules are gaps', async () => {
  const gh = new FakeGate();
  delivered(gh, '## Authority\nR5.13', [shape('Proposal rules: R0.1, R3.1, R3.2, R5.14, R9.9')]);
  gh.addIssue(GH, { title: 'scope', labels: ['scope'], body: 'Proposal rules: R3.2' });
  gh.addIssue(GH, { title: 'a PR', labels: ['scope'], body: 'Proposal rules: R3.1', pull_request: true });
  gh.addIssue(CORE, { title: 'closed scope', state: 'closed', labels: ['scope'], body: 'Proposal rules: R3.1' });
  const p = await plan(gh, ref);
  equal(p.mode, 'delivered');
  equal(p.source?.state, 'line');
  equal(p.source?.shape, 'https://github.com/taco3064/nibfin-core/issues/1#shape');
  deepEqual(p.selection, { all: false, rules: ['R3.1', 'R5.14'] });
  deepEqual(p.waiting, [{ id: 'R3.2', issues: ['https://github.com/taco3064/gh-nibfin/issues/1'] }]);
  deepEqual(p.excluded, [{ id: 'R0.1', reason: '文件定位' }]);
  deepEqual(
    p.decisions.find((d) => d.subject === 'R0.1'),
    { subject: 'R0.1', decision: 'not run', reason: 'the coverage map does not test it: 文件定位' },
  );
  deepEqual(p.unknown, ['R9.9']);
  deepEqual(p.gaps, [
    { id: 'R9.9', missing: 'not in coverage-map.json' },
    { id: 'R5.14', missing: ['macos'] },
  ]);
  deepEqual(p.unselectedGaps, []);
  deepEqual(p.coverage, { passed: false, covered: 3, total: 4 });
  equal(p.execute, true);
  match(p.summary, /^## Gate plan/);
  match(p.summary, /\| R3\.2 \| waiting \|/);
});

const scopeUrl = 'https://github.com/taco3064/nibfin-core/issues/1';

async function scopePlan(body: string, comments: FakeIssue['comments'] = []): Promise<Plan> {
  const gh = new FakeGate();
  gh.addIssue(CORE, { title: 'scope', labels: ['scope'], body, comments });
  const p = await plan(gh, { mode: 'all' });
  equal(gh.writes.length, 0);
  return p;
}

const reason = (p: Plan, id: string) => p.decisions.find((d) => d.subject === id && d.decision === 'waiting')?.reason;

test('authority citations of an open scope Issue make no rule wait', async () => {
  for (const body of [
    '## Authority\nProposal R3.2, R5.13–R5.14 and §3',
    '## Outcome and ownership\n\nAuthority (approved): R3.2, R3.1–R3.2 and §5.\n\n## Inputs\n\n- R3.1',
  ]) {
    deepEqual((await scopePlan(body)).waiting, []);
  }
});

test('the Proposal rules: line of an open scope Issue body makes its rules wait and the decision says so', async () => {
  const p = await scopePlan('## Outcome and ownership\r\n\r\nProposal rules: R3.2, R5.13\r\n\r\n## Authority\r\nR3.1');
  deepEqual(p.waiting, [
    { id: 'R3.2', issues: [scopeUrl] },
    { id: 'R5.13', issues: [scopeUrl] },
  ]);
  equal(reason(p, 'R3.2'), `in the Proposal rules: line of open scope Issue ${scopeUrl} (Issue line)`);
});

test('an approved Shape line wins over the Issue line; another account\'s marked comment is ignored', async () => {
  const p = await scopePlan('Proposal rules: R3.2', [shape('Proposal rules: R5.13')]);
  deepEqual(p.waiting, [{ id: 'R5.13', issues: [scopeUrl] }]);
  equal(reason(p, 'R5.13'), `in the Proposal rules: line of open scope Issue ${scopeUrl} (Shape line)`);
  const other = await scopePlan('Proposal rules: R3.2', [shape('Proposal rules: R5.13', 'someone-else')]);
  deepEqual(other.waiting, [{ id: 'R3.2', issues: [scopeUrl] }]);
  match(reason(other, 'R3.2') ?? '', /\(Issue line\)/);
});

test('a rule listed by several open scope Issues names each with its line source', async () => {
  const gh = new FakeGate();
  gh.addIssue(CORE, { title: 'scope', labels: ['scope'], body: 'Proposal rules: R3.2' });
  gh.addIssue(GH, { title: 'shaped', labels: ['scope'], comments: [shape('Proposal rules: R3.2')] });
  const p = await plan(gh, { mode: 'all' });
  const ghUrl = 'https://github.com/taco3064/gh-nibfin/issues/1';
  deepEqual(p.waiting, [{ id: 'R3.2', issues: [scopeUrl, ghUrl] }]);
  equal(
    reason(p, 'R3.2'),
    `in the Proposal rules: line of open scope Issue ${scopeUrl} (Issue line), ${ghUrl} (Shape line)`,
  );
});

test('a missing, indented, list-item, malformed, repeated or `none` line marks nothing waiting', async () => {
  const unusable = [
    'no line',
    '  Proposal rules: R3.2',
    '- Proposal rules: R3.2',
    'Proposal rules: R3.1–R3.2',
    'Proposal rules: R3.1\nProposal rules: R3.2',
    'Proposal rules: none',
  ];
  for (const text of unusable) {
    deepEqual((await scopePlan(text)).waiting, [], text);
    // A Shape with an unusable line does not fall back to the Issue's line.
    deepEqual((await scopePlan('Proposal rules: R3.2', [shape(text)])).waiting, [], text);
  }
  const two = [shape('Proposal rules: R3.2'), shape('Proposal rules: R3.2')];
  deepEqual((await scopePlan('Proposal rules: R3.2', two)).waiting, []);
});

test('`none` selects nothing and does not execute; unselected gaps are listed only', async () => {
  const gh = new FakeGate();
  delivered(gh, '## Authority\nR3.1', [shape('Proposal rules: none')]);
  const p = await plan(gh, ref);
  equal(p.source?.state, 'none');
  deepEqual(p.selection, { all: false, rules: [] });
  equal(p.execute, false);
  deepEqual(p.gaps, []);
  deepEqual(p.unselectedGaps, [{ id: 'R5.14', missingPlatforms: ['macos'] }]);
});

test('a missing, malformed, absent or duplicated Shape falls back to the Issue\'s authority citations and says so', async () => {
  const cases: [ReturnType<typeof shape>[], string][] = [
    [[shape('no line')], 'missing-line'],
    [[shape('Proposal rules: R3.1–R3.2')], 'malformed-line'],
    [[], 'no-shape'],
    [[shape('Proposal rules: R3.1', 'someone-else')], 'no-shape'],
    [[shape('Proposal rules: R3.1'), shape('Proposal rules: R3.2')], 'multiple-shapes'],
  ];
  for (const [comments, state] of cases) {
    const gh = new FakeGate();
    delivered(gh, '## Authority\nProposal §5 and R3.1\n## Next', comments);
    const p = await plan(gh, ref);
    equal(p.source?.state, state);
    deepEqual(p.source?.fallback, { ids: ['R3.1', 'R5.13', 'R5.14'], sections: [5] });
    deepEqual(p.selection, { all: false, rules: ['R3.1', 'R5.13', 'R5.14'] });
    match(p.summary, /fell back to the Issue's authority citations/);
    if (state === 'malformed-line') {
      equal(p.source?.malformed, 'Proposal rules: R3.1–R3.2');
      match(p.summary, /malformed Shape line \| treated like a missing line: Proposal rules: R3\.1–R3\.2/);
    }
  }
});

test('an Issue not closed with delivered selects nothing', async () => {
  for (const issue of [
    { state: 'open' as const, labels: ['delivered'] },
    { state: 'closed' as const, labels: [] },
    { state: 'closed' as const, labels: ['delivered'], pull_request: true },
  ]) {
    const gh = new FakeGate();
    gh.addIssue(CORE, { title: 'x', body: '## Authority\nR3.1', comments: [shape('Proposal rules: R3.1')], ...issue });
    const p = await plan(gh, ref);
    equal(p.source?.state, 'not-delivered');
    deepEqual(p.selection, { all: false, rules: [] });
    equal(p.execute, false);
    match(p.decisions[0]?.decision ?? '', /not delivered/);
    deepEqual(
      gh.reads.filter((r) => r.includes('state=open&labels=scope')),
      [],
    );
  }
});

test('an explicit selection files gaps only for selected rules; unknown ids are usage errors', async () => {
  const gh = new FakeGate();
  const p = await plan(gh, { mode: 'select', rules: ['R5.14'], sections: ['3'] });
  deepEqual(p.selection, { all: false, rules: ['R3.1', 'R3.2', 'R5.14'] });
  deepEqual(p.gaps, [{ id: 'R5.14', missing: ['macos'] }]);
  const bad = await makePlan(gh, map, scenarios, { mode: 'select', rules: ['R9.9'], sections: [] });
  deepEqual(bad, { usage: ['--rule R9.9: not in the coverage map'] });
});

test('--all files no gaps, lists every gap and still marks waiting rules', async () => {
  const gh = new FakeGate();
  gh.addIssue(CORE, { title: 'scope', labels: ['scope'], body: 'Proposal rules: R5.13' });
  const p = await plan(gh, { mode: 'all' });
  deepEqual(p.selection, { all: true });
  deepEqual(p.gaps, []);
  deepEqual(p.unselectedGaps, [{ id: 'R5.14', missingPlatforms: ['macos'] }]);
  deepEqual(p.waiting, [{ id: 'R5.13', issues: ['https://github.com/taco3064/nibfin-core/issues/1'] }]);
  equal(p.execute, true);
  equal(p.coverage.passed, false);
  equal(gh.writes.length, 0);
});

/** R3.1 only a real-AI smoke scenario covers; R3.2 the scripted scenario b covers too. */
const realAiScenarios = scenarios.map((s) => (s.id === 'a' ? { ...s, realAi: true } : s));

async function modePlan(request: PlanRequest): Promise<Plan> {
  const out = await makePlan(new FakeGate(), map, realAiScenarios, request);
  if ('usage' in out) throw new Error(out.usage.join('; '));
  return out.plan;
}

const NOT_IN_MODE = 'real-AI smoke rule (Proposal R8.27): runs only in a full run with real AI';

test('a rule only real-AI scenarios cover is not run in this mode: not selected, no gap, nothing to execute', async () => {
  const p = await modePlan({ mode: 'select', rules: ['R3.1'], sections: [] });
  equal(p.realAi, false);
  deepEqual(p.selection, { all: false, rules: [] });
  deepEqual(p.notInMode, [{ id: 'R3.1', reason: NOT_IN_MODE }]);
  deepEqual(p.gaps, []);
  equal(p.execute, false);
  deepEqual(
    p.decisions.find((d) => d.subject === 'R3.1'),
    { subject: 'R3.1', decision: 'not run in this mode', reason: NOT_IN_MODE },
  );
  equal(
    p.decisions.some((d) => d.subject === 'release check'),
    false,
  );
  // A rule a scripted scenario also declares still runs.
  const shared = await modePlan({ mode: 'select', rules: ['R3.1', 'R3.2'], sections: [] });
  deepEqual(shared.selection, { all: false, rules: ['R3.2'] });
  equal(shared.execute, true);
});

test('an --all plan without real AI fails the release check; with real AI it leaves nothing out', async () => {
  const p = await modePlan({ mode: 'all' });
  equal(p.realAi, false);
  deepEqual(p.notInMode, [{ id: 'R3.1', reason: NOT_IN_MODE }]);
  deepEqual(
    p.decisions.find((d) => d.subject === 'release check'),
    {
      subject: 'release check',
      decision: 'failed',
      reason: '1 real-AI smoke rule is not run without real AI; a release needs a full run with real AI (R8.16, R8.27)',
    },
  );
  const real = await modePlan({ mode: 'all', realAi: true });
  equal(real.realAi, true);
  deepEqual(real.notInMode, []);
  equal(
    real.decisions.some((d) => d.subject === 'release check'),
    false,
  );
});

test('the plan lists a waiting rule outside the selection once, and selects the same rules', async () => {
  const gh = new FakeGate();
  delivered(gh, '## Authority', [shape('Proposal rules: R3.1, R3.2')]);
  gh.addIssue(GH, { title: 'scope', labels: ['scope'], body: 'Proposal rules: R3.2, R5.13' });
  const p = await plan(gh, ref);
  deepEqual(p.selection, { all: false, rules: ['R3.1'] });
  deepEqual(
    p.waiting.map((w) => w.id),
    ['R3.2', 'R5.13'],
  );
});
