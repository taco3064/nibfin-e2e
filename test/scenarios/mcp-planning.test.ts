// The mcp-planning scenario (Proposal R14.18): its judges, and its runs against a simulated Worker and
// GitHub. All answers here are simulated.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { McpToolAnswer } from '../../scenarios/lib/mcp.ts';
import {
  AUTOMATIC_SECTIONS,
  PLANNING_TOOLS,
  assigneeCase,
  blockerCase,
  cycleCase,
  duplicateCase,
  guideProblems,
  listProblems,
  manifestFor,
  previewProblems,
  publishedBody,
  publishedProblems,
  readBackProblems,
  refusalProblems,
  repositoryCase,
  rerunProblems,
  sectionsCase,
  unregisteredCandidate,
} from '../../scenarios/mcp/planning-checks.ts';
import type { Manifest, PublishedReads, RefusalCase } from '../../scenarios/mcp/planning-checks.ts';
import { mcpPlanning } from '../../scenarios/mcp/planning.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext } from '../../src/types.ts';

type Json = Record<string, unknown>;

const answer = (structuredContent: Json, more: Partial<McpToolAnswer> = {}): McpToolAnswer => ({
  call: 'POST /mcp tools/call',
  status: 200,
  start: '',
  isError: false,
  text: '',
  structuredContent,
  ...more,
});

const toolList = (without: string[] = [], hints: Record<string, boolean> = {}) =>
  [...PLANNING_TOOLS, 'publish_apply', 'view_hosts']
    .filter((n) => !without.includes(n))
    .map((name) => ({ name, annotations: { readOnlyHint: hints[name] ?? name !== 'publish_apply' } }));

test('tools/list names the planning tools with their read-only hints', () => {
  deepEqual(listProblems(toolList()), []);
  match(listProblems(toolList(['code_search'])).join(), /names no code_search/);
  match(listProblems(toolList([], { repo_read: false })).join(), /repo_read has readOnlyHint false/);
  match(listProblems(toolList([], { publish_apply: true })).join(), /publish_apply has readOnlyHint true/);
});

const SCOPE = '---\nname: scope\ndescription: d\n---\n\n# Scope\n\n## Plan\n\nplan\n\n## Publish\n\npublish\n';
const SECTION = '## Investigation for Scope\n\nline one\nline two\n';
const SHAPE = `# Shape\n\n${SECTION}\n## Next\n\nother\n`;
const guide = (more: Json = {}) => ({
  scope_skill: SCOPE,
  shape_investigation: SECTION,
  writing_rules: 'rules',
  chat_steps: 'steps',
  build: 'a'.repeat(40),
  ...more,
});

test('the guide equals the skill files at its build', () => {
  const files = { scope: SCOPE, shape: SHAPE };
  deepEqual(guideProblems(answer(guide()), files), []);
  match(
    guideProblems(answer(guide({ scope_skill: SCOPE.replace('publish\n', 'other\n') })), files).join(),
    /scope_skill other than.*first differs at line 14/,
  );
  match(
    guideProblems(answer(guide({ shape_investigation: SECTION.replace('two', '2') })), files).join(),
    /shape_investigation other than.*line 4/,
  );
});

test('without the files the guide is judged by its shape', () => {
  deepEqual(guideProblems(answer(guide({ build: null }))), []);
  match(guideProblems(answer(guide({ chat_steps: '' }))).join(), /chat_steps "", expected a non-empty/);
  match(guideProblems(answer(guide({ build: 7 }))).join(), /build 7/);
  match(guideProblems(answer(guide({ scope_skill: '# Scope' }))).join(), /name: scope.*## Plan.*## Publish/);
  match(guideProblems(answer(guide({ shape_investigation: 'x' }))).join(), /does not start with/);
  match(guideProblems(answer({}, { isError: true, text: 'GUIDE_NOT_BUNDLED' })).join(), /GUIDE_NOT_BUNDLED/);
});

const valid = manifestFor({ plan: 'p1', repo: 'o/exec', owner: 'o', tag: 'r1' });
const url = (n: number) => `https://github.com/o/exec/issues/${n}`;
const refused = (...reasons: [string, string][]) =>
  answer({ state: 'refused', reasons: reasons.map(([code, message]) => ({ code, message })) });

const cases: [RefusalCase, [string, string]][] = [
  [sectionsCase(valid), ['SECTION_MISSING', 'b: the body lacks the section "Estimate and disclosure"']],
  [assigneeCase(valid), ['NOT_ASSIGNABLE', 'octocat cannot be assigned in o/exec.']],
  [repositoryCase(valid, 'o/other'), ['REPO_NOT_REGISTERED', 'o/other is not one of your registered repositories']],
  [cycleCase(valid), ['CYCLE', 'blockedBy has a cycle: a -> b -> a']],
  [blockerCase(valid, 'o/exec#3'), ['BLOCKER_NOT_IN_DELIVERY', 'o/exec#3 is not an open Issue in delivery']],
];

test('each refusal case passes on its own code only, naming the culprit', () => {
  for (const [{ name, expected, manifest }, reason] of cases) {
    equal(manifest.plan, `p1-${name}`);
    deepEqual(refusalProblems(refused(reason), expected), { problems: [], notReached: [] }, name);
    deepEqual(
      refusalProblems(refused(reason, ['PLAN_LOOKUP_INCOMPLETE', 'unread']), expected),
      { problems: [], notReached: [] },
      name,
    );
    const problems = (a: McpToolAnswer) => refusalProblems(a, expected).problems.join();
    match(problems(answer({ state: 'ready', writes: [] })), /was not refused: state "ready" with the writes/, name);
    match(problems(refused(['PLAN_LOOKUP_INCOMPLETE', 'unread'])), new RegExp(`has no ${reason[0]}`), name);
    const extra = name === 'cycle' ? 'SECTION_MISSING' : 'CYCLE';
    match(problems(refused(reason, [extra, 'x'])), new RegExp(`more than its own fault: ${extra}`), name);
    for (const code of ['RULES_LINE_INVALID', 'RULE_UNKNOWN'])
      match(problems(refused(reason, [code, 'x'])), new RegExp(`more than its own fault: ${code}`), name);
    if (expected.subject.length) match(problems(refused([reason[0], 'something else'])), /names no/, name);
  }
});

test('a subject number is not read inside a longer one', () => {
  const { expected } = blockerCase(valid, 'o/exec#3');
  match(refusalProblems(refused(['BLOCKER_NOT_IN_DELIVERY', 'o/exec#30 is not']), expected).problems.join(), /names no/);
});

test('each refusal variant changes only its own part', () => {
  ok(!sectionsCase(valid).manifest.issues[1]?.body.includes('## Estimate and disclosure'));
  deepEqual(assigneeCase(valid).manifest.issues[1]?.assignees, ['octocat']);
  equal(repositoryCase(valid, 'o/other').manifest.issues[0]?.repository, 'o/other');
  equal(cycleCase(valid).manifest.edges.length, 2);
  for (const section of AUTOMATIC_SECTIONS) ok(valid.issues[1]?.body.includes(`## ${section}`), section);
  deepEqual(duplicateCase(valid, url(1)).manifest.issues.map((i) => i.key), ['a']);
});

const rulesLines = (body: string) => body.split('\n').filter((line) => line.startsWith('Proposal rules:'));

test('each automatic body has one rules line in Outcome and ownership, and the manual one has none', () => {
  for (const manifest of [valid, sectionsCase(valid).manifest, cycleCase(valid).manifest]) {
    const body = manifest.issues[1]?.body as string;
    deepEqual(rulesLines(body), ['Proposal rules: none'], manifest.plan);
    const outcome = /^## Outcome and ownership\n([\s\S]*?)\n## /m.exec(body)?.[1];
    ok(outcome?.split('\n').includes('Proposal rules: none'), manifest.plan);
  }
  deepEqual(rulesLines(valid.issues[0]?.body as string), []);
});

test('REPO_WRITE_REQUIRED for the chosen repository is not reached, not failed', () => {
  const { expected } = repositoryCase(valid, 'o/other');
  const got = refusalProblems(refused(['REPO_WRITE_REQUIRED', 'Write access to o/other is required']), expected);
  deepEqual(got.problems, []);
  match(got.notReached.join(), /REPO_WRITE_REQUIRED.*o\/other/);
});

test('the duplicate case requires PLAN_CONFLICT and tolerates DUPLICATE_ISSUE', () => {
  const { expected } = duplicateCase(valid, url(1));
  const conflict: [string, string] = ['PLAN_CONFLICT', `a: your ${url(1)} has the title without this plan's line`];
  const duplicate: [string, string] = ['DUPLICATE_ISSUE', `a: ${url(1)} already has the title`];
  const judge = (...reasons: [string, string][]) => refusalProblems(refused(...reasons), expected).problems.join();
  equal(judge(conflict, duplicate), '');
  equal(judge(conflict), '');
  equal(judge(conflict, ['PLAN_LOOKUP_INCOMPLETE', 'a: the search did not complete']), '');
  match(judge(duplicate), /has no PLAN_CONFLICT reason \(the plan-line lookup did not flag a\)/);
  match(judge(['PLAN_CONFLICT', url(10)], ['DUPLICATE_ISSUE', url(10)]), /names no/);
  match(judge(conflict, duplicate, ['CYCLE', 'x']), /more than its own fault: CYCLE/);
});

const write = (manifest: Manifest, key: string, more: Json = {}): Json => ({
  key,
  body: `text\n\nPlan: ${manifest.plan}`,
  label: key === 'a' ? 'manual, no `scope`' : 'scope',
  blocked_by: key === 'a' ? [] : ['a'],
  ...more,
});
const STEPS = ['create a in o/exec', 'create b in o/exec', 'add Blocked by a to b', 'add scope to b'];
const ready = (writes: Json[], more: Json = {}) =>
  answer({ state: 'ready', plan: 'p1', hash: 'h', writes, left: STEPS, ...more });

test('the preview lists a before b, with the plan line and every step left', () => {
  deepEqual(previewProblems(ready([write(valid, 'a'), write(valid, 'b')]), valid), []);
  const wrong = (a: Json, b: Json, more: Json = {}) => previewProblems(ready([a, b], more), valid).join();
  match(wrong(write(valid, 'a'), write(valid, 'b', { label: 'manual, no `scope`' })), /"b" has label/);
  match(wrong(write(valid, 'a', { body: 'text' }), write(valid, 'b')), /does not end with the line "Plan: p1"/);
  match(wrong(write(valid, 'a'), write(valid, 'b', { url: url(2) })), /before anything is published/);
  match(wrong(write(valid, 'a'), write(valid, 'b'), { left: STEPS.slice(1) }), /has left/);
});

test('a published answer names both Issues', () => {
  const done = answer({ state: 'published', plan: 'p1', issues: [{ key: 'a', url: url(1) }, { key: 'b', url: url(2) }] });
  deepEqual(publishedProblems(done, 'p1', 'o/exec'), []);
  match(
    publishedProblems(answer({ state: 'unconfirmed', operation: 'create a', reason: 'r', left: ['x'] }), 'p1', 'o/exec').join(),
    /state "unconfirmed".*operation "create a", reason "r", left \["x"\]/,
  );
});

const read = (n: number, key: 'a' | 'b', more: Json = {}) => ({
  number: n,
  html_url: url(n),
  state: 'open',
  title: valid.issues[key === 'a' ? 0 : 1]?.title as string,
  body: publishedBody(valid, key, 'o/exec#1'),
  labels: key === 'b' ? [{ name: 'scope' }] : [],
  assignees: [{ login: 'o' }],
  ...more,
});
const urls = new Map([['a', url(1)], ['b', url(2)]]);
const reads = (more: Partial<PublishedReads> = {}): PublishedReads => ({
  a: read(1, 'a'),
  b: read(2, 'b'),
  blockedBy: [{ number: 1, html_url: url(1) }],
  ...more,
});

test('GitHub reads back what was planned', () => {
  deepEqual(readBackProblems(reads(), valid, urls), []);
  const wrong = (more: Partial<PublishedReads>, named = urls) => readBackProblems(reads(more), valid, named).join();
  match(wrong({ b: read(2, 'b', { body: 'other' }) }), /body other than the planned one/);
  match(wrong({ b: read(2, 'b', { body: publishedBody(valid, 'b', '{{a}}') }) }), /\{\{a\}\}/);
  match(wrong({ a: read(1, 'a', { labels: [{ name: 'scope' }] }) }), /expected no scope/);
  match(wrong({ blockedBy: [] }), /is not Blocked by o\/exec#1/);
  match(wrong({}, new Map([['a', url(9)], ['b', url(2)]])), /but the tool names/);
});

test('a rerun finds the published Issues and adds none', () => {
  const first = { manifest: valid, hash: 'h', urls };
  const preview = (more: Json = {}) =>
    ready([{ key: 'a', url: url(1) }, { key: 'b', url: url(2) }], { left: [], ...more });
  const applied = (second = url(2)) =>
    answer({ state: 'published', plan: 'p1', issues: [{ key: 'a', url: url(1) }, { key: 'b', url: second }] });
  const listing = [read(1, 'a'), read(2, 'b')];
  deepEqual(rerunProblems(preview(), applied(), first, listing), []);
  match(rerunProblems(preview(), applied(url(3)), first, listing).join(), /publish_apply names .*\/3/);
  match(rerunProblems(preview({ hash: 'x' }), applied(), first, listing).join(), /has hash "x"/);
  match(rerunProblems(preview({ left: ['create a in o/exec'] }), applied(), first, listing).join(), /expected nothing left/);
  match(rerunProblems(preview(), applied(), first, [...listing, read(3, 'a')]).join(), /lists 2 Issues titled/);
});

test('the unregistered repository is a writable one with Issues that is no sandbox and not registered', () => {
  const repo = (name: string, more: Json = {}) => ({
    full_name: name,
    archived: false,
    has_issues: true,
    permissions: { push: true },
    ...more,
  });
  const unusable = [
    repo('o/archived', { archived: true }),
    repo('o/no-issues', { has_issues: false }),
    repo('o/read-only', { permissions: { push: false } }),
    repo('o/exec'),
    repo('o/Registered'),
  ];
  const pick = (list: ReturnType<typeof repo>[]) => unregisteredCandidate(list, ['o/registered'], ['o/exec', 'o/peer']);
  equal(pick([...unusable, repo('o/free')]), 'o/free');
  equal(pick(unusable), undefined);
});

/** A simulated Worker and execution sandbox. `duplicates` makes a rerun create `a` again. */
function simulated(opts: { duplicates?: boolean; partial?: boolean } = {}) {
  type Sim = { number: number; title: string; body: string; state: string; labels: string[]; assignees: string[]; by?: number };
  const issues: Sim[] = [];
  const samples: string[] = [];
  const deferred: (() => Promise<unknown>)[] = [];
  let applies = 0;
  const get = (n: number) => issues.find((i) => i.number === n) as Sim;
  const asIssue = (i: Sim) => ({
    ...i,
    html_url: url(i.number),
    labels: i.labels.map((name) => ({ name })),
    assignees: i.assignees.map((login) => ({ login })),
  });
  const add = (title: string, body: string, labels: string[], assignees: string[]) => {
    const i = { number: issues.length + 1, title, body, state: 'open', labels, assignees };
    issues.push(i);
    return i;
  };
  const ofPlan = (m: Manifest, key: string) =>
    issues.find(
      (i) => i.title === m.issues.find((e) => e.key === key)?.title && i.body.endsWith(`Plan: ${m.plan}`),
    );
  const issuesOf = (m: Manifest) =>
    m.issues.flatMap(({ key }) => (ofPlan(m, key) ? [{ key, url: url((ofPlan(m, key) as Sim).number) }] : []));
  const reasonsOf = (m: Manifest): [string, string][] => {
    const out: [string, string][] = [];
    const [a, b] = m.issues;
    const name = m.plan.split('-').at(-1);
    for (const e of m.issues)
      if (!e.manual && rulesLines(e.body).length !== 1)
        out.push(['RULES_LINE_INVALID', `${e.key}: the body lacks the line "Proposal rules: …"`]);
    if (name === 'sections') out.push(['SECTION_MISSING', 'b: the body lacks the section "Estimate and disclosure"']);
    if (name === 'assignee') out.push(['NOT_ASSIGNABLE', `${b?.assignees[0]} cannot be assigned in o/exec.`]);
    if (name === 'repository') out.push(['REPO_NOT_REGISTERED', `${a?.repository} is not registered`]);
    if (name === 'cycle') out.push(['CYCLE', 'blockedBy has a cycle: a -> b -> a']);
    if (name === 'blocker') out.push(['BLOCKER_NOT_IN_DELIVERY', `${m.edges.at(-1)?.blocked_by} is not in delivery`]);
    if (name === 'duplicate') out.push(['PLAN_CONFLICT', `a: your ${url(issues.find((i) => i.title === a?.title)?.number as number)}`]);
    return out;
  };
  const run = (name: string, args: Json): Json => {
    if (name === 'scope_guide') return guide();
    if (name === 'view_hosts') return { repos: [{ repo: 'o/exec' }, { repo: 'o/peer' }] };
    const m = args.manifest as Manifest;
    if (name === 'publish_plan') {
      const reasons = reasonsOf(m);
      if (reasons.length) return { state: 'refused', reasons: reasons.map(([code, message]) => ({ code, message })) };
      const found = issuesOf(m);
      return {
        state: 'ready',
        plan: m.plan,
        hash: 'h',
        writes: m.issues.map((e) => write(m, e.key, found.find((f) => f.key === e.key) ?? {})),
        left: found.length ? [] : STEPS,
      };
    }
    applies++;
    if (opts.partial && applies === 1) return { state: 'partial', plan: m.plan, issues: [], left: STEPS };
    for (const e of m.issues) {
      if (ofPlan(m, e.key) && !(opts.duplicates && e.key === 'a' && applies === 2)) continue;
      const a = ofPlan(m, 'a');
      const body = `${e.body.replaceAll('{{a}}', `o/exec#${a?.number}`)}\n\nPlan: ${m.plan}`;
      add(e.title, body, e.manual ? [] : ['scope'], e.assignees);
    }
    return { state: 'published', plan: m.plan, issues: issuesOf(m) };
  };
  const fetch = async (_: unknown, init: { body: string }) => {
    const m = JSON.parse(init.body) as { id?: number; method: string; params?: { name: string; arguments: Json } };
    if (m.id === undefined) return new Response(null, { status: 202 });
    const result =
      m.method === 'initialize'
        ? { protocolVersion: '2025-06-18' }
        : m.method === 'tools/list'
          ? { tools: toolList() }
          : { structuredContent: run(m.params?.name as string, m.params?.arguments as Json) };
    return Response.json({ jsonrpc: '2.0', id: m.id, result });
  };
  const github = {
    rest: async (method: string, path: string, body?: Json) => {
      if (path.includes('/assignees/')) return { status: 404 };
      if (path.includes('/contents/')) {
        const text = path.includes('/scope/') ? SCOPE : SHAPE;
        return { status: 200, data: { sha: 's', content: Buffer.from(text).toString('base64') } };
      }
      if (method === 'GET' && path.includes('/issues?'))
        return { data: issues.filter((i) => path.includes('state=all') || i.state === 'open').map(asIssue) };
      if (method === 'POST')
        return { data: asIssue(add(body?.title as string, body?.body as string, body?.labels as string[], [])) };
      const i = get(Number(/\/issues\/(\d+)$/.exec(path)?.[1]));
      if (method === 'PATCH') i.state = body?.state as string;
      return { data: asIssue(i) };
    },
    list: async (path: string) => {
      if (path.startsWith('/user/repos'))
        return [{ full_name: 'o/private-thing', has_issues: true, permissions: { push: true } }];
      // `b`'s Blocked by: the `a` published with it.
      return issues.filter((i) => i.title.includes('manual step')).slice(0, 1).map(asIssue);
    },
  };
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch,
    workDir: () => '.e2e-work',
  } as unknown as HostServices;
  const ctx = {
    signal: new AbortController().signal,
    github,
    sandbox: { execution: 'o/exec', peer: 'o/peer' },
    target: { platform: 'linux' },
    ownerLogin: async () => 'o',
    defer: (f: () => Promise<unknown>) => void deferred.push(f),
    sample: (name: string, source: string, text: string) => void samples.push(`${name} ${source} ${text}`),
    log: () => {},
  } as unknown as RunContext;
  return { run: () => mcpPlanning(host).run(ctx), issues, samples, deferred };
}

test('a simulated run passes, closes its fixtures and names no other repository', async () => {
  const sim = simulated();
  const out = await sim.run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /note: the model's feasibility.*failing part-way is not exercised/);
  equal(sim.issues.length, 3);
  deepEqual(sim.issues.map((i) => i.state), ['closed', 'closed', 'closed']);
  ok(sim.samples.some((s) => s.includes('<owner>/another-repository')));
  ok(!sim.samples.join().includes('private-thing'));
  for (const cleanup of sim.deferred.reverse()) await cleanup();
});

test('a simulated partial publication is called again and noted as exercised', async () => {
  const out = await simulated({ partial: true }).run();
  equal(out.status, 'passed', out.reason);
  ok(!out.reason.includes('part-way'), out.reason);
});

test('a simulated rerun that duplicates an Issue fails, and the sweep closes it', async () => {
  const sim = simulated({ duplicates: true });
  const out = await sim.run();
  equal(out.status, 'failed', out.reason);
  match(out.reason, /R14\.18: the rerun: GitHub lists 2 Issues titled/);
  for (const cleanup of sim.deferred.reverse()) await cleanup();
  deepEqual(sim.issues.map((i) => i.state), ['closed', 'closed', 'closed', 'closed']);
});

test('a Worker that refuses the token is a precondition not reached, before any write', async () => {
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch: async () => new Response('unauthorized', { status: 401 }),
  } as unknown as HostServices;
  // The context has no GitHub client, so a write would throw.
  const out = await mcpPlanning(host).run({ signal: new AbortController().signal } as unknown as RunContext);
  equal(out.status, 'failed');
  ok(out.reason.startsWith('precondition not reached: '), out.reason);
  match(out.reason, /returned 401/);
});
