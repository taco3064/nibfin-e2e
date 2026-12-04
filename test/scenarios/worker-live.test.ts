// The Worker's host counts (Proposal R6.33) and build (R5.38) from its public GET /live, read without any credential.
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { readLiveBuild, readWorkerLive } from '../../scenarios/lib/worker-live.ts';

const workerUrl = 'https://nibfin-42.sub.workers.dev';
const owner = { workerUrl, ownerId: 42 };

function answering(body: string, status = 200, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(body, { status, headers });
  };
  return { fetchFn, calls };
}

test('one GET without a credential returns the two counts and follows no redirect', async () => {
  const { fetchFn, calls } = answering('{"build":"abc","hosts":{"online":1,"total":3}}');
  deepEqual(await readWorkerLive(fetchFn, { ...owner, workerUrl: `${workerUrl}/` }), { online: 1, total: 3 });
  equal(calls.length, 1);
  equal(calls[0]?.url, `${workerUrl}/live`);
  deepEqual([calls[0]?.init.method, calls[0]?.init.redirect], ['GET', 'manual']);
  equal(new Headers(calls[0]?.init.headers).has('authorization'), false);
});

test('the build is read from the same call; a Worker that names none gives null', async () => {
  const { fetchFn, calls } = answering('{"build":"abc","jobs":1}');
  equal(await readLiveBuild(fetchFn, owner), 'abc');
  deepEqual([calls.length, calls[0]?.url, calls[0]?.init.redirect], [1, `${workerUrl}/live`, 'manual']);
  equal(new Headers(calls[0]?.init.headers).has('authorization'), false);
  for (const body of ['{"build":null}', '{"build":""}', '{}', 'null']) equal(await readLiveBuild(answering(body).fetchFn, owner), null);
  await rejects(readLiveBuild(answering('', 302).fetchFn, owner), { message: `GET ${workerUrl}/live returned 302: an empty body` });
  const other = answering('{}');
  await rejects(readLiveBuild(other.fetchFn, { ...owner, ownerId: 43 }), /is not the Worker URL of the owner 43; GET \/live was not sent/);
  deepEqual(other.calls, []);
});

test('each answer that is not the counts fails naming the URL and what came back', async () => {
  const cases: [string, number, string][] = [
    ['no such route', 404, 'returned 404: no such route'],
    ['', 302, 'returned 302: an empty body'],
    ['<html>', 200, 'returned 200 without valid JSON: <html>'],
    ['null', 200, 'returned 200 without the counts hosts.online and hosts.total: null'],
    ['{"hosts":{"online":1}}', 200, 'returned 200 without the counts hosts.online and hosts.total: {"hosts":{"online":1}}'],
    ['{"hosts":{"online":1,"total":-1}}', 200, 'returned 200 without the counts hosts.online and hosts.total: {"hosts":{"online":1,"total":-1}}'],
  ];
  for (const [body, status, want] of cases) {
    const { fetchFn } = answering(body, status, status === 302 ? { location: 'https://elsewhere.example' } : {});
    await rejects(readWorkerLive(fetchFn, owner), { message: `GET ${workerUrl}/live ${want}` });
  }
  const down: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) });
  };
  await rejects(readWorkerLive(down, owner), { message: `GET ${workerUrl}/live got no response: ENOTFOUND` });
});

test("a URL that is not the account's own Worker is refused before any call", async () => {
  const { fetchFn, calls } = answering('{}');
  for (const url of ['https://nibfin-43.sub.workers.dev', 'http://nibfin-42.sub.workers.dev', 'https://example.com', ''])
    await rejects(readWorkerLive(fetchFn, { workerUrl: url, ownerId: 42 }), {
      message: `"${url}" is not the Worker URL of the owner 42; GET /live was not sent`,
    });
  deepEqual(calls, []);
});
