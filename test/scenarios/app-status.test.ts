import { deepEqual, doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { judgeAppStatus, readAppStatus } from '../../scenarios/lib/app-status.ts';
import { Check } from '../../scenarios/lib/check.ts';

const WORKER_URL = 'https://nibfin-42.sub.workers.dev';
const CALL = `GET ${WORKER_URL}/app/status`;
const TOKEN = 'gh-login-made-up-value';
const request = { workerUrl: WORKER_URL, ownerId: 42, token: TOKEN };
/** Made up; only the marker line looks like a key. */
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEmadeup\n-----END RSA PRIVATE KEY-----';

const SLUG = 'nibfin-owner';
const hook = { url: `${WORKER_URL}/webhook`, url_matches: true, secret: 'match' };
const usable = {
  key: 'usable',
  worker_url: `${WORKER_URL}/webhook`,
  hook,
  app: { slug: SLUG, id: 7 },
  installed: true,
  repository_selection: 'all',
  permissions: { contents: 'write', secrets: 'read' },
  events: ['issues'],
};

/** A `fetch` that always answers the same and records what it was asked. */
function answering(body: string, status = 200, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(body, { status, headers });
  };
  return { fetchFn, calls };
}

test('the client sends one GET with the login, follows no redirect and returns every field', async () => {
  const { fetchFn, calls } = answering(JSON.stringify(usable));
  const answer = await readAppStatus(fetchFn, request);
  deepEqual(answer, { text: JSON.stringify(usable), data: usable });
  equal(calls.length, 1);
  equal(calls[0]?.url, `${WORKER_URL}/app/status`);
  equal(calls[0]?.init.method, 'GET');
  equal(calls[0]?.init.redirect, 'manual');
  equal(new Headers(calls[0]?.init.headers).get('authorization'), `Bearer ${TOKEN}`);
});

test("a URL that is not the owner's Worker is refused before any call", async () => {
  const { fetchFn, calls } = answering('{}');
  for (const workerUrl of [
    'http://nibfin-42.sub.workers.dev',
    'https://nibfin-43.sub.workers.dev',
    'https://nibfin-42.sub.workers.dev.example.com',
    'https://nibfin-42.a.b.workers.dev',
    'https://nibfin-42.sub.workers.dev/other',
    '',
  ])
    await rejects(readAppStatus(fetchFn, { ...request, workerUrl }), /is not the Worker URL of the owner 42; .* was not sent/);
  deepEqual(calls, []);
});

test("a failure keeps the status and the Worker's own code, and quotes no other body", async () => {
  const failure = async (body: string, status: number, headers?: Record<string, string>) => {
    const { fetchFn, calls } = answering(body, status, headers);
    const error = await readAppStatus(fetchFn, request).then(
      () => undefined,
      (e: Error) => e,
    );
    equal(calls.length, 1);
    return error?.message;
  };
  equal(await failure('{"code":"NOT_OWNER","message":"not yours"}', 403), `${CALL} returned 403: NOT_OWNER not yours`);
  const bare = (status: number) => `${CALL} returned ${status} without the Worker's code and message`;
  equal(await failure('<html>private</html>', 502), bare(502));
  equal(await failure('{"message":"private"}', 500), bare(500));
  equal(await failure('', 302, { location: 'https://example.com/' }), bare(302));
  for (const body of ['private text', '["private"]', 'null'])
    equal(await failure(body, 200), `${CALL} returned 200 without a JSON object (body not shown)`);
});

test('no response names the lowest cause, and an aborted run rethrows its reason', async () => {
  const failing =
    (error: Error): typeof fetch =>
      async () => {
        throw error;
      };
  const reset = new Error('socket', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  await rejects(readAppStatus(failing(new TypeError('fetch failed', { cause: reset })), request), {
    message: `${CALL} got no response: ECONNRESET`,
  });
  await rejects(readAppStatus(failing(new DOMException('timed out', 'TimeoutError')), request), {
    message: `${CALL} got no response: timed out`,
  });
  const stop = new AbortController();
  const reason = new Error('the run was stopped');
  const waiting: typeof fetch = (_, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      stop.abort(reason);
    });
  await rejects(readAppStatus(waiting, request, stop.signal), (e) => e === reason);
});

function judged(data: Record<string, unknown>) {
  const c = new Check();
  const secret = judgeAppStatus(c, { text: JSON.stringify(data), data }, WORKER_URL, SLUG);
  return { secret, problems: c.problems };
}

test('a usable key with this webhook passes, with a matching or a hidden secret', () => {
  for (const secret of ['match', 'hidden'])
    deepEqual(judged({ ...usable, hook: { ...hook, secret } }), { secret, problems: [] });
});

test('an App that is not installed fails with the field, its value and the call', () => {
  const notInstalled = `R5.88: ${CALL}: installed is false, expected true: the App is not installed on the test owner's account`;
  deepEqual(judged({ ...usable, installed: false }), { secret: 'match', problems: [notInstalled] });
  // A webhook problem and the missing installation do not hide each other.
  const both = judged({ ...usable, installed: false, hook: { ...hook, secret: 'absent' } }).problems;
  equal(both.length, 2);
  equal(both[0], notInstalled);
  match(both[1] ?? '', /hook\.secret is "absent"/);
});

test('a key that is not usable is one problem, without any about the installation or the webhook', () => {
  for (const key of ['missing', 'invalid', 'rejected'])
    deepEqual(judged({ key, worker_url: `${WORKER_URL}/webhook` }), {
      secret: undefined,
      problems: [`R5.88: ${CALL}: key is "${key}", expected "usable"`],
    });
});

test('a secret reported as wrong or absent fails with that word', () => {
  for (const secret of ['mismatch', 'absent']) {
    const r = judged({ ...usable, hook: { ...hook, secret } });
    equal(r.secret, undefined);
    equal(r.problems.length, 1);
    ok(r.problems[0]?.startsWith(`R5.88: ${CALL}: hook.secret is "${secret}", expected`), r.problems[0]);
  }
});

test('another webhook URL fails whatever the Worker says about it, and only its origin and path are shown', () => {
  const url = (value: unknown) =>
    judged({ ...usable, worker_url: value, hook: { ...hook, url: value, url_matches: true } }).problems;
  const expected = `expected ${WORKER_URL}/webhook`;
  deepEqual(url('https://other.example/hook'), [`R5.88: ${CALL}: hook.url is https://other.example/hook, ${expected}`]);
  deepEqual(url('https://user:private@other.example/hook?k=private#private'), [
    `R5.88: ${CALL}: hook.url is https://other.example/hook (the rest is not shown), ${expected}`,
  ]);
  for (const value of ['private', null, 7])
    deepEqual(url(value), [`R5.88: ${CALL}: hook.url is a value that is not a URL (not shown), ${expected}`]);
});

test("the App's slug must be the one GitHub reports", () => {
  const slug = (app: unknown) => judged({ ...usable, app });
  const failed = (problem: string) => ({ secret: 'match', problems: [`R5.88: ${CALL}: ${problem}`] });
  deepEqual(slug({ slug: SLUG, id: 7 }), { secret: 'match', problems: [] });
  deepEqual(slug({ slug: 'nibfin-other', id: 7 }), failed('app.slug is "nibfin-other", expected "nibfin-owner"'));
  for (const app of [{ id: 7 }, undefined, null, SLUG]) deepEqual(slug(app), failed('not reachable: the answer has no app.slug'));
  for (const value of ['private value', '', '../user', null, 7, { slug: SLUG }])
    deepEqual(slug({ slug: value, id: 7 }), failed('app.slug is an undocumented value (not shown)'));
});

test('a field the answer lacks is not reachable and is not inferred', () => {
  const lacks = (field: string) => `R5.88: ${CALL}: not reachable: the answer has no ${field}`;
  deepEqual(judged({ ...usable, key: undefined }).problems, [lacks('key')]);
  // `repository_selection` is still there, and says nothing in place of `installed`.
  deepEqual(judged({ ...usable, installed: undefined }).problems, [lacks('installed')]);
  deepEqual(judged({ ...usable, hook: { url_matches: true, secret: 'match' } }).problems, [lacks('hook.url')]);
  deepEqual(judged({ ...usable, hook: { url: hook.url, url_matches: true } }).problems, [lacks('hook.secret')]);
  deepEqual(judged({ ...usable, hook: undefined }).problems, [lacks('hook.url'), lacks('hook.secret')]);
});

test('an undocumented value fails and is not shown', () => {
  for (const value of ['private-value', { value: 'private-value' }, null]) {
    deepEqual(judged({ ...usable, key: value }).problems, [`R5.88: ${CALL}: key is an undocumented value (not shown)`]);
    deepEqual(judged({ ...usable, installed: value }).problems, [
      `R5.88: ${CALL}: installed is an undocumented value (not shown)`,
    ]);
    deepEqual(judged({ ...usable, hook: { ...hook, secret: value } }).problems, [
      `R5.88: ${CALL}: hook.secret is an undocumented value (not shown)`,
    ]);
  }
});

test('a key block or a field named like a secret fails with its place and never its value', () => {
  const { problems } = judged({
    ...usable,
    note: PEM,
    webhook_secret: 'private-value',
    hook: { ...hook, token: 'private-value' },
    permissions: { secrets: PEM, nested: { secret: 'private-value' } },
  });
  const at = (what: string, where: string) => `R5.88: ${CALL}: the answer has ${what} at ${where} (value not shown)`;
  deepEqual(problems.sort(), [
    at('a field named like a secret', 'hook.token'),
    at('a field named like a secret', 'permissions.nested.secret'),
    at('a field named like a secret', 'webhook_secret'),
    at('a key block', 'note'),
    at('a key block', 'permissions.secrets'),
  ]);
  doesNotMatch(problems.join('\n'), /MIIE|BEGIN|private-value/);
  // An answer about an unusable key is searched too.
  match(judged({ key: 'invalid', note: PEM }).problems.join('\n'), /a key block at note/);
});
