// The mcp-auth scenario (Proposal R14.27): its judges and its run on a fake Worker.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { judgeNotInstalled, judgeTools, judgeUnauthorized, judgeWhoami, mcpAuth } from '../../scenarios/mcp/auth.ts';
import type { McpToolAnswer } from '../../scenarios/lib/mcp.ts';
import type { RunContext } from '../../src/types.ts';

const token = 'ghu_secretsecretsecretsecretsecretsecret';

const tool = (more: Partial<McpToolAnswer>): McpToolAnswer => ({
  call: 'POST /mcp tools/call view_hosts',
  status: 200,
  start: '{…}',
  isError: false,
  text: '',
  ...more,
});
const refusal = (code: string) => tool({ isError: true, structuredContent: { code }, text: `${code}: no` });

test('tools/list must name the tools the scenario calls', () => {
  deepEqual(judgeTools(['whoami', 'view_hosts', 'x']), []);
  match(judgeTools(['whoami'])[0] ?? '', /does not name view_hosts; it names whoami/);
});

test('whoami must name the test account and an installation on it, in any case', () => {
  const who = (login: string, account: string) =>
    tool({ structuredContent: { login, installations: [{ id: 1, account: { login: account } }] } });
  deepEqual(judgeWhoami(who('Owner', 'OWNER'), 'owner'), []);
  equal(judgeWhoami(who('other', 'other'), 'owner').length, 2);
  match(judgeWhoami(refusal('X'), 'owner')[0] ?? '', /returned a refusal: X: no/);
});

test('only a 401 passes for an invalid Bearer', () => {
  const answer = (status: number) => ({ call: 'POST /mcp initialize', status, start: 'body', empty: false });
  deepEqual(judgeUnauthorized(answer(401), 'a malformed Bearer'), []);
  deepEqual(judgeUnauthorized(answer(403), 'a malformed Bearer'), ['POST /mcp initialize with a malformed Bearer returned 403, not 401: body']);
});

test('only a NOT_INSTALLED refusal that shows nothing passes outside the installations', () => {
  deepEqual(judgeNotInstalled(refusal('NOT_INSTALLED'), 'o'), []);
  deepEqual(judgeNotInstalled(tool({ isError: true, text: 'NOT_INSTALLED: no' }), 'o'), []);
  match(judgeNotInstalled(tool({ start: 'a view', structuredContent: { queue: {}, records: [] } }), 'o')[0] ?? '', /showed queue, records in a result: a view; expected the NOT_INSTALLED refusal/);
  match(judgeNotInstalled(refusal('FORBIDDEN'), 'o')[0] ?? '', /a refusal: FORBIDDEN: no/);
  match(judgeNotInstalled(tool({ isError: true, text: 'no', error: { code: -32600, message: 'bad' } }), 'o')[0] ?? '', /JSON-RPC error -32600: bad/);
});

/** A Worker that takes `token` only; `reaches` lists the accounts its installations are on. */
function workerFetch(reaches: string[], accepts = true): typeof fetch {
  return async (_input, init) => {
    const sent = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string } };
    if (!accepts || new Headers(init?.headers).get('authorization') !== `Bearer ${token}`)
      return new Response('unauthorized', { status: 401 });
    if (sent.id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, object> = {
      initialize: { protocolVersion: '2025-06-18' },
      'tools/list': { tools: [{ name: 'whoami' }, { name: 'view_hosts' }] },
      whoami: { structuredContent: { login: 'owner', installations: reaches.map((login) => ({ id: 1, account: { login } })) } },
      view_hosts: { isError: true, structuredContent: { code: 'NOT_INSTALLED' }, content: [] },
    };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: sent.id, result: results[sent.params?.name ?? sent.method] }), {
      headers: { 'content-type': 'application/json' },
    });
  };
}

async function run(fetchFn: typeof fetch, env: Record<string, string> = { E2E_APP_USER_TOKEN: token }) {
  const samples: string[] = [];
  const ctx = {
    signal: new AbortController().signal,
    ownerLogin: async () => 'owner',
    sample: (name: string, _source: string, text: string) => samples.push(`${name}=${text}`),
  } as unknown as RunContext;
  return { ...(await mcpAuth({ env, fetch: fetchFn }).run(ctx)), samples };
}

const NOTE = /; note: the expired-token half of R14\.27 is not exercised/;

test('a Worker that does as R14.27 says passes, with the note', async () => {
  const out = await run(workerFetch(['owner']));
  equal(out.status, 'passed', out.reason);
  match(out.reason, NOTE);
  ok(out.samples.includes('mcp-view-hosts-refusal=NOT_INSTALLED'), out.samples.join());
  equal(`${out.reason}${out.samples.join()}`.includes(token), false);
});

test('a Worker that refuses the App user token fails under R14.27', async () => {
  const out = await run(workerFetch(['owner'], false));
  equal(out.status, 'failed');
  match(out.reason, /^R14\.27: POST \/mcp initialize returned 401: unauthorized; precondition not reached: .*whoami gave no list/);
  match(out.reason, NOTE);
});

test('a token that reaches the other account leaves that check not reached, never passed', async () => {
  const out = await run(workerFetch(['owner', 'Taco3064']));
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: .*the token reaches an installation on taco3064/);
});

test('without the secret the precondition names the variable and nothing is sent', async () => {
  const out = await run(async () => {
    throw new Error('called');
  }, {});
  equal(out.status, 'failed');
  equal(out.reason, 'precondition not reached: missing environment variable E2E_APP_USER_TOKEN');
});
