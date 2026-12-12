// The Worker's host counts (Proposal R6.33) and build (R5.38) from its public GET /live, read without any credential.
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { WorkerLiveError, readLiveBuild, readLiveSummary, readWorkerLive } from '../../scenarios/lib/worker-live.ts';

const workerUrl = 'https://nibfin-42.sub.workers.dev';
const owner = { workerUrl };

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

test('a URL that is not a bare workers.dev origin is refused before any call', async () => {
  const { fetchFn, calls } = answering('{}');
  const refused = [
    'http://nibfin-42.sub.workers.dev',
    'https://example.com',
    'https://workers.dev',
    'https://nibfin.sub.workers.dev.example.com',
    'https://user@nibfin.sub.workers.dev',
    'https://nibfin.sub.workers.dev:8443',
    'https://nibfin.sub.workers.dev/path',
    'https://nibfin.sub.workers.dev?q=1',
    'https://nibfin.sub.workers.dev#f',
    '',
  ];
  for (const url of refused)
    await rejects(readWorkerLive(fetchFn, { workerUrl: url }), {
      message: `"${url}" is not the bare URL of a workers.dev Worker; GET /live was not sent`,
    });
  deepEqual(calls, []);
});

test('an answer other than 200 carries its HTTP status and keeps its message', async () => {
  for (const status of [404, 500]) {
    const error = await readLiveBuild(answering('gone', status).fetchFn, owner).catch((e: unknown) => e);
    equal(error instanceof WorkerLiveError && error.status, status);
    equal((error as Error).message, `GET ${workerUrl}/live returned ${status}: gone`);
  }
  const noJson = await readLiveBuild(answering('<html>').fetchFn, owner).catch((e: unknown) => e);
  equal(noJson instanceof WorkerLiveError, false);
});

test('readLiveSummary gives the build and the whole object from one credential-free call', async () => {
  const { fetchFn, calls } = answering('{"build":"abc","hosts":{"online":1,"total":1},"queued":2}');
  const read = await readLiveSummary(fetchFn, owner);
  deepEqual([read.build, read.data.queued, calls.length], ['abc', 2, 1]);
  equal(read.call, `GET ${workerUrl}/live`);
  equal(new Headers(calls[0]?.init.headers).has('authorization'), false);
  deepEqual((await readLiveSummary(answering('[1]').fetchFn, owner)).data, {});
  equal((await readLiveSummary(answering('{}').fetchFn, owner)).build, null);
  await rejects(readLiveSummary(answering('no', 404).fetchFn, owner), { message: `GET ${workerUrl}/live returned 404: no` });
});
