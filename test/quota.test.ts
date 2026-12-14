// The used-up Cloudflare quota is recognised in the forms `gh nibfin` and the staging Worker produce,
// on every path a command or request takes, and only the first report stops the run (Proposal R8.40).
import { deepEqual, equal, ok, rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { STAGING_WORKER_URL } from '../src/host/config.ts';
import type { ExecResult, Running } from '../src/host/exec.ts';
import { createHostContext } from '../src/host/context.ts';
import { createServices } from '../src/host/services.ts';
import { createQuotaWatch, findGhNibfinQuota, findWorkerQuota, quotaStopOf } from '../src/quota.ts';

const RESET = '2026-12-15T00:00:00Z';
const MESSAGE = `the Worker's Cloudflare Durable Objects daily limit is used up; it recovers at ${RESET}`;
const LINE = `worker_quota_exceeded: ${MESSAGE}`;
const found = { message: MESSAGE, recovery: `at ${RESET}` };

test("gh nibfin's failure line, --json object and nested status errors are recognised", () => {
  deepEqual(findGhNibfinQuota('', `${LINE}\r\n`), found);
  deepEqual(findGhNibfinQuota(JSON.stringify({ code: 'worker_quota_exceeded', message: MESSAGE }), ''), found);
  const status = { repos: [{ queueError: { code: 'worker_quota_exceeded', message: MESSAGE } }] };
  deepEqual(findGhNibfinQuota(JSON.stringify(status, null, 2), ''), found);
});

test("gh nibfin's text forms of a status part and a list item are recognised", () => {
  deepEqual(findGhNibfinQuota(`queue: ${LINE}\n`, ''), found);
  deepEqual(findGhNibfinQuota(`repos\nnibfin-host: unknown: ${LINE}\n`, ''), found);
  deepEqual(findGhNibfinQuota(`  owner/repo#1 (${LINE})\n`, ''), found);
  const daily = `the daily request limit is used up; it recovers at 00:00 UTC (${RESET})`;
  const expected = { message: daily, recovery: `at 00:00 UTC (${RESET})` };
  deepEqual(findGhNibfinQuota('', `worker_quota_exceeded: ${daily}`), expected);
  deepEqual(findGhNibfinQuota(`  owner/repo#1 (worker_quota_exceeded: ${daily})`, ''), expected);
  equal(findGhNibfinQuota('', 'worker_quota_exceeded: used up')?.recovery, 'not reported');
});

test('other gh nibfin output is no quota report', () => {
  equal(findGhNibfinQuota('', `worker_error: ${MESSAGE}`), undefined);
  equal(findGhNibfinQuota(JSON.stringify({ code: 'worker_error', message: MESSAGE }), ''), undefined);
  // A quoted string in a JSON document, such as an Issue title, is no error.
  equal(findGhNibfinQuota(JSON.stringify({ title: `(${LINE})` }), ''), undefined);
  equal(findGhNibfinQuota('the code worker_quota_exceeded is documented', ''), undefined);
});

test("the Worker's JSON answer, its MCP error and Cloudflare's 1027 are recognised", () => {
  const answer = { code: 'CLOUDFLARE_QUOTA_EXCEEDED', message: 'used up', quota: 'durable_objects', reset_at: RESET };
  deepEqual(findWorkerQuota(503, 'application/json', JSON.stringify(answer)), { message: 'used up', recovery: `at ${RESET}` });
  const rpc = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    error: { code: -32603, message: 'used up', data: { code: 'CLOUDFLARE_QUOTA_EXCEEDED', reset_at: RESET } },
  });
  for (const status of [200, 503])
    deepEqual(findWorkerQuota(status, 'application/json', rpc), { message: 'used up', recovery: `at ${RESET}` });
  const page = findWorkerQuota(429, 'text/html', '<h1>Error 1027</h1>', new Date('2026-12-14T13:00:00Z'));
  equal(page?.recovery, "at 00:00 UTC (2026-12-15T00:00:00.000Z); the answer names no time, Cloudflare's daily limits reset then");
});

test('other Worker answers are no quota report', () => {
  equal(findWorkerQuota(503, 'application/json', '{"code":"OTHER","message":"1027"}'), undefined);
  equal(findWorkerQuota(200, 'text/html', 'build 1027'), undefined);
  equal(findWorkerQuota(500, 'text/plain', 'internal error'), undefined);
});

const result = (stdout: string, stderr = '', code = 1): ExecResult => ({ code, stdout, stderr });

test('a wrapped exec reports gh nibfin only, also inside a peer session, and returns the result unchanged', async () => {
  const watch = createQuotaWatch(() => {});
  const answer = result('', LINE);
  const exec = watch.wrapExec(async () => answer);
  strictEqual(await exec(['gh', 'api', 'nibfin']), answer);
  strictEqual(await exec(['cat', 'gh', 'log']), answer);
  equal(watch.signal.aborted, false);
  strictEqual(await exec(['sudo', '-u', 'peer', '/bin/sh', '-c', 'script', 'sh', '', 'gh', 'nibfin', 'runner', 'add', '--repo', 'x']), answer);
  const stop = quotaStopOf(watch.signal);
  equal(stop?.source, 'gh nibfin');
  equal(stop?.where, 'gh nibfin runner add');
  equal(stop?.message, MESSAGE);
  equal(stop?.recovery, `at ${RESET}`);
  equal(stop?.reason, `the Cloudflare quota is used up; it recovers at ${RESET}`);
  deepEqual(stop?.during, []);
});

test('only the first report is kept, without any secret', async () => {
  const secret = 'planted-secret-value';
  const watch = createQuotaWatch(() => {}, () => [secret]);
  const exec = watch.wrapExec(async () => result('', `worker_quota_exceeded: ${secret} ghp_${'a'.repeat(36)}; it recovers at ${secret}`));
  await exec(['gh', 'nibfin', 'status', secret, 'third']);
  const first = quotaStopOf(watch.signal);
  // The command keeps at most two arguments.
  ok(first?.where.startsWith('gh nibfin status ') && !first.where.includes('third'));
  ok(!JSON.stringify(first).includes(secret));
  ok(!JSON.stringify(first).includes('ghp_'));
  watch.ghNibfin(JSON.stringify({ code: 'worker_quota_exceeded', message: 'later' }), 'gh nibfin dashboard GET /x');
  strictEqual(quotaStopOf(watch.signal), first);
});

test('a wrapped start scans the output when a wait settles and when the child stops', async () => {
  for (const by of ['waitFor', 'stop'] as const) {
    const watch = createQuotaWatch(() => {});
    const child: Running = {
      output: () => `${LINE}\n`,
      waitFor: async () => {
        throw new Error('exited 1');
      },
      stop: async () => result('', LINE),
    };
    const running = watch.wrapStart(() => child)(['gh', 'nibfin', 'dashboard', '--no-browser']);
    equal(watch.signal.aborted, false);
    if (by === 'waitFor') await rejects(running.waitFor(/url/, 10), /exited 1/);
    else await running.stop();
    equal(quotaStopOf(watch.signal)?.where, 'gh nibfin dashboard --no-browser', by);
    strictEqual(watch.wrapStart(() => child)(['podman', 'events']), child);
  }
});

test('a wrapped fetch reports a staging Worker answer and leaves it readable', async () => {
  const body = JSON.stringify({ code: 'CLOUDFLARE_QUOTA_EXCEEDED', message: 'used up', reset_at: RESET });
  const answer = () => new Response(body, { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const watch = createQuotaWatch(() => {});
  const fetchFn = watch.wrapFetch(async () => answer());
  equal(await (await fetchFn('https://nibfin-worker.example.workers.dev/live')).text(), body);
  equal(watch.signal.aborted, false);
  const res = await fetchFn(new URL('/mcp?token=query', STAGING_WORKER_URL), { method: 'POST' });
  equal(await res.text(), body);
  const stop = quotaStopOf(watch.signal);
  equal(stop?.source, 'staging Worker');
  equal(stop?.where, 'POST /mcp');
});

test('a wrapped fetch does not read an event stream', async () => {
  const watch = createQuotaWatch(() => {});
  const res = new Response('data: x\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  Object.defineProperty(res, 'clone', {
    value: () => {
      throw new Error('read');
    },
  });
  strictEqual(await watch.wrapFetch(async () => res)(`${STAGING_WORKER_URL}/mcp`), res);
  equal(watch.signal.aborted, false);
});

test("the host context gives scenarios the services' watched fetch and scan", () => {
  // Creating the services reads no environment and touches nothing.
  const services = createServices('/none', () => {}, {});
  const ctx = createHostContext(services);
  strictEqual(ctx.quota?.fetch, services.fetch);
  ctx.quota?.ghNibfin(JSON.stringify({ code: 'worker_quota_exceeded', message: MESSAGE }), 'gh nibfin dashboard GET /x');
  equal(quotaStopOf(services.quota?.signal)?.where, 'gh nibfin dashboard GET /x');
});
