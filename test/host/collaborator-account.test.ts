// The collaborator's account of a manual run, read from the person's gh login.
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { readCollaboratorAccount } from '../../src/host/collaborator-account.ts';
import { childEnv } from '../../src/host/exec.ts';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import { secretValuesOf } from '../../src/host/secrets.ts';
import { fakeExec } from './fakes.ts';

const TOKEN = 'gho_collaborator-secret';

interface Options {
  gh?: Partial<ExecResult> | Error;
  user?: unknown;
  status?: number;
  /** The `X-OAuth-Scopes` header; null leaves it out. */
  scopes?: string | null;
  fetchError?: Error;
}

function world(options: Options = {}) {
  const envs: Env[] = [];
  const requests: { url: string; authorization: string | null }[] = [];
  const { exec, calls } = fakeExec(() => {
    if (options.gh instanceof Error) throw options.gh;
    return options.gh ?? { stdout: `${TOKEN}\n` };
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    if (options.fetchError) throw options.fetchError;
    const scopes = options.scopes === undefined ? 'gist, read:org, repo' : options.scopes;
    return Response.json(options.user ?? { login: 'dev-account', id: 7 }, {
      status: options.status ?? 200,
      headers: scopes === null ? {} : { 'X-OAuth-Scopes': scopes },
    });
  };
  const env = { PATH: '/bin', HOME: '/home/dev', GH_TOKEN: 'inherited', GITHUB_TOKEN: 'inherited', github_token: 'x' };
  const read = () =>
    readCollaboratorAccount({ env, fetch, log: () => {} }, (e) => {
      envs.push(e);
      return exec;
    });
  return { read, calls, envs, requests };
}

const failure = async (options: Options): Promise<string> => {
  let reason = '';
  await rejects(world(options).read(), (e: Error) => {
    reason = e.message;
    return true;
  });
  equal(reason.includes(TOKEN), false, reason);
  return reason;
};

test("the account is the person's gh login: read without an inherited token, then asked who it is", async () => {
  const w = world();
  const account = await w.read();
  deepEqual(w.calls.map((c) => c.argv), [['gh', 'auth', 'token', '--hostname', 'github.com']]);
  const child = childEnv(w.envs[0] ?? {});
  deepEqual(child, { PATH: '/bin', HOME: '/home/dev', NIBFIN_PROFILE: 'e2e' });
  deepEqual(w.requests, [{ url: 'https://api.github.com/user', authorization: `Bearer ${TOKEN}` }]);
  deepEqual([account.login, account.token], ['dev-account', TOKEN]);
  // Its client calls GitHub with that token, and the harness redacts it like its other secrets.
  await account.github.rest('GET', '/user');
  equal(w.requests[1]?.authorization, `Bearer ${TOKEN}`);
  deepEqual(secretValuesOf({ env: {}, collaborator: account }), [TOKEN]);
});

test('without a gh login the next step is gh auth login, and stdout is never quoted', async () => {
  const none = await failure({ gh: { code: 1, stdout: TOKEN, stderr: 'no oauth token found for github.com\n' } });
  match(none, /^no gh login on this machine: .*exited 1: no oauth token found for github\.com; next step: run `gh auth login`/);
  match(await failure({ gh: { stdout: '\n' } }), /^no gh login on this machine: .*next step: run `gh auth login`/);
  match(await failure({ gh: new Error('cannot run gh: spawn gh ENOENT') }), /cannot run gh: spawn gh ENOENT; next step: install gh/);
});

test('a token GitHub rejects or does not answer for names the status or cause and gh auth login', async () => {
  match(
    await failure({ status: 401, user: { message: 'Bad credentials' } }),
    /GET \/user with the gh login's token returned 401: Bad credentials; next step: run `gh auth login`/,
  );
  const cause = Object.assign(new Error(`bad header Bearer ${TOKEN}`), { code: 'ECONNRESET' });
  match(
    await failure({ fetchError: new TypeError('fetch failed', { cause }) }),
    /got no response: ECONNRESET bad header Bearer \[redacted\]; .*gh auth login/,
  );
});

test('a token without repo or gist, or without readable scopes, names what is missing and gh auth refresh', async () => {
  const refresh = /next step: run `gh auth refresh -h github\.com -s repo,gist`/;
  for (const [scopes, missing] of [
    ['repo, read:org', /lacks the scope gist;/],
    ['gist, public_repo', /lacks the scope repo;/],
    ['', /lacks the scope repo and gist;/],
    [null, /lacks the scope repo and gist \(GitHub reported no OAuth scopes for it\)/],
  ] as const) {
    const reason = await failure({ scopes });
    match(reason, missing);
    match(reason, refresh);
    match(reason, /gh auth login/);
  }
});

test('the test owner is never the collaborator, whatever the case of the login', async () => {
  for (const login of ['june-shoal', 'June-Shoal'])
    match(await failure({ user: { login, id: 1 } }), /is [Jj]une-[Ss]hoal, the test owner; next step: sign gh in as the development account/);
  match(await failure({ user: {} }), /returned no login/);
});
