import { deepEqual, doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { judgeAppStatus, judgeApproval, readAppStatus, readLiveBuild } from '../../scenarios/lib/app-status.ts';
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
  events: ['issues', 'push'],
};
/** The App as GitHub reports it, with the same permissions and events. */
const app = { slug: SLUG, permissions: usable.permissions, events: usable.events };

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

test('the build is read from /live without a credential; a Worker that names none gives null', async () => {
  const worker = { workerUrl: WORKER_URL, ownerId: 42 };
  const { fetchFn, calls } = answering('{"build":"abc","jobs":1}');
  equal(await readLiveBuild(fetchFn, worker), 'abc');
  deepEqual([calls.length, calls[0]?.url, calls[0]?.init.redirect], [1, `${WORKER_URL}/live`, 'manual']);
  equal(new Headers(calls[0]?.init.headers).get('authorization'), null);
  for (const body of ['{"build":null}', '{}']) equal(await readLiveBuild(answering(body).fetchFn, worker), null);
  await rejects(readLiveBuild(answering('', 302).fetchFn, worker), { message: `GET ${WORKER_URL}/live returned 302 without the Worker's code and message` });
  const other = answering('{}');
  await rejects(readLiveBuild(other.fetchFn, { ...worker, ownerId: 43 }), /is not the Worker URL of the owner 43; GET \/live was not sent/);
  deepEqual(other.calls, []);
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
  const secret = judgeAppStatus(c, { text: JSON.stringify(data), data }, WORKER_URL, app);
  return { secret, problems: c.problems };
}

/** The problems of an endpoint's answer and an App that differ from the equal ones by the given fields. */
function approval(answer: Record<string, unknown>, declared: Record<string, unknown> = {}): string[] {
  const c = new Check();
  judgeApproval(c, { ...usable, ...answer }, WORKER_URL, { ...app, ...declared });
  return c.problems;
}
const waiting = (items: string) =>
  `R5.88: ${CALL}: the installation has not approved everything the App declares (GET /apps/${SLUG}): ${items}. ` +
  "It is waiting for the Owner's approval (R5.40) at https://github.com/settings/installations";
const undeclared = (items: string) =>
  `R5.88: ${CALL}: the answer has approved items that the App does not declare (GET /apps/${SLUG}): ${items}`;

test('approved permissions and events equal to the declared ones pass, in any order', () => {
  deepEqual(approval({}), []);
  deepEqual(approval({ permissions: { secrets: 'read', contents: 'write' }, events: ['push', 'issues', 'push'] }), []);
  deepEqual(approval({ permissions: {}, events: [] }, { permissions: {}, events: [] }), []);
});

test('what the App declares and the installation lacks waits for the approval, all in one failure', () => {
  deepEqual(approval({ permissions: { contents: 'write' } }), [waiting('secrets: read (approved: none)')]);
  deepEqual(approval({ events: ['issues'] }), [waiting('event push')]);
  deepEqual(approval({ permissions: { contents: 'read', secrets: 'read' } }), [waiting('contents: write (approved: read)')]);
  deepEqual(approval({ permissions: { contents: 'read' }, events: [] }), [
    waiting('contents: write (approved: read), secrets: read (approved: none), event issues, event push'),
  ]);
  // A name that every object inherits is still missing.
  deepEqual(approval({}, { permissions: { ...app.permissions, constructor: 'read' } }), [
    waiting('constructor: read (approved: none)'),
  ]);
});

test('an approved item or level the App does not declare is a failure of its own', () => {
  const permissions = { contents: 'admin', secrets: 'read', checks: 'read' };
  deepEqual(approval({ permissions: { ...usable.permissions, checks: 'read' } }), [undeclared('checks: read (declared: none)')]);
  deepEqual(approval({ events: ['issues', 'push', 'label'] }), [undeclared('event label')]);
  deepEqual(approval({ permissions }), [undeclared('contents: admin (declared: write), checks: read (declared: none)')]);
  deepEqual(approval({ permissions, events: ['issues'] }), [
    waiting('event push'),
    undeclared('contents: admin (declared: write), checks: read (declared: none)'),
  ]);
});

const MALFORMED = {
  permissions: [null, 'private-value', ['contents'], { contents: 'private-value' }, { contents: null }, { 'private-value': 'read' }],
  events: [null, 'private-value', { push: true }, ['private-value'], [7]],
};

test('a missing or malformed field is named without its value, and the other field is still judged', () => {
  for (const [field, other, lack, problem] of [
    ['permissions', 'events', { events: ['issues'] }, waiting('event push')],
    ['events', 'permissions', { permissions: { contents: 'write' } }, waiting('secrets: read (approved: none)')],
  ] as const) {
    const missing = `R5.88: ${CALL}: not reachable: the answer has no ${field}`;
    deepEqual(approval({ [field]: undefined }), [missing]);
    deepEqual(approval({ ...lack, [field]: undefined }), [missing, problem], `${other} is judged`);
    const notCompared = `R5.88: ${CALL}: ${field} was not compared, because GitHub's answer to GET /apps/${SLUG} has`;
    deepEqual(approval({}, { [field]: undefined }), [`${notCompared} no ${field}`]);
    deepEqual(approval(lack, { [field]: undefined }), [`${notCompared} no ${field}`, problem], `${other} is judged`);
    for (const value of MALFORMED[field]) {
      deepEqual(approval({ ...lack, [field]: value }), [
        `R5.88: ${CALL}: ${field} is an undocumented value (not shown)`,
        problem,
      ]);
      deepEqual(approval(lack, { [field]: value }), [`${notCompared} ${field} of an undocumented form (not shown)`, problem]);
    }
  }
});

test('the approval is judged only for an installed App, and its failure keeps the state of the webhook secret', () => {
  const none = { permissions: undefined, events: undefined };
  equal(judged({ ...usable, ...none, installed: false }).problems.length, 1);
  equal(judged({ ...usable, ...none, key: 'invalid' }).problems.length, 1);
  deepEqual(judged({ ...usable, events: ['issues'] }), { secret: 'match', problems: [waiting('event push')] });
});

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
    `R5.88: ${CALL}: permissions is an undocumented value (not shown)`,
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
