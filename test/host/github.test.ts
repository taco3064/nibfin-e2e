import { deepEqual, doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub, GitHubError, GitHubNoResponse, isRepeatable } from '../../src/host/github.ts';
import type { RateLimitWaited } from '../../src/host/github.ts';

test('download follows the redirect without the Authorization header and keeps its URL out of errors', async () => {
  const seen: { url: string; auth: string | null; redirect?: string }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
    if (url.startsWith('https://api.example/'))
      return new Response(null, { status: 302, headers: { Location: 'https://logs.example/signed?sig=abc' } });
    if (url.includes('sig=abc')) return new Response('2026-11-26T00:00:00Z hello\n', { status: 200 });
    return new Response('gone', { status: 410 });
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example');
  deepEqual(await gh.download('/repos/o/r/actions/jobs/1/logs'), { status: 200, text: '2026-11-26T00:00:00Z hello\n' });
  deepEqual(
    seen.map((s) => [s.auth, s.redirect]),
    [
      ['Bearer tok', 'manual'],
      [null, undefined],
    ],
  );

  const failing = createGitHub(
    () => 'tok',
    async (input) =>
      String(input).startsWith('https://api.example/')
        ? new Response(null, { status: 302, headers: { Location: 'https://logs.example/x?sig=secret' } })
        : new Response('no', { status: 403 }),
    'https://api.example',
  );
  const err = await failing.download('/repos/o/r/actions/jobs/1/logs').catch((e: Error) => e.message);
  equal(String(err).includes('sig=secret'), false);
  equal(String(err).includes('403'), true);
  const allowed = createGitHub(
    () => 'tok',
    async () => new Response('{"message":"Not Found"}', { status: 404 }),
    'https://api.example',
  );
  equal((await allowed.download('/x', [404])).status, 404);
  await rejects(allowed.download('/x'), /GET \/x returned 404/);
});

const NOW = 1_800_000_000_000;

function waitHarness(maxWaitMs?: number) {
  const slept: number[] = [];
  const lines: string[] = [];
  return {
    slept,
    lines,
    wait: {
      log: (l: string) => lines.push(l),
      maxWaitMs,
      sleep: async (ms: number) => void slept.push(ms),
      now: () => NOW,
    },
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const primary = (resetInS: number, status = 403) =>
  json({ message: 'API rate limit exceeded for user ID 1.' }, status, {
    'x-ratelimit-remaining': '0',
    'x-ratelimit-reset': String(NOW / 1000 + resetInS),
  });

/** A fake fetch that answers each call with the next response and records method and URL. */
function sequence(...responses: Response[]) {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    const next = responses.shift();
    if (!next) throw new Error('unexpected call');
    return next;
  };
  return { calls, fetchFn };
}

test('a primary rate limit on a read is waited out until the reset and the read repeated', async () => {
  const h = waitHarness();
  const f = sequence(primary(30), json({ id: 1 }));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  deepEqual(await gh.rest('GET', '/repos/o/r'), { status: 200, data: { id: 1 } });
  deepEqual(h.slept, [31_000]);
  deepEqual(h.lines, ['GitHub GET /repos/o/r rate-limited (403); waiting 31 s']);
  deepEqual(f.calls, ['GET https://api.example/repos/o/r', 'GET https://api.example/repos/o/r']);
});

test('a secondary rate limit with retry-after is waited out', async () => {
  const h = waitHarness();
  const f = sequence(json({ message: 'slow down' }, 429, { 'retry-after': '5' }), json([]));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  deepEqual((await gh.rest('GET', '/x')).data, []);
  deepEqual(h.slept, [5_000]);
});

test('a secondary rate limit named only by its message backs off exponentially', async () => {
  const h = waitHarness();
  const secondary = () => json({ message: 'You have exceeded a secondary rate limit.' }, 403);
  const f = sequence(secondary(), secondary(), json({ ok: true }));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  deepEqual((await gh.rest('GET', '/x')).data, { ok: true });
  deepEqual(h.slept, [60_000, 120_000]);
});

test('a reset beyond the wait limit fails at once and says so', async () => {
  const h = waitHarness(10 * 60_000);
  const f = sequence(primary(3600));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  const err = await gh.rest('GET', '/x').catch((e: unknown) => e);
  ok(err instanceof GitHubError);
  equal(err.status, 403);
  match(
    err.message,
    /^GitHub GET \/x returned 403: API rate limit exceeded.*; rate limit resets in 3601 s, beyond the 600 s wait limit$/,
  );
  deepEqual(h.slept, []);
  equal(f.calls.length, 1);
});

test('a rate limit that persists after a wait fails with a message that says it waited', async () => {
  const h = waitHarness(60_000);
  const f = sequence(primary(20, 429), primary(50, 429));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  const err = await gh.rest('GET', '/x').catch((e: unknown) => e);
  ok(err instanceof GitHubError);
  equal(err.status, 429);
  match(err.message, /beyond the 60 s wait limit \(after waiting 21 s for the rate limit\)$/);
  deepEqual(h.slept, [21_000]);
});

test('a plain 403 fails at once without waiting', async () => {
  const h = waitHarness();
  const f = sequence(json({ message: 'Resource not accessible by integration' }, 403));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  await rejects(gh.rest('GET', '/x'), /GET \/x returned 403: Resource not accessible by integration$/);
  deepEqual(h.slept, []);
});

test('rate-limited writes, GraphQL included, are not repeated', async () => {
  for (const run of [
    (gh: ReturnType<typeof createGitHub>) => gh.rest('PUT', '/x', { a: 1 }),
    (gh: ReturnType<typeof createGitHub>) => gh.rest('POST', '/x', { a: 1 }),
    (gh: ReturnType<typeof createGitHub>) => gh.graphql('query { viewer { login } }', {}),
  ]) {
    const h = waitHarness();
    const f = sequence(primary(5));
    const err = await run(createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait)).catch((e: unknown) => e);
    ok(err instanceof GitHubError);
    equal(err.message.includes('waiting'), false);
    deepEqual(h.slept, []);
    equal(f.calls.length, 1);
  }
});

test('a list rate-limited on page 2 continues from page 2', async () => {
  const h = waitHarness();
  const page1 = Array.from({ length: 100 }, (_, i) => i);
  const f = sequence(json(page1), primary(10), json([100, 101]));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  deepEqual(await gh.list('/repos/o/r/issues?state=open'), [...page1, 100, 101]);
  deepEqual(f.calls, [
    'GET https://api.example/repos/o/r/issues?state=open&per_page=100&page=1',
    'GET https://api.example/repos/o/r/issues?state=open&per_page=100&page=2',
    'GET https://api.example/repos/o/r/issues?state=open&per_page=100&page=2',
  ]);
  deepEqual(h.slept, [11_000]);
});

test('a listByLink rate-limited on a cursor page repeats the same cursor', async () => {
  const h = waitHarness();
  const next = 'https://api.example/repos/o/r/activity?per_page=100&after=c1';
  const f = sequence(json([1], 200, { link: `<${next}>; rel="next"` }), primary(1), json([2]));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  deepEqual(await gh.listByLink('/repos/o/r/activity'), [1, 2]);
  deepEqual(f.calls.slice(1), [`GET ${next}`, `GET ${next}`]);
});

test('a status listed in allow is returned, not waited', async () => {
  const h = waitHarness();
  const f = sequence(primary(5));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  equal((await gh.rest('GET', '/x', undefined, [403])).status, 403);
  deepEqual(h.slept, []);
});

test('download waits out a rate-limited API response and still drops the token on the redirect', async () => {
  const h = waitHarness();
  const auth: (string | null)[] = [];
  const responses = [
    primary(2),
    new Response(null, { status: 302, headers: { Location: 'https://logs.example/signed?sig=abc' } }),
    new Response('log\n'),
  ];
  const fetchFn: typeof fetch = async (_input, init) => {
    auth.push(new Headers(init?.headers).get('authorization'));
    const next = responses.shift();
    if (!next) throw new Error('unexpected call');
    return next;
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', h.wait);
  deepEqual(await gh.download('/repos/o/r/actions/jobs/1/logs'), { status: 200, text: 'log\n' });
  deepEqual(auth, ['Bearer tok', 'Bearer tok', null]);
  deepEqual(h.slept, [3_000]);
  equal(
    h.lines.some((l) => l.includes('sig=')),
    false,
  );
});

test('download never waits on the redirected response', async () => {
  const h = waitHarness();
  const f = sequence(
    new Response(null, { status: 302, headers: { Location: 'https://logs.example/x?sig=secret' } }),
    primary(2),
  );
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example', h.wait);
  const err = await gh.download('/logs').catch((e: Error) => e.message);
  equal(err, 'GitHub GET /logs returned 403: the redirected download failed');
  deepEqual(h.slept, []);
});

test('a client created without the wait option fails at once on a rate limit', async () => {
  const f = sequence(primary(5));
  const gh = createGitHub(() => 'tok', f.fetchFn, 'https://api.example');
  await rejects(
    gh.rest('GET', '/x'),
    (e: unknown) => e instanceof GitHubError && e.status === 403 && !e.message.includes('wait'),
  );
  equal(f.calls.length, 1);
});

/** A rejection shaped like Node's: \`TypeError('fetch failed')\` with the system error in \`cause\`. */
const noResponse = (code: string) =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`read ${code}`), { code }) });

function retryHarness() {
  const slept: number[] = [];
  const lines: string[] = [];
  return { slept, lines, retry: { log: (l: string) => lines.push(l), sleep: async (ms: number) => void slept.push(ms) } };
}

/** A fake fetch that answers each call with the next step: a Response, or an error to reject with. */
function steps(...answers: (Response | Error)[]) {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    const next = answers.shift();
    if (!next) throw new Error('unexpected call');
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetchFn };
}

test('a read that gets no response once is sent again and returns the second response', async () => {
  const { slept, lines, retry } = retryHarness();
  const { calls, fetchFn } = steps(noResponse('ECONNRESET'), json({ ok: 1 }));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  deepEqual(await gh.rest('GET', '/repos/o/r/actions/runners'), { status: 200, data: { ok: 1 } });
  equal(calls.length, 2);
  deepEqual(slept, [3000]);
  equal(lines.length, 1);
  match(String(lines[0]), /^GitHub GET \/repos\/o\/r\/actions\/runners got no response \(ECONNRESET\); trying again in 3 s \(try 2 of 3\)$/);
  equal(String(lines[0]).includes('tok'), false);
});

test('a read that never gets a response fails after the bounded tries and names the call and the cause', async () => {
  const { slept, lines, retry } = retryHarness();
  const original = noResponse('ENOTFOUND');
  const { calls, fetchFn } = steps(original, noResponse('ENOTFOUND'), noResponse('ENOTFOUND'));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  const err = await gh.rest('GET', '/x').catch((e: unknown) => e);
  ok(err instanceof GitHubNoResponse);
  equal(err instanceof GitHubError, false);
  equal(err.message, 'GitHub GET /x got no response: ENOTFOUND (after 3 tries)');
  ok(err.cause instanceof TypeError);
  equal(calls.length, 3);
  deepEqual(slept, [3000, 3000]);
  equal(lines.length, 2);
  equal(err.message.includes('tok'), false);
});

test('a write or GraphQL call that gets no response is not repeated', async () => {
  const { slept, retry } = retryHarness();
  const post = steps(noResponse('ECONNRESET'));
  const gh = createGitHub(() => 'tok', post.fetchFn, 'https://api.example', undefined, retry);
  await rejects(gh.rest('POST', '/repos/o/r/dispatches', {}), (e: unknown) => {
    ok(e instanceof GitHubNoResponse);
    equal(e.message, 'GitHub POST /repos/o/r/dispatches got no response: ECONNRESET');
    return true;
  });
  equal(post.calls.length, 1);
  const gql = steps(noResponse('UND_ERR_CONNECT_TIMEOUT'));
  const g2 = createGitHub(() => 'tok', gql.fetchFn, 'https://api.example', undefined, retry);
  await rejects(g2.graphql('{ viewer { login } }', {}), /^GitHubNoResponse: GitHub POST \/graphql got no response: UND_ERR_CONNECT_TIMEOUT$/);
  equal(gql.calls.length, 1);
  deepEqual(slept, []);
});

test('a list page that gets no response once continues from that page', async () => {
  const { retry } = retryHarness();
  const full = Array.from({ length: 100 }, (_, i) => i);
  const { calls, fetchFn } = steps(json(full), noResponse('ECONNRESET'), json([100]));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  equal((await gh.list<number>('/r')).length, 101);
  deepEqual(calls.slice(1), ['GET https://api.example/r?per_page=100&page=2', 'GET https://api.example/r?per_page=100&page=2']);
});

test('a listByLink cursor page that gets no response once repeats the same cursor', async () => {
  const { retry } = retryHarness();
  const next = 'https://api.example/r?per_page=100&cursor=abc';
  const { calls, fetchFn } = steps(json([1], 200, { link: `<${next}>; rel="next"` }), noResponse('ECONNRESET'), json([2]));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  deepEqual(await gh.listByLink<number>('/r'), [1, 2]);
  deepEqual(calls.slice(1), [`GET ${next}`, `GET ${next}`]);
});

test('a redirected download that gets no response keeps the redirect URL out of the message and the log', async () => {
  const { lines, retry } = retryHarness();
  const signed = 'https://logs.example/signed?sig=secret';
  const redirect = () => new Response(null, { status: 302, headers: { Location: signed } });
  // The cause message carries the redirect host, as Node's would; only its code may be used.
  const reject = () =>
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND logs.example'), { code: 'ENOTFOUND' }),
    });
  const { calls, fetchFn } = steps(redirect(), reject(), reject(), reject());
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  const err = await gh.download('/repos/o/r/actions/jobs/1/logs').catch((e: unknown) => e);
  ok(err instanceof GitHubNoResponse);
  equal(
    err.message,
    'GitHub GET /repos/o/r/actions/jobs/1/logs: the redirected download got no response: ENOTFOUND (after 3 tries)',
  );
  equal(calls.length, 4);
  for (const text of [err.message, ...lines]) {
    equal(text.includes('sig='), false);
    equal(text.includes('logs.example'), false);
  }
  const noCode = steps(redirect(), new TypeError('fetch failed', { cause: new Error('connect to logs.example failed') }));
  const g2 = createGitHub(() => 'tok', noCode.fetchFn, 'https://api.example');
  await rejects(g2.download('/l'), (e: unknown) => {
    ok(e instanceof GitHubNoResponse);
    equal(e.message, 'GitHub GET /l: the redirected download got no response: no error code');
    return true;
  });
});

test('the API-host download step that gets no response once is sent again', async () => {
  const { retry } = retryHarness();
  const { calls, fetchFn } = steps(noResponse('ECONNRESET'), new Response('log', { status: 200 }));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  deepEqual(await gh.download('/l'), { status: 200, text: 'log' });
  equal(calls.length, 2);
});

test('a plain 403 response is not treated as no response', async () => {
  const { slept, lines, retry } = retryHarness();
  const { calls, fetchFn } = steps(json({ message: 'nope' }, 403));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  await rejects(gh.rest('GET', '/x'), (e: unknown) => e instanceof GitHubError && e.status === 403);
  equal(calls.length, 1);
  deepEqual(slept, []);
  deepEqual(lines, []);
});

for (const kind of ['trees', 'commits', 'blobs'] as const) {
  test(`a POST git/${kind} that gets one 502 is sent again and succeeds`, async () => {
    const { slept, lines, retry } = retryHarness();
    const { calls, fetchFn } = steps(json({ message: 'Server Error' }, 502), json({ sha: 'abc' }, 201));
    const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
    deepEqual(await gh.rest('POST', `/repos/o/r/git/${kind}`, { tree: [] }), { status: 201, data: { sha: 'abc' } });
    equal(calls.length, 2);
    deepEqual(slept, [3000]);
    deepEqual(lines, [`GitHub POST /repos/o/r/git/${kind} returned 502; trying again in 3 s (try 2 of 3)`]);
    equal(String(lines[0]).includes('tok'), false);
  });
}

test('a GET that gets one 503 is sent again', async () => {
  const { slept, retry } = retryHarness();
  const { calls, fetchFn } = steps(json({ message: 'Unavailable' }, 503), json({ ok: 1 }));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  deepEqual(await gh.rest('GET', '/repos/o/r/branches/main'), { status: 200, data: { ok: 1 } });
  equal(calls.length, 2);
  deepEqual(slept, [3000]);
});

test('a ref write, a dispatch or GraphQL that gets a 5xx is not sent again', async () => {
  const { slept, lines, retry } = retryHarness();
  for (const [method, p] of [
    ['POST', '/repos/o/r/git/refs'],
    ['PATCH', '/repos/o/r/git/refs/heads/main'],
    ['POST', '/repos/o/r/actions/workflows/w.yml/dispatches'],
    ['POST', '/repos/o/r/issues'],
    ['DELETE', '/repos/o/r/git/refs/heads/x'],
  ] as const) {
    const { calls, fetchFn } = steps(json({ message: 'Server Error' }, 502));
    const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
    await rejects(gh.rest(method, p, {}), (e: unknown) => {
      ok(e instanceof GitHubError);
      equal(e.status, 502);
      equal(e.message, `GitHub ${method} ${p} returned 502: Server Error`);
      return true;
    });
    equal(calls.length, 1, `${method} ${p}`);
  }
  const gql = steps(json({ message: 'Server Error' }, 500));
  const g2 = createGitHub(() => 'tok', gql.fetchFn, 'https://api.example', undefined, retry);
  await rejects(g2.graphql('{ viewer { login } }', {}), (e: unknown) => e instanceof GitHubError && e.status === 500);
  equal(gql.calls.length, 1);
  deepEqual(slept, []);
  deepEqual(lines, []);
});

test('a persistent 5xx on a repeat-safe call fails after the bounded tries, naming the call, the status and the tries', async () => {
  const { slept, lines, retry } = retryHarness();
  const err5 = () => json({ message: 'Server Error' }, 500);
  const { calls, fetchFn } = steps(err5(), err5(), err5());
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  const err = await gh.rest('POST', '/repos/o/r/git/trees', {}).catch((e: unknown) => e);
  ok(err instanceof GitHubError);
  equal(err instanceof GitHubNoResponse, false);
  equal(err.status, 500);
  equal(err.message, 'GitHub POST /repos/o/r/git/trees returned 500: Server Error (after 3 tries)');
  equal(calls.length, 3);
  deepEqual(slept, [3000, 3000]);
  equal(lines.length, 2);
  match(String(lines[1]), /\(try 3 of 3\)$/);
  equal(err.message.includes('tok'), false);
});

test('a GET 500 is retried with its own tries and still ends as a GitHubError', async () => {
  const { retry } = retryHarness();
  const { calls, fetchFn } = steps(json({ message: 'nope' }, 500), json({ message: 'nope' }, 500), json({ message: 'nope' }, 500));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, { ...retry, tries: 3 });
  await rejects(gh.rest('GET', '/x'), (e: unknown) => {
    ok(e instanceof GitHubError);
    equal(e instanceof GitHubNoResponse, false);
    equal(e.message, 'GitHub GET /x returned 500: nope (after 3 tries)');
    return true;
  });
  equal(calls.length, 3);
});

test('an opted-in call gets the 5xx retry; a client without retry tries once', async () => {
  const { retry } = retryHarness();
  const opted = steps(json({ message: 'Bad Gateway' }, 502), json({ ok: 1 }, 201));
  const gh = createGitHub(() => 'tok', opted.fetchFn, 'https://api.example', undefined, retry);
  deepEqual(await gh.rest('PUT', '/repos/o/r/thing', {}, [], { repeatable: true }), { status: 201, data: { ok: 1 } });
  equal(opted.calls.length, 2);
  const plain = steps(json({ message: 'Bad Gateway' }, 502));
  const g2 = createGitHub(() => 'tok', plain.fetchFn, 'https://api.example');
  await rejects(g2.rest('POST', '/repos/o/r/git/trees', {}), /^Error: GitHub POST \/repos\/o\/r\/git\/trees returned 502: Bad Gateway$/);
  equal(plain.calls.length, 1);
});

test('a 5xx listed in allow is returned, not retried', async () => {
  const { slept, retry } = retryHarness();
  const { calls, fetchFn } = steps(json({ message: 'Server Error' }, 502));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  equal((await gh.rest('GET', '/x', undefined, [502])).status, 502);
  equal(calls.length, 1);
  deepEqual(slept, []);
});

test('isRepeatable lists only GET, Git object creations and opted-in calls', () => {
  equal(isRepeatable('GET', '/anything'), true);
  equal(isRepeatable('POST', '/repos/o/r/git/trees'), true);
  equal(isRepeatable('POST', '/repos/o/r/git/blobs'), true);
  equal(isRepeatable('POST', '/repos/o/r/git/commits'), true);
  equal(isRepeatable('POST', '/repos/o/r/git/commits?x=1'), true);
  equal(isRepeatable('POST', '/repos/o/r/git/refs'), false);
  equal(isRepeatable('PATCH', '/repos/o/r/git/trees'), false);
  equal(isRepeatable('POST', '/repos/o/r/git/trees/abc'), false);
  equal(isRepeatable('POST', '/graphql'), false);
  equal(isRepeatable('POST', '/repos/o/r/dispatches', true), true);
});

test('a client without the retry option tries once and still names the call and the cause', async () => {
  const { calls, fetchFn } = steps(noResponse('ECONNRESET'));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example');
  await rejects(gh.rest('GET', '/x'), /^GitHubNoResponse: GitHub GET \/x got no response: ECONNRESET$/);
  equal(calls.length, 1);
});

test('a cause without a code is named by its deepest message, also through an AggregateError', async () => {
  const bad = steps(new TypeError('fetch failed', { cause: new Error('bad port') }));
  await rejects(createGitHub(() => 'tok', bad.fetchFn, 'https://api.example').rest('GET', '/x'), /got no response: bad port$/);
  const dual = steps(
    new TypeError('fetch failed', {
      cause: new AggregateError([Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })], ''),
    }),
  );
  await rejects(createGitHub(() => 'tok', dual.fetchFn, 'https://api.example').rest('GET', '/x'), /got no response: ECONNREFUSED$/);
});

test('an abort is rethrown unchanged and not retried', async () => {
  const { slept, retry } = retryHarness();
  const abort = new DOMException('This operation was aborted', 'AbortError');
  const { calls, fetchFn } = steps(abort, json({}));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry);
  const err = await gh.rest('GET', '/x').catch((e: unknown) => e);
  equal(err, abort);
  equal(calls.length, 1);
  deepEqual(slept, []);
});

test('a no-response retry does not count against the rate-limit wait', async () => {
  const w = waitHarness(120_000);
  const r = retryHarness();
  const { calls, fetchFn } = steps(primary(60), noResponse('ECONNRESET'), noResponse('ECONNRESET'), json({ ok: 1 }));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', w.wait, r.retry);
  deepEqual(await gh.rest('GET', '/x'), { status: 200, data: { ok: 1 } });
  equal(calls.length, 4);
  deepEqual(w.slept, [61_000]);
  deepEqual(r.slept, [3000, 3000]);
});

/** A response timer that fires on the next turn of the event loop and records the bound it was given. */
function timeoutHarness() {
  const bounds: number[] = [];
  return {
    bounds,
    timer: (ms: number, fire: () => void) => {
      bounds.push(ms);
      const t = setImmediate(fire);
      return () => clearImmediate(t);
    },
  };
}

/** A fake fetch whose every call never settles; records method and URL. */
function hanging() {
  const calls: string[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return new Promise<Response>(() => {});
  };
  return { calls, fetchFn };
}

/** A response whose body never finishes. */
const endlessBody = () => new Response(new ReadableStream({ start() {} }), { status: 200 });

test('a read whose fetch never answers times out, is sent again, and fails naming the timeout and the tries', async () => {
  const { slept, lines, retry } = retryHarness();
  const t = timeoutHarness();
  const { calls, fetchFn } = hanging();
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry, { timer: t.timer });
  const err = await gh.rest('GET', '/repos/o/r/issues').catch((e: unknown) => e);
  ok(err instanceof GitHubNoResponse);
  equal(err.message, 'GitHub GET /repos/o/r/issues got no response: timed out after 60 s (after 3 tries)');
  equal(calls.length, 3);
  deepEqual(t.bounds, [60_000, 60_000, 60_000]);
  deepEqual(slept, [3000, 3000]);
  deepEqual(lines, [
    'GitHub GET /repos/o/r/issues got no response (timed out after 60 s); trying again in 3 s (try 2 of 3)',
    'GitHub GET /repos/o/r/issues got no response (timed out after 60 s); trying again in 3 s (try 3 of 3)',
  ]);
});

test('the timeout can be set and a timed-out read that answers on a later try returns that answer', async () => {
  const { retry } = retryHarness();
  const t = timeoutHarness();
  let n = 0;
  const fetchFn: typeof fetch = () => (n++ === 0 ? new Promise<Response>(() => {}) : Promise.resolve(json({ ok: 1 })));
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry, { ms: 5000, timer: t.timer });
  deepEqual(await gh.rest('GET', '/x'), { status: 200, data: { ok: 1 } });
  deepEqual(t.bounds, [5000, 5000]);
});

test('a read whose body never finishes times out the same way', async () => {
  const { lines, retry } = retryHarness();
  const t = timeoutHarness();
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    calls.push(String(input));
    return endlessBody();
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry, { timer: t.timer });
  await rejects(gh.rest('GET', '/x'), (e: unknown) => {
    ok(e instanceof GitHubNoResponse);
    equal(e.message, 'GitHub GET /x got no response: timed out after 60 s (after 3 tries)');
    return true;
  });
  equal(calls.length, 3);
  equal(lines.length, 2);
  const dl = createGitHub(() => 'tok', async () => endlessBody(), 'https://api.example', undefined, undefined, {
    timer: t.timer,
  });
  await rejects(dl.download('/l'), /^GitHubNoResponse: GitHub GET \/l got no response: timed out after 60 s$/);
});

test('a write or GraphQL call that times out is tried once and says its outcome is unknown', async () => {
  const { slept, lines, retry } = retryHarness();
  const t = timeoutHarness();
  const post = hanging();
  const gh = createGitHub(() => 'tok', post.fetchFn, 'https://api.example', undefined, retry, { timer: t.timer });
  await rejects(gh.rest('POST', '/repos/o/r/issues', { title: 't' }), (e: unknown) => {
    ok(e instanceof GitHubNoResponse);
    equal(
      e.message,
      'GitHub POST /repos/o/r/issues got no response: timed out after 60 s; its outcome on GitHub is unknown, so read it back before repeating it',
    );
    return true;
  });
  equal(post.calls.length, 1);
  const gql = hanging();
  const g2 = createGitHub(() => 'tok', gql.fetchFn, 'https://api.example', undefined, retry, { timer: t.timer });
  await rejects(
    g2.graphql('{ viewer { login } }', {}),
    /^GitHubNoResponse: GitHub POST \/graphql got no response: timed out after 60 s; its outcome on GitHub is unknown/,
  );
  equal(gql.calls.length, 1);
  deepEqual(slept, []);
  deepEqual(lines, []);
});

test('a redirected download that times out keeps the redirect URL out of the message', async () => {
  const t = timeoutHarness();
  let n = 0;
  const fetchFn: typeof fetch = () =>
    n++ === 0
      ? Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://logs.example/s?sig=secret' } }))
      : new Promise<Response>(() => {});
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, undefined, { timer: t.timer });
  await rejects(gh.download('/l'), (e: unknown) => {
    ok(e instanceof GitHubNoResponse);
    equal(e.message, 'GitHub GET /l: the redirected download got no response: timed out after 60 s');
    return true;
  });
});

test('an abort of the caller signal while fetch hangs is rethrown as the abort and not retried', async () => {
  const { slept, lines, retry } = retryHarness();
  const caller = new AbortController();
  const reason = new Error('harness budget of 190 min ran out');
  const { calls, fetchFn } = hanging();
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, retry, {
    timer: () => () => {},
    signal: caller.signal,
  });
  const pending = gh.rest('GET', '/x').catch((e: unknown) => e);
  setImmediate(() => caller.abort(reason));
  equal(await pending, reason);
  equal(calls.length, 1);
  deepEqual(slept, []);
  deepEqual(lines, []);
  await rejects(gh.rest('GET', '/y'), (e: unknown) => e === reason);
  equal(calls.length, 1, 'a call after the abort is not sent');
});

test('a fetch given the timeout gets a signal that aborts when the timer fires', async () => {
  const t = timeoutHarness();
  let seen: AbortSignal | undefined;
  const fetchFn: typeof fetch = (_input, init) => {
    seen = init?.signal ?? undefined;
    return new Promise<Response>(() => {});
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, undefined, { timer: t.timer });
  await rejects(gh.rest('GET', '/x'), GitHubNoResponse);
  equal(seen?.aborted, true);
});

test('downloadBytes returns the redirected body as bytes, without the Authorization header or the URL in errors', async () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x80]);
  const seen: (string | null)[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    seen.push(new Headers(init?.headers).get('authorization'));
    return String(input).startsWith('https://api.example/')
      ? new Response(null, { status: 302, headers: { Location: 'https://blob.example/a.zip?sig=secret' } })
      : new Response(bytes, { status: 200 });
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example');
  const got = await gh.downloadBytes('/repos/o/r/actions/artifacts/1/zip');
  equal(got.status, 200);
  deepEqual([...got.bytes], [...bytes]);
  deepEqual(seen, ['Bearer tok', null]);

  const expired = createGitHub(
    () => 'tok',
    async () => new Response('{"message":"Artifact has expired"}', { status: 410 }),
    'https://api.example',
  );
  await rejects(expired.downloadBytes('/z'), /GET \/z returned 410: \{"message":"Artifact has expired"\}/);
  equal((await expired.downloadBytes('/z', [410])).status, 410);

  const failing = createGitHub(
    () => 'tok',
    async (input) =>
      String(input).startsWith('https://api.example/')
        ? new Response(null, { status: 302, headers: { Location: 'https://blob.example/x?sig=secret' } })
        : new Response('denied', { status: 403 }),
    'https://api.example',
  );
  const err = await failing.downloadBytes('/z').catch((e: Error) => e.message);
  equal(err, 'GitHub GET /z returned 403: the redirected download failed');
});

/** `waitHarness` whose wait also collects what `onWait` receives. */
function onWaitHarness(maxWaitMs?: number) {
  const h = waitHarness(maxWaitMs);
  const waits: RateLimitWaited[] = [];
  return { ...h, waits, wait: { ...h.wait, onWait: (w: RateLimitWaited) => void waits.push(w) } };
}

test('onWait gets the method, path, status, length and resume time of each wait it starts', async () => {
  const h = onWaitHarness();
  const f = sequence(
    primary(30),
    json({ message: 'slow down' }, 429, { 'retry-after': '5' }),
    json({ message: 'You have exceeded a secondary rate limit.' }, 403),
    json({ id: 1 }),
  );
  const gh = createGitHub(() => 'tok-secret', f.fetchFn, 'https://api.example', h.wait);
  deepEqual((await gh.rest('GET', '/repos/o/r/issues/1/comments?per_page=100')).data, { id: 1 });
  const path = '/repos/o/r/issues/1/comments?per_page=100';
  deepEqual(h.waits, [
    { method: 'GET', path, status: 403, startedAt: NOW, ms: 31_000, until: NOW + 31_000 },
    { method: 'GET', path, status: 429, startedAt: NOW, ms: 5_000, until: NOW + 5_000 },
    { method: 'GET', path, status: 403, startedAt: NOW, ms: 60_000, until: NOW + 60_000 },
  ]);
  deepEqual(h.slept, [31_000, 5_000, 60_000]);
  // The log line is unchanged, and no record holds the token or a header.
  equal(h.lines[0], `GitHub GET ${path} rate-limited (403); waiting 31 s`);
  const text = JSON.stringify(h.waits);
  doesNotMatch(text, /tok-secret|x-ratelimit|retry-after|authorization/i);
});

test('onWait is not called for a wait beyond the wait limit, nor for a write', async () => {
  const h = onWaitHarness(10 * 60_000);
  const gh = createGitHub(() => 'tok', sequence(primary(3600)).fetchFn, 'https://api.example', h.wait);
  await rejects(gh.rest('GET', '/x'), /beyond the 600 s wait limit$/);
  const w = createGitHub(() => 'tok', sequence(primary(30)).fetchFn, 'https://api.example', h.wait);
  await rejects(w.rest('POST', '/x', {}), /returned 403/);
  deepEqual(h.waits, []);
});
