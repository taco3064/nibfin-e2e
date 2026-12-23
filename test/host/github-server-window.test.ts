import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub, GitHubError } from '../../src/host/github.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const down = () =>
  json(
    { message: 'No server is currently available to service your request' },
    503,
  );

/** A fake fetch, a fake sleep and a clock that advances by each sleep. */
function harness(
  answer: (n: number, url: string) => Response | Error,
  windowMs = 180_000,
) {
  const calls: string[] = [];
  const slept: number[] = [];
  const lines: string[] = [];
  let clock = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    const a = answer(calls.length, String(input));
    if (a instanceof Error) throw a;
    return a;
  };
  const retry = {
    log: (l: string) => lines.push(l),
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
    serverWindowMs: windowMs,
  };
  const gh = createGitHub(
    () => 'tok-secret',
    fetchFn,
    'https://api.example',
    undefined,
    retry,
  );
  return { gh, calls, slept, lines };
}

test('a GET that gets 503 several times and then 200 inside the window returns the 200', async () => {
  const h = harness((n) => (n < 5 ? down() : json({ ok: 1 })));
  deepEqual(await h.gh.rest('GET', '/repos/o/r/issues'), {
    status: 200,
    data: { ok: 1 },
  });
  equal(h.calls.length, 5);
  deepEqual(h.slept, [3000, 6000, 12000, 24000]);
  equal(h.lines.length, 4);
  match(
    String(h.lines[0]),
    /GitHub GET \/repos\/o\/r\/issues returned 503; trying again in 3 s/,
  );
});

test('a GET that keeps answering 503 past the window throws run state with the original status and message', async () => {
  const h = harness(() => down());
  await rejects(h.gh.rest('GET', '/repos/o/r/issues'), (e: unknown) => {
    ok(e instanceof GitHubError);
    equal(e.status, 503);
    match(
      e.message,
      /^run state: GitHub GET \/repos\/o\/r\/issues returned 503: No server is currently available to service your request \(after \d+ tries over \d+ s\)/,
    );
    equal(/R\d+\.\d+/.test(e.message), false);
    equal(e.message.includes('tok-secret'), false);
    return true;
  });
  deepEqual(h.slept, [3000, 6000, 12000, 24000, 30000, 30000, 30000, 30000]);
  ok(h.slept.reduce((a, b) => a + b, 0) <= 180_000);
  equal(
    h.lines.some((l) => l.includes('tok-secret')),
    false,
  );
});

test('each page of list() gets its own window', async () => {
  let page1 = 0;
  let page2 = 0;
  const h = harness((_n, url) => {
    if (url.endsWith('page=1'))
      return ++page1 < 3
        ? down()
        : json(Array.from({ length: 100 }, (_, i) => i));
    return ++page2 < 3 ? down() : json([1]);
  });
  equal((await h.gh.list('/repos/o/r/issues')).length, 101);
  deepEqual(h.slept, [3000, 6000, 3000, 6000]);
});

test('writes that are not repeat-safe are sent once', async () => {
  for (const [method, p] of [
    ['POST', '/repos/o/r/actions/workflows/w.yml/dispatches'],
    ['POST', '/repos/o/r/git/refs'],
  ] as const) {
    const h = harness(() => down());
    await rejects(
      h.gh.rest(method, p, {}),
      (e: unknown) =>
        e instanceof GitHubError && e.message.startsWith('GitHub '),
    );
    equal(h.calls.length, 1);
  }
  const g = harness(() => down());
  await rejects(
    g.gh.graphql('{ viewer { login } }', {}),
    (e: unknown) => e instanceof GitHubError && e.status === 503,
  );
  equal(g.calls.length, 1);
});

test('an opted-in repeatable call and a git/trees POST get the window', async () => {
  const a = harness((n) => (n < 2 ? down() : json({})));
  await a.gh.rest('PUT', '/repos/o/r/thing', {}, [], { repeatable: true });
  equal(a.calls.length, 2);
  const b = harness((n) => (n < 2 ? down() : json({})));
  await b.gh.rest('POST', '/repos/o/r/git/trees', {});
  equal(b.calls.length, 2);
});

test('a 5xx listed in allow is returned, not retried', async () => {
  const h = harness(() => down());
  const r = await h.gh.rest('GET', '/repos/o/r/x', undefined, [503]);
  equal(r.status, 503);
  equal(h.calls.length, 1);
});

test('the no-response retry is still 3 tries, 3 s apart', async () => {
  const h = harness(() =>
    Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNRESET' },
    }),
  );
  await rejects(h.gh.rest('GET', '/repos/o/r/x'));
  equal(h.calls.length, 3);
  deepEqual(h.slept, [3000, 3000]);
});
