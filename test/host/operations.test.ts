import { deepEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub } from '../../src/host/github.ts';
import type { Exec } from '../../src/host/exec.ts';
import { createHostOperations } from '../../src/host/operations.ts';
import type { HostServices } from '../../src/host/services.ts';
import { fakeExec, fakeRunning } from './fakes.ts';

function services(
  exec: Exec,
  env: Record<string, string | undefined> = { E2E_OWNER_TOKEN: 'sbx-token', E2E_CLAUDE_TOKEN: 'claude-token' },
  fetchFn?: typeof fetch,
): HostServices {
  return {
    env,
    exec,
    fetch: fetchFn ?? fetch,
    github: createGitHub(() => 'sbx-token', fetchFn),
    repoRoot: '/tmp/none',
    workDir: () => '/tmp/none',
    ownerToken: () => 'sbx-token',
    start: () => fakeRunning(),
    appReadToken: () => 'ghs_app-read',
    appGithub: createGitHub(() => 'ghs_app-read', fetchFn),
    cloudflareEnv: () => ({}),
    log: () => {},
  };
}

test('secretValues returns the set tokens; ownerLogin and ownerId read GET /user once', async () => {
  let calls = 0;
  const fetchFn: typeof fetch = async () => (
    calls++,
    new Response(JSON.stringify({ login: 'owner', id: 42 }), { status: 200 })
  );
  const env = {
    E2E_OWNER_TOKEN: 'a',
    E2E_CLAUDE_TOKEN: ' ',
    E2E_APP_READ_TOKEN: ' ghs_c ',
    E2E_CLOUDFLARE_API_TOKEN: 'cf',
    // None of these is read any more.
    E2E_SANDBOX_TOKEN: 'old-sandbox',
    E2E_COLLABORATOR_TOKEN: 'old',
    CLOUDFLARE_API_TOKEN: 'old-cloudflare',
    CLOUDFLARE_API_TOKEN_PEER: 'old-peer',
  };
  const host = services(fakeExec().exec, env, fetchFn);
  const ops = createHostOperations(host);
  deepEqual(ops.secretValues(), ['a', 'ghs_c', 'cf']);
  host.collaborator = { login: 'someone', token: ' handed-in ', github: host.github };
  deepEqual(ops.secretValues(), ['a', 'ghs_c', 'cf', 'handed-in']);
  deepEqual([await ops.ownerLogin(), await ops.ownerId(), calls], ['owner', 42, 1]);
});

test('listByLink follows Link next cursors on the API host only, and stops at the page limit', async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const pages: Record<string, { body: unknown[]; next?: string }> = {
    'https://api.github.com/repos/o/r/activity?time_period=day&per_page=100': {
      body: [{ id: 1 }],
      next: 'https://api.github.com/repos/o/r/activity?per_page=100&after=c1',
    },
    'https://api.github.com/repos/o/r/activity?per_page=100&after=c1': {
      body: [{ id: 2 }],
      next: 'https://evil.example/steal',
    },
  };
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const p = pages[url];
    if (!p) return new Response('[]', { status: 404 });
    return new Response(JSON.stringify(p.body), {
      status: 200,
      headers: p.next ? { link: `<${p.next}>; rel="next"` } : {},
    });
  };
  const gh = createGitHub(() => 'tok', fetchFn);
  deepEqual(await gh.listByLink('/repos/o/r/activity?time_period=day'), [{ id: 1 }, { id: 2 }]);
  equal(
    seen.some((s) => s.url.startsWith('https://evil.example')),
    false,
  );
  const loop: typeof fetch = async () =>
    new Response('[{"id":1}]', {
      status: 200,
      headers: { link: '<https://api.github.com/repos/o/r/activity?after=x>; rel="next"' },
    });
  await rejects(createGitHub(() => 'tok', loop).listByLink('/repos/o/r/activity', 3), /more than 3 pages/);
});
