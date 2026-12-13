// The mcp-operations scenario (Proposal R14.3): its judges, its gate on the confirmed `request`, and
// its runs against a simulated Worker and GitHub.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { McpToolAnswer } from '../../scenarios/lib/mcp.ts';
import {
  R14_3_TOOLS,
  confirmGate,
  listProblems,
  pauseProblems,
  requestAppliedProblems,
  requestPreviewProblems,
  requestUnchangedProblems,
} from '../../scenarios/mcp/operations-checks.ts';
import type { FiledFixture, RequestRead } from '../../scenarios/mcp/operations-checks.ts';
import { mcpOperations } from '../../scenarios/mcp/operations.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext } from '../../src/types.ts';

type Json = Record<string, unknown>;

const tool = (more: Partial<McpToolAnswer> = {}): McpToolAnswer => ({
  call: 'POST /mcp tools/call',
  status: 200,
  start: '',
  isError: false,
  text: '',
  ...more,
});

const schema = (...names: string[]) => ({ properties: Object.fromEntries(names.map((n) => [n, {}])) });
const listed = (without: string[] = [], inputs: Record<string, string[]> = {}) =>
  R14_3_TOOLS.flatMap((o) => o.tools)
    .filter((n) => !without.includes(n))
    .map((name) => ({ name, inputSchema: schema(...(inputs[name] ?? (name === 'request' ? ['confirm'] : ['issues']))) }));

test('tools/list names a tool for each operation, with confirm on request only', () => {
  deepEqual(listProblems(listed()), []);
  match(listProblems(listed(['station_revoke'])).join(), /no station_revoke for the station list.*it names view_person/);
  match(listProblems(listed([], { pause: ['issues', 'confirm'] })).join(), /pause takes confirm/);
  match(listProblems(listed([], { resume: ['yes'] })).join(), /resume takes yes/);
  match(listProblems(listed([], { request: ['title'] })).join(), /request takes no confirm.*\[title\]/);
});

const fixture: FiledFixture = {
  repo: 'o/exec',
  number: 7,
  title: '[e2e mcp-operations] MCP request fixture (r1)',
  html_url: 'https://github.com/o/exec/issues/7',
  role: 'request',
};
const entry = (more: Json = {}): Json => ({ repo: 'o/exec', issue: 7, paused: true, pending: false, ...more });
const applied = (...issues: Json[]) => tool({ structuredContent: { issues } });
const pausedWant = { paused: true, pending: false };
const clearWant = { paused: false, pending: false };

test('pause and resume apply at once and read back as GitHub has it', () => {
  deepEqual(pauseProblems(applied(entry()), pausedWant, [{ fixture, labels: ['pause'] }]), []);
  deepEqual(pauseProblems(applied(entry({ paused: false })), clearWant, [{ fixture, labels: [] }]), []);
  match(
    pauseProblems(applied(entry({ code: 'NOT_CONFIRMED' })), pausedWant, [{ fixture, labels: ['pause'] }]).join(),
    /o\/exec#7 \(request\) has code "NOT_CONFIRMED"/,
  );
  match(pauseProblems(applied(entry()), pausedWant, [{ fixture, labels: [] }]).join('; '), /expected pause present.*disagrees with GitHub/);
  match(pauseProblems(applied(entry({ paused: false })), clearWant, [{ fixture, labels: ['pending'] }]).join('; '), /expected pending absent/);
  match(pauseProblems(applied(), pausedWant, [{ fixture, labels: ['pause'] }]).join(), /no entry/);
  match(
    pauseProblems(tool({ structuredContent: { preview: true, ref: 'a' } }), pausedWant, [{ fixture, labels: [] }]).join('; '),
    /asks for a confirmation \(preview, ref\)/,
  );
  match(pauseProblems(tool({ isError: true, text: 'LABEL_MISSING' }), pausedWant, []).join(), /LABEL_MISSING/);
});

const preview = (more: Json = {}) =>
  tool({
    structuredContent: {
      preview: true,
      title: fixture.title,
      issue: { current: fixture.html_url, after: 'no change needed: this open Issue of yours has the same title' },
      label: { current: 'none', after: 'request' },
      assignee: { current: 'none', after: 'Owner' },
      ...more,
    },
  });

test('a request preview that takes the fixture opens the gate', () => {
  const v = requestPreviewProblems(preview(), fixture, 'owner');
  deepEqual(v, { problems: [], reuses: true });
  deepEqual(confirmGate(v, undefined), { send: true });
  deepEqual(confirmGate(v, 'closed'), { send: false, notReached: 'closed' });
});

test('a wrong preview is named', () => {
  const wrong = (more: Json) => requestPreviewProblems(preview(more), fixture, 'owner').problems.join('; ');
  match(wrong({ preview: undefined }), /has preview absent/);
  match(wrong({ title: 'MCP request fixture' }), /has title "MCP request fixture"/);
  match(wrong({ label: { current: 'request', after: 'no change needed' } }), /has label/);
  match(wrong({ assignee: { current: 'none', after: 'else' } }), /has assignee/);
  match(wrong({ issue: { current: fixture.html_url, after: 'a new open Issue' } }), /expected current .* with no change needed/);
  const refused = requestPreviewProblems(tool({ isError: true, text: 'NO' }), fixture, 'owner');
  match(refused.problems.join(), /expected a preview/);
  deepEqual(confirmGate(refused, undefined), { send: false });
});

test('a preview that offers a new or another Issue sends no confirm', () => {
  for (const current of ['none', 'https://github.com/o/exec/issues/8']) {
    const v = requestPreviewProblems(preview({ issue: { current, after: 'a new open Issue' } }), fixture, 'owner');
    deepEqual(v.problems, []);
    equal(v.reuses, false);
    const gate = confirmGate(v, undefined);
    equal(gate.send, false);
    ok(gate.notReached?.includes(current), gate.notReached);
  }
});

const read = (more: Partial<RequestRead> = {}): RequestRead => ({
  state: 'open',
  title: fixture.title,
  labels: ['pause'],
  assignees: [],
  sameTitle: [7],
  ...more,
});

test('a preview writes nothing', () => {
  deepEqual(requestUnchangedProblems(read(), read(), fixture), []);
  match(
    requestUnchangedProblems(read(), read({ labels: ['pause', 'request'], assignees: ['owner'], sameTitle: [9, 7] }), fixture).join('; '),
    /labels \[pause\] before.*Assignees \[\] before.*second open Issue.*#9/,
  );
});

const answered = (more: Json = {}) =>
  tool({
    structuredContent: {
      issue: 7,
      existing: true,
      labelled: true,
      assigned: true,
      url: fixture.html_url,
      title: fixture.title,
      ...more,
    },
  });
const done = read({ labels: ['pause', 'request'], assignees: ['Owner'] });

test('the confirmed request takes the fixture and reads back as GitHub has it', () => {
  deepEqual(requestAppliedProblems(answered(), fixture, done, 'owner'), []);
  const wrong = (a: McpToolAnswer, r: RequestRead) => requestAppliedProblems(a, fixture, r, 'owner').join('; ');
  match(wrong(answered({ existing: false, issue: 8 }), done), /has issue 8 .*has existing false/);
  match(wrong(answered(), { ...done, labels: ['pause'] }), /expected request present.*it says labelled/);
  match(wrong(answered(), { ...done, labels: ['request'] }), /expected pause still present/);
  match(wrong(answered(), { ...done, assignees: [] }), /expected owner among them.*it says assigned/);
  match(wrong(answered(), { ...done, sameTitle: [8, 7] }), /not the one open Issue/);
  match(wrong(tool({ isError: true, text: 'REQUEST_INCOMPLETE' }), done), /REQUEST_INCOMPLETE/);
});

/** A simulated Worker and execution sandbox; `offer` is what the preview says it takes instead. */
function simulated(opts: { offer?: string; takes?: number } = {}) {
  type Sim = { number: number; title: string; state: string; labels: string[]; assignees: string[] };
  const issues: Sim[] = [];
  const calls: Json[] = [];
  const url = (n: number) => `https://github.com/o/exec/issues/${n}`;
  const get = (n: number) => issues.find((i) => i.number === n) as Sim;
  const asIssue = (i: Sim) => ({
    ...i,
    html_url: url(i.number),
    labels: i.labels.map((name) => ({ name })),
    assignees: i.assignees.map((login) => ({ login })),
  });
  const add = (i: Sim, labels: string[]) => (i.labels = [...new Set([...i.labels, ...labels])]);
  const run = (name: string, args: Json): Json => {
    calls.push({ name, ...args });
    if (name === 'request') {
      const found = issues.find((i) => i.state === 'open' && i.title === args.title) as Sim;
      if (!args.confirm)
        return {
          preview: true,
          title: args.title,
          issue: { current: opts.offer ?? url(found.number), after: opts.offer ? 'a new open Issue' : 'no change needed: same' },
          label: { current: 'none', after: 'request' },
          assignee: { current: 'none', after: 'owner' },
        };
      let target = found;
      if (opts.takes) {
        target = { number: opts.takes, title: found.title, state: 'open', labels: [], assignees: [] };
        issues.push(target);
      }
      add(target, ['request']);
      target.assignees = ['owner'];
      return {
        issue: target.number,
        existing: !opts.takes,
        labelled: true,
        assigned: true,
        url: url(target.number),
        title: target.title,
      };
    }
    return {
      issues: (args.issues as { repo: string; issue: number }[]).map(({ repo, issue }) => {
        const i = get(issue);
        if (name === 'pause') add(i, ['pause']);
        else i.labels = i.labels.filter((l) => l !== 'pause' && l !== 'pending');
        return { repo, issue, paused: i.labels.includes('pause'), pending: i.labels.includes('pending') };
      }),
    };
  };
  const fetch = async (_: unknown, init: { body: string }) => {
    const m = JSON.parse(init.body) as { id?: number; method: string; params?: { name: string; arguments: Json } };
    if (m.id === undefined) return new Response(null, { status: 202 });
    const result =
      m.method === 'initialize'
        ? { protocolVersion: '2025-06-18' }
        : m.method === 'tools/list'
          ? { tools: listed() }
          : { structuredContent: run(m.params?.name as string, m.params?.arguments as Json) };
    return Response.json({ jsonrpc: '2.0', id: m.id, result });
  };
  const github = {
    rest: async (method: string, path: string, body?: Json) => {
      const [, n, labels] = /\/issues(?:\/(\d+))?(\/labels)?$/.exec(path) as RegExpExecArray;
      if (method === 'POST' && !n) {
        const i = {
          number: issues.length + 1,
          title: body?.title as string,
          state: 'open',
          labels: body?.labels as string[],
          assignees: [],
        };
        issues.push(i);
        return { data: asIssue(i) };
      }
      const i = get(Number(n));
      if (method === 'POST' && labels) add(i, body?.labels as string[]);
      if (method === 'PATCH') i.state = body?.state as string;
      return { data: asIssue(i) };
    },
    list: async () => issues.filter((i) => i.state === 'open').map(asIssue),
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
    ownerLogin: async () => 'owner',
    defer: () => {},
    log: () => {},
  } as unknown as RunContext;
  return { run: () => mcpOperations(host).run(ctx), issues, calls };
}

test('a simulated run passes, starts no Job and closes its fixtures', async () => {
  const sim = simulated();
  const out = await sim.run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /note: a new request Issue is not filed/);
  deepEqual(
    sim.calls.map((c) => [c.name, c.confirm ?? false]),
    [['pause', false], ['resume', false], ['request', false], ['request', true]],
  );
  deepEqual(sim.issues.map((i) => i.state), ['closed', 'closed', 'closed']);
  deepEqual(sim.issues[2]?.labels, ['pause', 'request']);
});

test('a simulated preview that offers a new Issue gets no confirm', async () => {
  const sim = simulated({ offer: 'none' });
  const out = await sim.run();
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: the confirmed request was not sent: the preview does not reuse/);
  equal(sim.calls.filter((c) => c.name === 'request').length, 1);
});

test('a simulated confirm that takes another Issue pauses and closes it', async () => {
  const sim = simulated({ takes: 9 });
  const out = await sim.run();
  equal(out.status, 'failed');
  match(out.reason, /o\/exec#9 was taken instead of o\/exec#3 \(request\)/);
  const other = sim.issues.find((i) => i.number === 9);
  equal(other?.state, 'closed');
  ok(other?.labels.includes('pause'));
});

test('a Worker that refuses the token is a precondition not reached, before any write', async () => {
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch: async () => new Response('unauthorized', { status: 401 }),
  } as unknown as HostServices;
  // The context has no GitHub client, so a write would throw.
  const out = await mcpOperations(host).run({ signal: new AbortController().signal } as unknown as RunContext);
  equal(out.status, 'failed');
  ok(out.reason.startsWith('precondition not reached: '), out.reason);
  match(out.reason, /returned 401/);
});
