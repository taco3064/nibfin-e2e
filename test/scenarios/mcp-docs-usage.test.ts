// The mcp-docs-usage scenario (Proposal R14.24, R14.25): its judges, and its runs against a simulated
// Worker, public docs file and GitHub. All answers here are simulated.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { McpToolAnswer } from '../../scenarios/lib/mcp.ts';
import {
  DOCS_USAGE_TOOLS,
  coreUsageComment,
  countedFixtureBody,
  docsFileUrl,
  forgedUsageComment,
  issueEmptyProblems,
  issueUsageProblems,
  listProblems,
  parseDocsFile,
  queryFor,
  readProblems,
  refusedPeriodProblems,
  searchProblems,
  siteRoot,
  summaryProblems,
} from '../../scenarios/mcp/docs-usage-checks.ts';
import type { DocsFile, DocsQuery } from '../../scenarios/mcp/docs-usage-checks.ts';
import { mcpDocsUsage } from '../../scenarios/mcp/docs-usage.ts';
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
  DOCS_USAGE_TOOLS.filter((n) => !without.includes(n)).map((name) => ({
    name,
    annotations: { readOnlyHint: hints[name] ?? true },
  }));

test('tools/list names the four tools as read-only', () => {
  deepEqual(listProblems(toolList()), []);
  match(listProblems(toolList(['docs_read'])).join(), /names no docs_read/);
  match(listProblems(toolList([], { issue_usage: false })).join(), /issue_usage has readOnlyHint false/);
});

const HOME = siteRoot;
const CLI = `${siteRoot}cli/`;
const DOCS = `<!-- page: ${HOME} -->
# Home

Intro to the gate.

## What Sentry’s Alpha gate does {#what-sentrys-alpha-gate-does}

Text about the gate.

## Guarantees {#guarantees}

\`\`\`md
## Fenced {#fenced}
\`\`\`

<!-- page: ${CLI} -->
# Commands

## Pause {#pause}

Stops an Issue; see the alphabet.

`;

test('the docs file gives its pages and the headings outside code fences', () => {
  const parsed = parseDocsFile(`${DOCS}<!-- page: ${siteRoot}untitled/ -->\nno title\n`);
  deepEqual(parsed.pages.map((p) => [p.url, p.title]), [[HOME, 'Home'], [CLI, 'Commands'], [`${siteRoot}untitled/`, '']]);
  deepEqual(parsed.headings.map((h) => h.anchor), ['what-sentrys-alpha-gate-does', 'guarantees', 'pause']);
  equal(parsed.pages[0]?.lines[0], `<!-- page: ${HOME} -->`);
  equal(parsed.pages[0]?.lines.at(-1), '```');
  deepEqual(parsed.pages.at(-1)?.lines, [`<!-- page: ${siteRoot}untitled/ -->`, 'no title']);
});

const page = (body: string) => `<!-- page: ${CLI} -->\n# Commands\n\n${body}\n`;
const picked = (text: string) => {
  const q = queryFor(text, parseDocsFile(text));
  return q && [q.word, q.exact];
};

test('the query word lies on its own heading line only', () => {
  deepEqual(picked(page('## Zebra {#zebra}\n\ntext')), ['zebra', true]);
  // In the body text, in another heading, in the page title, or inside another word: skipped.
  deepEqual(picked(page('## Zebra Yak {#zebra-yak}\n\na zebra')), ['yak', true]);
  deepEqual(picked(page('## Zebra Yak {#zebra-yak}\n\n## Yak {#y}')), ['zebra', true]);
  deepEqual(picked(page('## Commands Yak {#commands-yak}')), ['yak', true]);
  deepEqual(picked(page('## Cat Yak {#cat-yak}\n\nconcatenate')), ['yak', true]);
  // `sentrys` is only in the anchor, so it is no candidate.
  deepEqual(picked(page('## Sentry’s {#sentrys}\n\nsentry')), ['sentry', false]);
  deepEqual(picked(page('```\n## Fenced {#fenced}\n```\n\n## Zebra {#zebra}')), ['zebra', true]);
  // No qualifying word: the first heading's rarest one.
  deepEqual(picked(page('## Cat Yak {#cat-yak}\n\ncat cat yak')), ['yak', false]);
  equal(picked(page('no heading')), undefined);
});

const parsed: DocsFile = parseDocsFile(DOCS);
const expected = queryFor(DOCS, parsed) as DocsQuery;
const target = `${HOME}#what-sentrys-alpha-gate-does`;
const hit = (more: Json = {}) => ({
  title: 'Home',
  heading: 'What Sentry’s Alpha gate does',
  url: target,
  excerpt: 'Text',
  ...more,
});
const other = { title: 'Commands', heading: 'Pause', url: `${CLI}#pause`, excerpt: 'Stops' };
const search = (results: unknown[], q: DocsQuery = expected) => searchProblems(answer({ results }), q, parsed);

test('a search answers the word’s section first and alone', () => {
  equal(expected.anchor, 'what-sentrys-alpha-gate-does');
  deepEqual(search([hit()]), { problems: [], notReached: [], differs: false });
  match(search([]).problems.join(), /answered 0 results/);
  match(search(Array(9).fill(hit())).problems.join(), /answered 9 results/);
  match(search([hit({ title: 'Other' })]).problems.join(), /has title "Other"/);
  match(search([hit({ heading: 'Other' })]).problems.join(), /has heading "Other"/);
  match(search([other, hit()]).problems.join(), /the first result is/);
  const two = search([hit(), other]);
  match(two.problems.join(), /answered 2 results/);
  equal(two.differs, true);
  const off = search([hit({ url: 'https://elsewhere.example/#x' })]);
  deepEqual(off.problems, []);
  match(off.notReached.join(), /is not on/);
  const inexact = search([other], { ...expected, exact: false });
  deepEqual(inexact.problems, []);
  match(inexact.notReached.join(), /no heading word of the public file/);
  match(searchProblems(answer({}, { isError: true, text: 'DOCS_UNAVAILABLE: x' }), expected, parsed).problems.join(), /DOCS_UNAVAILABLE/);
});

const home = parsed.pages[0] as DocsFile['pages'][number];
const whole = (more: Json = {}) => ({
  url: HOME,
  title: 'Home',
  start_line: 1,
  end_line: home.lines.length,
  total_lines: home.lines.length,
  content: home.content,
  ...more,
});

test('a page reads as the public file holds it', () => {
  deepEqual(readProblems(answer(whole()), home).problems, []);
  const wrong = (more: Json) => readProblems(answer(whole(more)), home).problems.join();
  match(wrong({ content: home.content.replace('Intro', 'Outro') }), /line 4/);
  match(wrong({ total_lines: home.lines.length + 1, next_start_line: home.lines.length + 1 }), /total_lines/);
  match(wrong({ next_start_line: 3 }), /next_start_line 3/);
  const half = { end_line: 2, content: home.lines.slice(0, 2).join('\n') };
  match(wrong(half), /next_start_line absent/);
  equal(wrong({ ...half, next_start_line: 3 }), '');
  const gone = readProblems(answer({ code: 'DOCS_PAGE_NOT_FOUND' }, { isError: true }), home);
  equal(gone.differs, true);
});

test('the forged comment holds a record in Core’s format', () => {
  const forged = forgedUsageComment('abc');
  ok(forged.body.startsWith('<!-- nibfin:usage -->\n'));
  const encoded = /\n<!-- usage-data:([A-Za-z0-9_-]+) -->$/.exec(forged.body)?.[1] as string;
  const [entry] = JSON.parse(Buffer.from(encoded, 'base64url').toString()) as Json[];
  deepEqual(
    [entry?.job, entry?.stage, entry?.role, entry?.runs, entry?.used],
    ['e2e-abc', 'shape', 'author', 1, [{ provider: 'e2e-forged', model: 'forged-abc' }]],
  );
  equal((entry?.total as Json).output, 1_234_567);
  match(forged.model, /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/);
});

test('a period over 7 days is refused as INVALID_ARGUMENT', () => {
  const refusal = (code: string, message: string) => answer({ code, message }, { isError: true, text: `${code}: ${message}` });
  deepEqual(refusedPeriodProblems(refusal('INVALID_ARGUMENT', 'The period must be at most 7 days')), []);
  match(refusedPeriodProblems(refusal('TRY_AGAIN', 'later')).join(), /expected INVALID_ARGUMENT/);
  match(refusedPeriodProblems(answer({ since: 's', until: 'u', issues_counted: 0 })).join(), /issues_counted 0/);
});

const counts = { uncached_input: 1, cache_read: null, cache_write: 0, output: 2 };
const row = (more: Json = {}) => ({
  runs: 1,
  retries: 0,
  tokens: counts,
  retry_tokens: counts,
  retry_share: 0,
  models: [{ provider: 'scripted', model: 'scripted' }],
  partial: false,
  ...more,
});
const tables = () => ({
  rows: [row({ stage: 'shape', role: 'author' })],
  stages: [row({ stage: 'shape' })],
  total: row(),
  models: [{ provider: 'scripted', model: 'scripted' }],
});
const period = { repo: 'o/exec', since: '2026-01-01T00:00:00.000Z', until: '2026-01-08T00:00:00.000Z' };
const summary = (more: Json = {}) => ({
  ...period,
  complete: true,
  skipped: { unreadable: { count: 0, urls: [] }, other_author: { count: 0, urls: [] } },
  issues_counted: 1,
  ...tables(),
  notes: ['Token counts only, no money.'],
  top_tokens: [{ number: 3, title: 't', url: 'https://github.com/o/exec/issues/3', tokens: 3, retry_tokens: 0, retry_share: 0 }],
  top_retry_share: [],
  ...more,
});
const forged = { provider: 'e2e-forged', model: 'forged-x', issueUrl: 'https://github.com/o/exec/issues/9' };
const judged = (more: Json = {}) => summaryProblems(answer(summary(more)), { ...period, forged }).join();

test('a summary holds the documented fields and not the forged comment', () => {
  equal(judged(), '');
  match(judged({ total: row({ tokens: { uncached_input: 1, cache_read: 1, output: 1 } }) }), /total\.tokens/);
  match(judged({ total: row({ retry_share: 1.5 }) }), /retry_share is 1\.5/);
  match(judged({ total: row({ models: [{ provider: 'e2e-forged', model: 'forged-x' }] }) }), /counts the test owner/);
  match(judged({ top_tokens: [{ number: 9, title: 't', url: forged.issueUrl, tokens: 1, retry_tokens: 0, retry_share: null }] }), /forged comment's Issue/);
  match(judged({ cost_usd: 1 }), /money field "cost_usd"/);
  match(judged({ complete: false }), /next_cursor absent/);
});

const fixture = { number: 9, url: forged.issueUrl };
const comment = `${forged.issueUrl}#issuecomment-1`;
const empty = (more: Json = {}, issue: Json = {}) => ({
  issue: { number: 9, url: forged.issueUrl, title: 't', state: 'OPEN', ...issue },
  usage: null,
  delivered: null,
  skipped: { unreadable: { count: 0, urls: [] }, other_author: { count: 1, urls: [comment] } },
  complete: true,
  ...more,
});

test('the fixture Issue answers an explicit empty result', () => {
  const problems = (d: Json) => issueEmptyProblems(answer(d), fixture, comment).join();
  equal(problems(empty()), '');
  equal(problems(empty({}, { state: 'open' })), '');
  match(problems(empty({}, { state: 'CLOSED' })), /issue\.state "CLOSED"/);
  match(problems(empty({ usage: tables() })), /expected null/);
  match(problems(empty({ skipped: { other_author: { count: 1, urls: [] } } })), /expected to list/);
  match(problems(empty({}, { number: 8 })), /issue\.number 8/);
});

test('a counted Issue answers usage that adds up to the summary', () => {
  const top = { number: 3, url: 'https://github.com/o/exec/issues/3', tokens: 3 };
  const usage = (updated_at: string) => ({
    issue: { url: top.url },
    delivered: null,
    complete: true,
    usage: { comment_url: `${top.url}#issuecomment-2`, updated_at, ...tables() },
  });
  const since = Date.parse('2026-01-02T00:00:00Z');
  deepEqual(issueUsageProblems(answer(usage('2026-01-01T00:00:00Z')), top, since), { problems: [], notReached: [] });
  match(issueUsageProblems(answer(usage('2026-01-01T00:00:00Z')), { ...top, tokens: 4 }, since).problems.join(), /3 tokens/);
  const later = issueUsageProblems(answer(usage('2026-01-03T00:00:00Z')), { ...top, tokens: 4 }, since);
  deepEqual(later.problems, []);
  match(later.notReached.join(), /a Job updated/);
});

/**
 * A simulated Worker, public docs file, Runner slots and execution sandbox. `counted` makes the Worker count the
 * forged comment. `slots` is the provider of the Runner slot. `coreAfter` is how many comment reads of the counted
 * fixture pass before Core's usage comment shows (never, when absent). `lists` makes the summary name the counted fixture.
 */
function simulated(opts: { counted?: boolean; slots?: string; coreAfter?: number; lists?: boolean } = {}) {
  type Sim = { number: number; title: string; state: string; labels: string[]; comments: { body: string; url: string }[] };
  const issues: Sim[] = [];
  const url = (n: number) => `https://github.com/o/exec/issues/${n}`;
  const forgedIssue = () => issues.find((i) => i.labels.includes('pause'));
  const countedIssue = () => issues.find((i) => i.labels.includes('scope'));
  let reads = 0;
  let clock = 0;
  const run = (name: string, args: Json): Json => {
    if (name === 'docs_search') return { results: [hit()] };
    if (name === 'docs_read') return whole();
    const forgedFixture = forgedIssue();
    if (name === 'issue_usage') {
      if (args.issue === countedIssue()?.number)
        return {
          issue: { url: url(args.issue as number) },
          delivered: null,
          complete: true,
          usage: { comment_url: `${url(args.issue as number)}#issuecomment-core`, updated_at: '2020-01-01T00:00:00Z', ...tables() },
        };
      return empty(
        { skipped: { unreadable: { count: 0, urls: [] }, other_author: { count: 1, urls: [forgedFixture?.comments[0]?.url] } } },
        { number: forgedFixture?.number, url: url(forgedFixture?.number as number) },
      );
    }
    const since = String(args.since);
    if (Date.parse(String(args.until)) - Date.parse(since) > 7 * 86_400_000)
      return { isError: true, code: 'INVALID_ARGUMENT', message: 'The period must be at most 7 days' };
    const model = /forged-[^"]+/.exec(Buffer.from(/usage-data:(\S+)/.exec(forgedFixture?.comments[0]?.body as string)?.[1] as string, 'base64url').toString())?.[0];
    const n = countedIssue()?.number as number;
    return summary({
      since,
      until: args.until,
      top_tokens: opts.lists
        ? [{ number: n, title: 't', url: url(n), tokens: 3, retry_tokens: 0, retry_share: 0 }]
        : [],
      ...(opts.counted ? { models: [{ provider: 'e2e-forged', model }] } : {}),
    });
  };
  const fetch = async (input: unknown, init?: { body: string }) => {
    if (String(input) === docsFileUrl) return new Response(DOCS);
    const m = JSON.parse(init?.body as string) as { id?: number; method: string; params?: { name: string; arguments: Json } };
    if (m.id === undefined) return new Response(null, { status: 202 });
    let result: Json;
    if (m.method === 'initialize') result = { protocolVersion: '2025-06-18' };
    else if (m.method === 'tools/list') result = { tools: toolList() };
    else {
      const data = run(m.params?.name as string, m.params?.arguments as Json);
      result = { structuredContent: data, isError: data.isError === true };
    }
    return Response.json({ jsonrpc: '2.0', id: m.id, result });
  };
  const numberIn = (path: string) => Number(/issues\/(\d+)/.exec(path)?.[1]);
  const find = (path: string) => issues.find((i) => i.number === numberIn(path)) as Sim;
  const github = {
    rest: async (method: string, path: string, body?: Json) => {
      if (method === 'POST' && path.endsWith('/comments')) {
        const target = find(path);
        const comment = { body: body?.body as string, url: `${url(target.number)}#issuecomment-1` };
        target.comments.push(comment);
        return { data: { html_url: comment.url } };
      }
      if (method === 'POST') {
        issues.push({ number: issues.length + 1, title: body?.title as string, state: 'open', labels: body?.labels as string[], comments: [] });
        return { data: { number: issues.length, html_url: url(issues.length) } };
      }
      const i = find(path);
      if (method === 'PATCH') i.state = body?.state as string;
      return { data: { state: i.state, labels: i.labels.map((name) => ({ name })) } };
    },
    list: async (path: string) => {
      const target = find(path);
      if (path.endsWith('/labels')) return target.labels.map((name) => ({ name }));
      if (target === countedIssue()) {
        reads++;
        if (opts.coreAfter !== undefined && reads > opts.coreAfter)
          return [{ body: '<!-- nibfin:usage -->\nrecord', html_url: `${url(target.number)}#issuecomment-core`, updated_at: '2020-01-01T00:00:00Z' }];
      }
      return [];
    },
  };
  const status = {
    host: { nibfinHost: { installed: true, slots: [{ provider: opts.slots ?? 'scripted', total: 1, busy: 0 }], jobs: [] } },
    nibfin: { path: '/x', host: 'desk', workers: [] },
  };
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch,
    workDir: () => '.e2e-work',
  } as unknown as HostServices;
  const ctx = {
    signal: new AbortController().signal,
    github,
    ghNibfin: async () => ({ code: 0, stdout: JSON.stringify(status), stderr: '' }),
    ownerLogin: async () => 'owner',
    sandbox: { execution: 'o/exec', peer: 'o/peer' },
    target: { platform: 'linux' },
    defer: () => {},
    sample: () => {},
    log: () => {},
  } as unknown as RunContext;
  const fake = { now: () => clock, sleep: async (ms: number) => void (clock += ms) };
  return { run: () => mcpDocsUsage(host, fake).run(ctx), issues, github };
}

const states = (sim: ReturnType<typeof simulated>) => sim.issues.map((i) => i.state);

test('the counted fixture body holds one valid script with the two entries', () => {
  const body = countedFixtureBody();
  equal(body.match(/```nibfin-script/g)?.length, 1);
  const script = JSON.parse(/```nibfin-script\n([\s\S]*?)\n```/.exec(body)?.[1] as string) as Json;
  deepEqual(Object.keys(script).sort(), ['repair', 'shape-author']);
  deepEqual(script.repair, { fail: { code: 'AGENT_RUN_FAILED' } });
  equal((script['shape-author'] as Json).result && ((script['shape-author'] as Json).result as Json).outcome, 'blocked');
});

test('only a usage-marked comment is Core’s usage comment', () => {
  equal(coreUsageComment([{ body: 'hello' }, { body: '<!-- nibfin:pending -->' }, { body: null }]), undefined);
  deepEqual(
    coreUsageComment([{ body: 'x' }, { body: '<!-- nibfin:usage -->\n', html_url: 'u', updated_at: 't' }]),
    { url: 'u', updatedAt: 't' },
  );
});

test('a simulated run whose counted Issue is listed judges it and closes both fixtures', async () => {
  const sim = simulated({ coreAfter: 2, lists: true });
  const out = await sim.run();
  equal(out.status, 'passed', out.reason);
  deepEqual(sim.issues.map((i) => i.labels), [['scope'], ['pause']]);
  deepEqual(states(sim), ['closed', 'closed']);
  equal(sim.issues[1]?.comments.length, 1);
  ok(!out.reason.includes('usage was not judged'), out.reason);
});

test('no usage comment before the deadline is a named precondition not reached', async () => {
  const sim = simulated({ lists: false });
  const out = await sim.run();
  equal(out.status, 'failed', out.reason);
  ok(out.reason.startsWith("precondition not reached: a counted Issue's usage was not judged: Core wrote no usage comment"), out.reason);
  match(out.reason, /within 8 min of filing it/);
  match(out.reason, /note: the tool descriptions.*over-limit cursor is not exercised/);
  deepEqual(states(sim), ['closed', 'closed']);
});

test('a usage comment in the period that the complete summary does not count fails under R14.25', async () => {
  const sim = simulated({ coreAfter: 0, lists: false });
  const out = await sim.run();
  equal(out.status, 'failed', out.reason);
  match(out.reason, /R14\.25: usage_summary counted no Issue in the period although the usage comment Core updated on https:\/\/github\.com\/o\/exec\/issues\/1/);
  ok(!out.reason.startsWith('precondition not reached'), out.reason);
  deepEqual(states(sim), ['closed', 'closed']);
});

test('slots that are not all scripted file no counted fixture and say so', async () => {
  const sim = simulated({ slots: 'claude' });
  const out = await sim.run();
  match(out.reason, /needs every Runner slot on scripted/);
  deepEqual(sim.issues.map((i) => i.labels), [['pause']]);
  deepEqual(states(sim), ['closed']);
});

test('a counted fixture closed by someone ends the wait early, named', async () => {
  const sim = simulated({ lists: false });
  const filed = sim.github.rest;
  sim.github.rest = async (method: string, path: string, body?: Json) => {
    const r = await filed(method, path, body);
    if (method === 'POST' && body?.labels && (body.labels as string[]).includes('scope')) (sim.issues[0] as { state: string }).state = 'closed';
    return r;
  };
  const out = await sim.run();
  match(out.reason, /was closed before Core wrote its usage comment/);
});

test('a simulated Worker that counts the forged comment fails under R14.25', async () => {
  const out = await simulated({ counted: true, coreAfter: 0, lists: true }).run();
  match(out.reason, /R14\.25: usage_summary .*counts the test owner's forged comment/);
  ok(!out.reason.includes('R14.24:'), out.reason);
});

test('a Worker that refuses the token is a precondition not reached, before any write', async () => {
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch: async () => new Response('unauthorized', { status: 401 }),
  } as unknown as HostServices;
  // The context has no GitHub client, so a write would throw.
  const out = await mcpDocsUsage(host).run({ signal: new AbortController().signal } as unknown as RunContext);
  ok(out.reason.startsWith('precondition not reached: '), out.reason);
  match(out.reason, /mcp-auth judges R14\.27.*returned 401/);
});
