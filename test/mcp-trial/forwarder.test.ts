// The loopback forwarder: what it lets through to the staging Worker (Proposal R8.49).
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import { REFUSAL, allowsCall, startForwarder } from '../../src/mcp-trial/forwarder.ts';
import { TOKEN, fakeWorker, tools } from './fake.ts';

test('only a read, or a preview without yes or confirm, is let through', () => {
  const allows = (name: string, args: Record<string, unknown> = {}) => allowsCall(tools, name, args);
  equal(allows('whoami'), true);
  equal(allows('exclusion'), true);
  equal(allows('exclusion', { yes: false }), true);
  equal(allows('request', { confirm: false }), true);
  equal(allows('import_proposal'), true);
  for (const value of [true, 'true', 1, null, 'false']) {
    equal(allows('exclusion', { yes: value }), false, `yes ${String(value)}`);
    equal(allows('request', { confirm: value }), false, `confirm ${String(value)}`);
  }
  equal(allows('exclusion', { confirm: true }), false);
  equal(allows('import_proposal', { part: 'a' }), false);
  equal(allows('import_proposal', { part: null }), false);
  equal(allows('publish_apply', { hash: 'h' }), false);
  equal(allows('pause'), false);
  equal(allows('unknown'), false);
});

const open = async (worker = fakeWorker()) => {
  const forwarder = await startForwarder({
    fetch: worker.fetch,
    workerUrl: STAGING_WORKER_URL,
    token: TOKEN,
    signal: new AbortController().signal,
  });
  const post = (body: unknown) =>
    fetch(forwarder.url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
  const rpc = async (method: string, params?: unknown) =>
    (await (await post({ jsonrpc: '2.0', id: 1, method, params })).json()) as {
      result?: Record<string, unknown>;
      error?: { code: number };
    };
  return { worker, forwarder, post, rpc };
};

test('it answers as the Worker with the tools capability only, and keeps the token on its side', async () => {
  const { worker, forwarder, rpc } = await open();
  try {
    match(forwarder.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const init = await rpc('initialize');
    deepEqual(init.result?.capabilities, { tools: { listChanged: false } });
    equal(init.result?.protocolVersion, '2025-06-18');
    equal(init.result?.instructions, 'How to use Nibfin.');
    deepEqual((await rpc('tools/list')).result, { tools });
    deepEqual((await rpc('ping')).result, {});
    for (const method of ['resources/list', 'server/discover']) equal((await rpc(method)).error?.code, -32601, method);
    ok(worker.seen.every((s) => s.authorization === `Bearer ${TOKEN}`));
    deepEqual(forwarder.toolNames, tools.map((t) => t.name));
  } finally {
    await forwarder.close();
  }
});

test('a call that writes is answered here and never sent; what is sent is what was judged', async () => {
  const { worker, forwarder, post, rpc } = await open();
  try {
    for (const [name, args] of [
      ['pause', {}],
      ['exclusion', { yes: true }],
      ['import_proposal', { part: 'x' }],
      ['whoami', 'not an object'],
    ] as const) {
      deepEqual((await rpc('tools/call', { name, arguments: args })).result, {
        content: [{ type: 'text', text: REFUSAL }],
        isError: true,
      });
    }
    // A notification is never sent on, and neither is a batch.
    equal((await post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'pause' } })).status, 202);
    const batch = await post([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pause' } }]);
    equal(((await batch.json()) as { error: { code: number } }).error.code, -32600);
    equal(((await (await post('{')).json()) as { error: { code: number } }).error.code, -32700);
    equal((await fetch(forwarder.url)).status, 405);
    deepEqual(worker.calls(), []);
    equal(forwarder.forwarded(), 0);

    // A repeated key is read once, and only the serialization of what was read is sent.
    await post('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"exclusion","arguments":{"yes":true,"yes":false},"_meta":{}}}');
    deepEqual(worker.calls().map((c) => c.params), [{ name: 'exclusion', arguments: { yes: false } }]);
    equal(forwarder.forwarded(), 1);
  } finally {
    await forwarder.close();
  }
});

test('a Worker that does not answer fails the start, and closing ends the server', async () => {
  await rejects(open(fakeWorker({ down: true })), /returned 503/);
  const { forwarder } = await open();
  await forwarder.close();
  await forwarder.close();
  await rejects(fetch(forwarder.url, { method: 'POST', body: '{}' }));
});
