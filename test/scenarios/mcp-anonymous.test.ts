// The mcp-anonymous scenario (Proposal R14.32): its judges and its run on a fake Worker.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareResource,
  compareTools,
  judgeInvalid,
  judgeOpen,
  judgeRefused,
  judgeResource,
  judgeUnsupported,
  namesMetadata,
} from '../../scenarios/mcp/anonymous-checks.ts';
import { mcpAnonymous } from '../../scenarios/mcp/anonymous.ts';
import type { McpAnswer, McpTool } from '../../scenarios/lib/mcp.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import type { RunContext } from '../../src/types.ts';

const token = 'ghu_secretsecretsecretsecretsecretsecret';
const metadata = `${STAGING_WORKER_URL}/.well-known/oauth-protected-resource/mcp`;
const challenge = `Bearer resource_metadata="${metadata}"`;

const answer = (status: number, more: Partial<McpAnswer> = {}): McpAnswer => ({
  call: 'POST /mcp ping',
  status,
  start: 'body',
  empty: false,
  ...more,
});
const rpc = (code: number) => answer(200, { reply: { error: { code, message: 'no' } } });

test('an open call is judged only when the answer shows it was refused', () => {
  equal(judgeOpen(answer(200, { reply: { result: {} } })), undefined);
  const note = { call: 'POST /mcp notifications/initialized' };
  equal(judgeOpen(answer(202, note)), undefined);
  equal(judgeOpen(answer(200, { ...note, empty: true })), undefined);
  for (const a of [answer(401), answer(403), rpc(-32601)]) equal(judgeOpen(a)?.judged, true);
  for (const a of [answer(500), answer(503), answer(429), answer(400), answer(302), answer(202), rpc(-32603)])
    equal(judgeOpen(a)?.judged, false, String(a.status));
});

test('a refused call passes only as a 401 that names the metadata', () => {
  const judge = (a: McpAnswer) => judgeRefused(a, STAGING_WORKER_URL);
  equal(judge(answer(401, { wwwAuthenticate: challenge })), undefined);
  match(judge(answer(401))?.problem ?? '', /returned 401 with no WWW-Authenticate; expected 401 with/);
  equal(judge(answer(401))?.judged, true);
  for (const a of [answer(200, { reply: { result: { isError: true } } }), rpc(-32601), answer(202), answer(403), answer(404)])
    equal(judge(a)?.judged, true, String(a.status));
  for (const a of [answer(408), answer(429), answer(302), answer(503), rpc(-32603)]) equal(judge(a)?.judged, false, String(a.status));
});

test('a refused call without a token must not be marked invalid_token', () => {
  const judge = (wwwAuthenticate: string) => judgeRefused(answer(401, { wwwAuthenticate }), STAGING_WORKER_URL);
  for (const field of [
    `${challenge}, error="invalid_token"`,
    `Bearer ERROR=invalid_token, resource_metadata="${metadata}"`,
    `Basic realm="x", ${challenge}, Error = "invalid_token"`,
  ]) {
    const finding = judge(field);
    equal(finding?.judged, true, field);
    ok(finding?.problem.includes(`WWW-Authenticate "${field.slice(0, 200)}"; error="invalid_token" is not expected`), finding?.problem);
  }
  match(judge('Bearer error="invalid_token"')?.problem ?? '', /metadata URL; error="invalid_token" is not expected/);
  for (const field of [`${challenge}, error="insufficient_scope"`, `${challenge}, error_description="error=invalid_token"`])
    equal(judge(field), undefined, field);
});

test('an unsupported method passes only as method not found', () => {
  const result = answer(200, { reply: { result: {} } });
  for (const signedIn of [false, true]) {
    equal(judgeUnsupported(rpc(-32601), signedIn), undefined);
    for (const a of [result, rpc(-32600), rpc(-32002)]) equal(judgeUnsupported(a, signedIn)?.judged, true);
    for (const a of [rpc(-32603), answer(500), answer(429), answer(400), answer(202)])
      equal(judgeUnsupported(a, signedIn)?.judged, false, String(a.status));
    for (const a of [answer(401), answer(403)]) equal(judgeUnsupported(a, signedIn)?.judged, !signedIn);
  }
});

test('a resources answer is compared on its array, and a refused read is apart', () => {
  const listing = (contents: unknown) => answer(200, { reply: { result: { contents } } });
  equal(judgeResource(listing([]), 'contents'), undefined);
  equal(judgeResource(rpc(-32002), 'contents'), undefined);
  for (const a of [rpc(-32601), answer(401), answer(403)]) equal(judgeResource(a, 'contents')?.judged, true);
  equal(judgeResource(rpc(-32002), 'resources')?.judged, true);
  for (const a of [rpc(-32603), answer(503), listing('text')]) equal(judgeResource(a, 'contents')?.judged, false);
  equal(compareResource(listing([{ a: 1, b: 2 }]), listing([{ b: 2, a: 1 }]), 'contents'), undefined);
  equal(compareResource(rpc(-32002), rpc(-32002), 'contents'), 'refused');
  for (const open of [listing([2]), rpc(-32002)]) {
    const differs = compareResource(open, listing([1]), 'contents');
    equal(differs !== 'refused' && differs?.judged, true);
  }
  for (const signed of [answer(401), answer(403), answer(502), rpc(-32603), listing(undefined)]) {
    const unread = compareResource(listing([]), signed, 'contents');
    equal(unread !== 'refused' && unread?.judged, false, String(signed.status));
  }
});

test('an invalid token is judged on the status alone', () => {
  equal(judgeInvalid(answer(401)), undefined);
  equal(judgeInvalid(answer(200, { reply: { result: {} } }))?.judged, true);
  equal(judgeInvalid(answer(502))?.judged, false);
});

test('the challenge is read in any case, order and company', () => {
  for (const field of [
    challenge,
    `bEaReR error="invalid_token", error_description="a, \\"b\\"", Resource_Metadata="${metadata}"`,
    `Bearer resource_metadata=${STAGING_WORKER_URL}/.well-known/oauth-protected-resource`,
    `Basic realm="x, y", ${challenge}`,
    `${challenge}, Negotiate abc==`,
  ])
    ok(namesMetadata(field, STAGING_WORKER_URL), field);
  for (const field of [
    'Bearer',
    'Bearer error="invalid_token"',
    'Bearer resource_metadata="not a URL"',
    'Bearer resource_metadata="https://elsewhere.example/.well-known/oauth-protected-resource/mcp"',
    `Bearer resource_metadata="${STAGING_WORKER_URL}/other"`,
    `Basic resource_metadata="${metadata}"`,
    `Bearer, Basic resource_metadata="${metadata}"`,
    `Bearer realm="resource_metadata=${metadata}"`,
  ])
    equal(namesMetadata(field, STAGING_WORKER_URL), false, field);
});

test('tool lists are compared by name, card links apart', () => {
  const view: McpTool = { name: 'view', description: 'd', _meta: { ui: { resourceUri: 'ui://a' } } };
  const who: McpTool = { name: 'whoami', description: 'd' };
  deepEqual(compareTools([who, view], [view, who]), { problems: [], linksOnly: false });
  deepEqual(compareTools([{ name: 'view', description: 'd' }], [view]), { problems: [], linksOnly: true });
  const { problems, linksOnly } = compareTools(
    [{ name: 'view', description: 'other' }, { name: 'x' }, { name: 'x' }],
    [view, who],
  );
  equal(linksOnly, false);
  deepEqual(problems, [
    'tools/list without sign-in names x more than once',
    'tools/list without sign-in lacks whoami, which the signed-in list names',
    'tools/list without sign-in names x, which the signed-in list lacks',
    'tools/list without sign-in defines view differently from the signed-in list',
  ]);
  equal(compareTools([{ name: 'a', _meta: { k: 1 } }], [{ name: 'a' }]).problems.length, 1);
});

interface Sent {
  id?: number;
  method: string;
  params?: { name?: string; uri?: string };
}
interface Seen {
  sent: Sent;
  authorization: string | null;
}

const unauthorized = (value = challenge) => new Response('unauthorized', { status: 401, headers: { 'WWW-Authenticate': value } });

const TOOLS = [{ name: 'whoami' }, { name: 'docs_search' }, { name: 'view_hosts', _meta: { ui: { resourceUri: 'ui://a' } } }];

const json = (sent: Sent, body: object) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: sent.id, ...body }), { headers: { 'content-type': 'application/json' } });
const rpcError = (sent: Sent, code: number) => json(sent, { error: { code, message: 'no' } });

const RESOURCES = [{ uri: 'ui://a', name: 'view' }];
const CONTENTS = [{ uri: 'ui://a', text: '<html>' }];

/** The answer of a JSON-RPC method, as a Worker that accepts the request gives it. */
function reply(sent: Sent, tools: object[] = TOOLS): Response {
  if (sent.id === undefined) return new Response(null, { status: 202 });
  const results: Record<string, object> = {
    initialize: { protocolVersion: '2025-06-18' },
    ping: {},
    'tools/list': { tools },
    whoami: {},
    docs_search: { structuredContent: { results: [{ url: 'https://docs.example/page#a' }] } },
    docs_read: { structuredContent: { content: '# Page' } },
    'resources/list': { resources: RESOURCES },
    'resources/templates/list': { resourceTemplates: [] },
    'resources/read': { contents: CONTENTS },
  };
  if (sent.method === 'resources/read' && sent.params?.uri !== 'ui://a') return rpcError(sent, -32002);
  const result = results[sent.params?.name ?? sent.method];
  return result ? json(sent, { result }) : rpcError(sent, -32601);
}

const isOpen = (sent: Sent) =>
  [
    'initialize',
    'notifications/initialized',
    'ping',
    'tools/list',
    'resources/list',
    'resources/templates/list',
    'resources/read',
    'nibfin-e2e/unsupported',
  ].includes(sent.method) || ['docs_search', 'docs_read'].includes(sent.params?.name ?? '');

/** A Worker that follows R14.32, unless `change` answers a request itself. */
function worker(change: (seen: Seen) => Response | undefined = () => undefined) {
  const seen: Seen[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    const one: Seen = {
      sent: JSON.parse(String(init?.body)) as Sent,
      authorization: new Headers(init?.headers).get('authorization'),
    };
    seen.push(one);
    const changed = change(one);
    if (changed) return changed;
    if (one.authorization === `Bearer ${token}`) return reply(one.sent);
    if (one.authorization !== null) return unauthorized(`Bearer error="invalid_token", resource_metadata="${metadata}"`);
    return isOpen(one.sent) ? reply(one.sent) : unauthorized();
  };
  return { fetchFn, seen };
}

async function run(fetchFn: typeof fetch, env: Record<string, string> = { E2E_APP_USER_TOKEN: token }) {
  const samples: string[] = [];
  const ctx = {
    signal: new AbortController().signal,
    sample: (name: string, _source: string, text: string) => samples.push(`${name}=${text}`),
  } as unknown as RunContext;
  return { ...(await mcpAnonymous({ env, fetch: fetchFn }).run(ctx)), samples };
}

const NOTE = /; note: the expired-token part of R14\.32 is not exercised/;

test('a Worker that follows R14.32 passes, with the note', async () => {
  const { fetchFn, seen } = worker();
  const out = await run(fetchFn);
  equal(out.status, 'passed', out.reason);
  match(out.reason, NOTE);
  equal(/card links/.test(out.reason), false);
  equal(`${out.reason}${out.samples.join()}`.includes(token), false);
  equal(/not compared/.test(out.reason), false);
  // The token goes only with the one signed-in session: the comparisons and the unsupported method.
  deepEqual(
    seen.filter((s) => s.authorization === `Bearer ${token}`).map((s) => s.sent.method),
    [
      'initialize',
      'notifications/initialized',
      'tools/list',
      'resources/list',
      'resources/templates/list',
      'resources/read',
      'nibfin-e2e/unsupported',
    ],
  );
  const invalid = seen.filter((s) => s.authorization !== null && s.authorization !== `Bearer ${token}`);
  deepEqual(
    invalid.map((s) => s.sent.params?.name ?? s.sent.method),
    [
      'initialize',
      'notifications/initialized',
      'ping',
      'tools/list',
      'docs_search',
      'docs_read',
      'resources/list',
      'resources/templates/list',
      'resources/read',
      'nibfin-e2e/unsupported',
    ],
  );
});

test('a Worker that refuses everything without a Bearer gets verdicts on R14.32 only', async () => {
  const { fetchFn, seen } = worker((s) => (s.authorization === null ? unauthorized() : undefined));
  const out = await run(fetchFn);
  equal(out.status, 'failed');
  deepEqual(out.failedRules, ['R14.32']);
  for (const call of [
    'initialize',
    'notifications/initialized',
    'ping',
    'tools/list',
    'tools/call docs_search',
    'tools/call docs_read',
    'resources/list',
    'resources/templates/list',
    'resources/read',
    'nibfin-e2e/unsupported',
  ])
    ok(out.reason.includes(`POST /mcp ${call} without sign-in returned 401`), `${call}: ${out.reason}`);
  // With nothing answered without sign-in there is nothing to compare: the token is for the unsupported method.
  deepEqual(
    seen.filter((s) => s.authorization === `Bearer ${token}`).map((s) => s.sent.method),
    ['initialize', 'notifications/initialized', 'nibfin-e2e/unsupported'],
  );
});

test('a refusal wrapped in a 200, or without the Worker\'s own metadata URL, fails', async () => {
  for (const [wrong, expected] of [
    [(s: Sent) => reply(s), /whoami without sign-in returned 200/],
    [() => new Response('no', { status: 401 }), /returned 401 with no WWW-Authenticate/],
    [() => unauthorized('Bearer resource_metadata="https://x.example/.well-known/oauth-protected-resource"'), /returned 401 with WWW-Authenticate "Bearer/],
  ] as const) {
    const { fetchFn } = worker((s) => (s.authorization === null && s.sent.params?.name === 'whoami' ? wrong(s.sent) : undefined));
    const out = await run(fetchFn);
    deepEqual(out.failedRules, ['R14.32'], out.reason);
    match(out.reason, expected);
  }
});

const isSigned = (s: Seen) => s.authorization === `Bearer ${token}`;
const isAnonymous = (s: Seen) => s.authorization === null;
const isValidOrNone = (s: Seen) => isSigned(s) || isAnonymous(s);

/** A run on a Worker that answers `method` itself for the requests `who` picks. */
const answering = async (who: (s: Seen) => boolean, method: string, give: (sent: Sent) => Response) => {
  const { fetchFn, seen } = worker((s) => (who(s) && s.sent.method === method ? give(s.sent) : undefined));
  return { ...(await run(fetchFn)), seen };
};

test('a 401 marked invalid_token without a token fails; a mark in the body alone does not', async () => {
  const whoami = (give: () => Response) =>
    run(worker((s) => (isAnonymous(s) && s.sent.params?.name === 'whoami' ? give() : undefined)).fetchFn);
  const marked = await whoami(() => unauthorized(`${challenge}, error="invalid_token"`));
  deepEqual(marked.failedRules, ['R14.32'], marked.reason);
  match(marked.reason, /tools\/call whoami without sign-in returned 401 .*error="invalid_token" is not expected/);
  const body = await whoami(
    () => new Response('{"error":"invalid_token"}', { status: 401, headers: { 'WWW-Authenticate': challenge } }),
  );
  equal(body.status, 'passed', body.reason);
});

test('a resources method or the unsupported method answered wrongly fails', async () => {
  for (const [method, give, expected] of [
    ['resources/list', () => unauthorized(), /resources\/list without sign-in returned 401/],
    ['resources/templates/list', () => new Response('no', { status: 403 }), /templates\/list without sign-in returned 403/],
    ['resources/list', (s: Sent) => rpcError(s, -32002), /resources\/list without sign-in returned 200 with the JSON-RPC error -32002/],
    ['resources/read', (s: Sent) => rpcError(s, -32601), /resources\/read without sign-in .*-32601/],
    ['resources/list', (s: Sent) => json(s, { result: { resources: [] } }), /resources\/list without sign-in answered differently/],
    ['resources/templates/list', (s: Sent) => json(s, { result: { resourceTemplates: [{}] } }), /templates\/list .*differently/],
    ['resources/read', (s: Sent) => json(s, { result: { contents: [] } }), /resources\/read .*differently/],
    ['resources/read', (s: Sent) => rpcError(s, -32002), /resources\/read .*differently.*-32002/],
    ['nibfin-e2e/unsupported', () => unauthorized(), /unsupported without sign-in returned 401/],
    ['nibfin-e2e/unsupported', (s: Sent) => json(s, { result: {} }), /unsupported without sign-in returned 200/],
    ['nibfin-e2e/unsupported', (s: Sent) => rpcError(s, -32600), /unsupported without sign-in .*-32600/],
  ] as const) {
    const out = await answering(isAnonymous, method, give);
    deepEqual(out.failedRules, ['R14.32'], out.reason);
    match(out.reason, expected);
  }
  for (const give of [(s: Sent) => json(s, { result: {} }), (s: Sent) => rpcError(s, -32600)]) {
    const out = await answering(isSigned, 'nibfin-e2e/unsupported', give);
    deepEqual(out.failedRules, ['R14.32'], out.reason);
    match(out.reason, /unsupported with the App user token returned 200/);
  }
});

test('a difference that is gone on the second comparison is no finding', async () => {
  let reads = 0;
  const out = await answering(
    (s) => isAnonymous(s) && s.sent.method === 'resources/read' && ++reads === 1,
    'resources/read',
    (s) => rpcError(s, -32002),
  );
  equal(out.status, 'passed', out.reason);
  equal(out.seen.filter((s) => isSigned(s) && s.sent.method === 'resources/read').length, 2);
});

test('with no view to serve, or a signed-in read refused, the contents are not compared and it passes', async () => {
  const note = /the contents of resources\/read were not compared: the signed-in call was refused too/;
  for (const [method, give] of [
    ['resources/list', (s: Sent) => json(s, { result: { resources: [] } })],
    ['resources/read', (s: Sent) => rpcError(s, -32002)],
  ] as const) {
    const out = await answering(isValidOrNone, method, give);
    equal(out.status, 'passed', out.reason);
    match(out.reason, note);
  }
});

test('a signed-in answer that cannot be used, or an answer without the array, is no verdict', async () => {
  for (const [who, method, give] of [
    [isSigned, 'resources/list', () => unauthorized()],
    [isSigned, 'resources/templates/list', () => new Response('down', { status: 502 })],
    [isSigned, 'resources/read', (s: Sent) => rpcError(s, -32603)],
    [isSigned, 'resources/list', (s: Sent) => json(s, { result: {} })],
    [isSigned, 'nibfin-e2e/unsupported', () => new Response('no', { status: 403 })],
    [isSigned, 'nibfin-e2e/unsupported', () => new Response('text', { status: 200 })],
    [isAnonymous, 'resources/read', (s: Sent) => json(s, { result: {} })],
    [isAnonymous, 'nibfin-e2e/unsupported', (s: Sent) => rpcError(s, -32603)],
  ] as const) {
    const out = await answering(who, method, give);
    equal(out.status, 'failed', method);
    equal(out.failedRules, undefined, out.reason);
    ok(out.reason.includes(method), out.reason);
  }
});

test('an invalid token accepted on a resources method or the unsupported method fails', async () => {
  for (const method of ['resources/list', 'resources/templates/list', 'resources/read', 'nibfin-e2e/unsupported']) {
    const out = await answering((s) => !isValidOrNone(s), method, (s) => reply(s));
    deepEqual(out.failedRules, ['R14.32'], out.reason);
    ok(out.reason.includes(`POST /mcp ${method} with an invalid token returned 200`), out.reason);
  }
});

test('an invalid token accepted on one open method fails', async () => {
  const { fetchFn } = worker((s) =>
    s.sent.method === 'ping' && s.authorization !== null ? reply(s.sent) : undefined,
  );
  const out = await run(fetchFn);
  deepEqual(out.failedRules, ['R14.32']);
  match(out.reason, /^R14\.32: POST \/mcp ping with an invalid token returned 200: .*expected 401; note:/);
});

test('a different tool list fails; one that differs only in card links passes with a note', async () => {
  const listing = (tools: object[]) =>
    worker((s) => (s.authorization === null && s.sent.method === 'tools/list' ? reply(s.sent, tools) : undefined)).fetchFn;
  const fewer = await run(listing(TOOLS.slice(1)));
  deepEqual(fewer.failedRules, ['R14.32']);
  match(fewer.reason, /lacks whoami/);
  const linkless = await run(listing(TOOLS.map(({ name }) => ({ name }))));
  equal(linkless.status, 'passed', linkless.reason);
  match(linkless.reason, /differed only in card links/);
});

test('an outage, a used-up quota and a network error are no verdict', async () => {
  const quota = (s: Sent) =>
    s.id === undefined
      ? new Response('quota', { status: 503 })
      : new Response(JSON.stringify({ jsonrpc: '2.0', id: s.id, error: { code: -32603, message: 'CLOUDFLARE_QUOTA_EXCEEDED' } }), {
          headers: { 'content-type': 'application/json' },
        });
  for (const broken of [
    () => new Response('down', { status: 502 }),
    quota,
    () => {
      throw new TypeError('fetch failed');
    },
  ]) {
    const out = await run(worker((s) => broken(s.sent)).fetchFn);
    equal(out.status, 'failed');
    equal(out.failedRules, undefined, out.reason);
  }
});

test('a signed-in list that cannot be read is no verdict', async () => {
  const { fetchFn } = worker((s) => (s.authorization === `Bearer ${token}` ? unauthorized() : undefined));
  const out = await run(fetchFn);
  equal(out.status, 'failed');
  equal(out.failedRules, undefined);
  match(out.reason, /the signed-in tool list to compare with was not read/);
});

test('without the secret the precondition names the variable and nothing is sent', async () => {
  const out = await run(async () => {
    throw new Error('called');
  }, {});
  equal(out.reason, 'precondition not reached: missing environment variable E2E_APP_USER_TOKEN');
});
