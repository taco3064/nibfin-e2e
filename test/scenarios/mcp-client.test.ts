// The scenarios' MCP client for the staging Worker's /mcp (Proposal R14.27), on a fake fetch.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpClient, McpAnswerError } from '../../scenarios/lib/mcp.ts';

const workerUrl = 'https://nibfin-42.sub.workers.dev';
const token = 'ghu_secretsecretsecretsecretsecretsecret';

interface Sent {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}
interface Call {
  url: string;
  init: RequestInit;
  body: Sent;
  headers: Headers;
}

function server(answer: (sent: Sent, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init = {}) => {
    const body = JSON.parse(String(init.body)) as Sent;
    calls.push({ url: String(input), init, body, headers: new Headers(init.headers) });
    return answer(body, init);
  };
  return { fetchFn, calls };
}

const json = (sent: Sent, rest: object, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: sent.id, ...rest }), {
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });

const worker = (sent: Sent) => {
  if (sent.method === 'initialize')
    return json(sent, { result: { protocolVersion: '2025-03-26', serverInfo: { name: 'nibfin' } } }, { 'Mcp-Session-Id': 's-1' });
  if (sent.method === 'notifications/initialized') return new Response(null, { status: 202 });
  if (sent.method === 'tools/list') return json(sent, { result: { tools: [{ name: 'whoami' }] } });
  return json(sent, { result: { content: [{ type: 'text', text: 'hi' }], structuredContent: { login: 'o' } } });
};

const client = (fetchFn: typeof fetch, more: { timeoutMs?: number; signal?: AbortSignal; workerUrl?: string } = {}) =>
  createMcpClient({ fetch: fetchFn, workerUrl, token, ...more });

test('a session sends each call with its headers and follows no redirect', async () => {
  const { fetchFn, calls } = server(worker);
  const mcp = client(fetchFn);
  deepEqual(await mcp.initialize(), { protocolVersion: '2025-03-26', serverInfo: { name: 'nibfin' } });
  deepEqual(await mcp.listTools(), [{ name: 'whoami' }]);
  const whoami = await mcp.callTool('whoami');
  deepEqual([whoami.status, whoami.isError, whoami.structuredContent, whoami.text], [200, false, { login: 'o' }, 'hi']);
  deepEqual(
    calls.map((c) => [c.body.method, c.body.id]),
    [['initialize', 1], ['notifications/initialized', undefined], ['tools/list', 2], ['tools/call', 3]],
  );
  deepEqual(calls[3]?.body.params, { name: 'whoami', arguments: {} });
  for (const [i, c] of calls.entries()) {
    equal(c.url, `${workerUrl}/mcp`);
    deepEqual([c.init.method, c.init.redirect], ['POST', 'manual']);
    equal(c.headers.get('authorization'), `Bearer ${token}`);
    equal(c.headers.get('content-type'), 'application/json');
    equal(c.headers.get('accept'), 'application/json, text/event-stream');
    equal(c.headers.get('user-agent'), 'nibfin-e2e');
    equal(c.headers.get('mcp-protocol-version'), i === 0 ? null : '2025-03-26');
    equal(c.headers.get('mcp-session-id'), i === 0 ? null : 's-1');
    ok(c.init.signal);
  }
  await mcp.post({ method: 'initialize' }, { bearer: 'not a token' });
  const other = calls.at(-1);
  deepEqual(
    [other?.headers.get('authorization'), other?.headers.get('mcp-session-id'), other?.headers.get('mcp-protocol-version')],
    ['Bearer not a token', null, null],
  );
});

test('the response is read from an event stream that stays open', async () => {
  let cancelled = false;
  const { fetchFn } = server((sent) => {
    const events =
      ': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n' +
      `event: message\r\ndata: {"jsonrpc":"2.0","id":${sent.id},\r\ndata: "result":{"tools":[{"name":"a"}]}}\r\n\r\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of new TextEncoder().encode(events)) controller.enqueue(Uint8Array.of(byte));
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  deepEqual(await client(fetchFn).listTools(), [{ name: 'a' }]);
  equal(cancelled, true);
});

test('tools/list follows nextCursor', async () => {
  const { fetchFn, calls } = server((sent) =>
    json(sent, { result: sent.params?.cursor ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'n' } }),
  );
  deepEqual((await client(fetchFn).listTools()).map((t) => t.name), ['a', 'b']);
  deepEqual(calls.map((c) => c.body.params), [undefined, { cursor: 'n' }]);
});

test('a JSON-RPC error and a tool refusal are returned, not thrown', async () => {
  const rpc = server((sent) => json(sent, { error: { code: -32602, message: 'unknown tool' } }));
  const failed = await client(rpc.fetchFn).callTool('nope');
  deepEqual([failed.isError, failed.error, failed.text], [true, { code: -32602, message: 'unknown tool' }, 'unknown tool']);
  const refusal = server((sent) =>
    json(sent, { result: { isError: true, content: [{ type: 'text', text: 'NOT_INSTALLED: no' }], structuredContent: { code: 'NOT_INSTALLED' } } }),
  );
  const refused = await client(refusal.fetchFn).callTool('view_hosts');
  deepEqual([refused.isError, refused.error, refused.structuredContent, refused.text], [true, undefined, { code: 'NOT_INSTALLED' }, 'NOT_INSTALLED: no']);
});

test('a failure names the call, the status and the start of the answer, never the token', async () => {
  const echo = `bad ${token} ${'x'.repeat(400)}`;
  const { fetchFn, calls } = server(() => new Response(echo, { status: 401 }));
  await rejects(client(fetchFn).callTool('whoami'), (error: Error) => {
    equal(error.message, `POST /mcp tools/call whoami returned 401: ${`bad <token> ${'x'.repeat(400)}`.slice(0, 200)}`);
    return true;
  });
  const answer = await client(fetchFn).post({ method: 'initialize' });
  deepEqual([answer.status, answer.start.includes(token)], [401, false]);
  equal(calls.length, 2);

  const redirect = server(() => new Response('', { status: 302, headers: { location: 'https://elsewhere.example' } }));
  await rejects(client(redirect.fetchFn).initialize(), { message: 'POST /mcp initialize returned 302: an empty body' });
  equal(redirect.calls.length, 1);

  const html = server(() => new Response('<html>', { headers: { 'content-type': 'text/html' } }));
  await rejects(client(html.fetchFn).listTools(), { message: 'POST /mcp tools/list returned 200 with the content type "text/html": <html>' });

  const otherId = server(() => new Response('{"jsonrpc":"2.0","id":99,"result":{}}', { headers: { 'content-type': 'application/json' } }));
  await rejects(client(otherId.fetchFn).listTools(), /tools\/list returned 200 without the JSON-RPC response: \{"jsonrpc"/);

  const silent = server(() => new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  await rejects(client(silent.fetchFn).listTools(), /returned 200 with an event stream without the response: data: \{\}/);
});

test('a token the answer echoes is in no returned value', async () => {
  const { fetchFn } = server((sent) =>
    json(sent, { result: { content: [{ type: 'text', text: token }], structuredContent: { seen: token } } }),
  );
  const answer = await client(fetchFn).callTool('whoami');
  equal(JSON.stringify(answer).includes(token), false);
  match(answer.text, /<token>/);
});

test('a network error names why, without the token', async () => {
  const down: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: new Error(`Bearer ${token} is an invalid header value`) });
  };
  await rejects(client(down).listTools(), (error: Error) => {
    equal(error.message, 'POST /mcp tools/list got no response: Bearer <token> is an invalid header value');
    equal(error.cause, undefined);
    return true;
  });
});

test('a URL that is not a bare workers.dev origin is refused before any call', async () => {
  const { fetchFn, calls } = server(worker);
  for (const url of ['http://nibfin-42.sub.workers.dev', 'https://example.com', `${workerUrl}/mcp`])
    await rejects(client(fetchFn, { workerUrl: url }).initialize(), /is not the bare URL of a workers\.dev Worker; POST \/mcp was not sent/);
  equal(calls.length, 0);
});

test('a call ends at its time limit, and at the caller\'s signal with its reason', async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const alive = setTimeout(() => reject(new Error('never aborted')), 5_000);
      const signal = init?.signal as AbortSignal;
      const stop = () => {
        clearTimeout(alive);
        reject(signal.reason as Error);
      };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop);
    });
  await rejects(client(hanging, { timeoutMs: 20 }).listTools(), /^Error: POST \/mcp tools\/list got no response: .*timeout/);
  const reason = new Error('run is over');
  await rejects(client(hanging, { signal: AbortSignal.abort(reason) }).listTools(), reason);
});

test('a client without a token sends no Authorization header in a whole session', async () => {
  const { fetchFn, calls } = server(worker);
  const mcp = createMcpClient({ fetch: fetchFn, workerUrl, token: null });
  await mcp.initialize();
  await mcp.listTools();
  await mcp.callTool('docs_search');
  await mcp.post({ method: 'ping' });
  deepEqual(calls.map((c) => c.headers.has('authorization')), [false, false, false, false, false]);
  await mcp.post({ method: 'ping' }, { bearer: 'given' });
  equal(calls.at(-1)?.headers.get('authorization'), 'Bearer given');
});

test('the WWW-Authenticate header is returned without the token, and a refused call carries its answer', async () => {
  const { fetchFn } = server(() => new Response('no', { status: 401, headers: { 'WWW-Authenticate': `Bearer seen="${token}"` } }));
  equal((await client(fetchFn).post({ method: 'ping' })).wwwAuthenticate, 'Bearer seen="<token>"');
  await rejects(client(fetchFn).listTools(), (error: unknown) => {
    ok(error instanceof McpAnswerError);
    equal(error.message, 'POST /mcp tools/list returned 401: no');
    deepEqual([error.answer.status, error.answer.wwwAuthenticate], [401, 'Bearer seen="<token>"']);
    return true;
  });
  equal('wwwAuthenticate' in (await client(server(worker).fetchFn).post({ method: 'ping' })), false);
});

test('a JSON-RPC error and a refused notification carry their answer too', async () => {
  const rpc = server((sent) => json(sent, { error: { code: -32601, message: 'no such method' } }));
  await rejects(client(rpc.fetchFn).listTools(), (error: unknown) => error instanceof McpAnswerError && error.answer.reply?.error?.code === -32601);
  const refused = server((sent) => (sent.method === 'initialize' ? worker(sent) : new Response('no', { status: 401 })));
  await rejects(client(refused.fetchFn).initialize(), (error: unknown) =>
    error instanceof McpAnswerError && error.answer.call === 'POST /mcp notifications/initialized');
});
