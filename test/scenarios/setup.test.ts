import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import { createGitHub } from '../../src/host/github.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import type { GhNibfinOptions } from '../../src/types.ts';
import { hider, parseReadBack, setup, stateOf } from '../../scenarios/management/setup.ts';
import { context, routes } from './fake.ts';

const SECRET = 'gh-login-made-up-value';
const INSTALL = 'check or open installation of nibfin-staging on june';

/** `setup --yes` of an installed App, as gh-nibfin prints it. */
const output = (o: { repositories?: string; extra?: string[] } = {}) =>
  [
    'setup will:',
    '  [no change] install for account june (the current gh account): signed in',
    `  [no change] ${INSTALL} (read back through the Nibfin Worker): installed on all repositories`,
    'account: june (User)',
    'installation: 7, all repositories',
    `repositories: ${o.repositories ?? 'all'}`,
    'items:',
    '  [confirmed] install for account june: signed in',
    `  [confirmed] ${INSTALL}: installed on all repositories`,
    ...(o.extra ?? []),
    '',
  ].join('\n');

const status = (workers: object[]) =>
  JSON.stringify({ host: {}, nibfin: { path: 'worker', source: 'host', host: 'present', workers } });
const OWN = { url: STAGING_WORKER_URL, owner: 'june', repos: [] };

async function run(o: { setup?: Partial<ExecResult>; workers?: object[]; dir?: string | null } = {}) {
  const calls: { args: string[]; options?: GhNibfinOptions }[] = [];
  const out = await setup.run(
    context(createGitHub(() => 'tok', routes({}).fetchFn), {
      ownerLogin: async () => 'june',
      secretValues: () => [SECRET],
      sandbox: { execution: 'june/exec', peer: 'june/peer' },
      facts: () => ({ commands: [], hostBefore: { platform: 'linux' }, imageDigest: 'x', runnerCount: 2, ...(o.dir === null ? {} : { runnerAddDir: o.dir ?? '/home/e2e' }) }),
      ghNibfin: async (args, options) => {
        calls.push({ args, options });
        if (args[0] === 'status') return { code: 0, stdout: status(o.workers ?? [OWN]), stderr: '' };
        return { code: 0, stdout: output(), stderr: '', ...o.setup };
      },
    }),
  );
  return { out, calls };
}

test('setup runs once outside any Repository and passes on an installation of all repositories', async () => {
  const r = await run();
  equal(r.out.status, 'passed', r.out.reason);
  deepEqual(r.calls.map((c) => c.args), [['setup', '--yes'], ['status', '--json']]);
  deepEqual(r.calls[0]?.options, { cwd: '/home/e2e' });
  match(r.out.reason, /already installed on june.*created and deployed nothing/);
});

test('an installation on selected repositories must list both sandboxes', async () => {
  const both = await run({ setup: { stdout: output({ repositories: 'june/exec, june/peer, june/more' }) } });
  equal(both.out.status, 'passed', both.out.reason);
  const one = await run({ setup: { stdout: output({ repositories: 'june/exec, june/peer-two' }) } });
  equal(one.out.status, 'failed');
  match(one.out.reason, /^R5\.80: .*do not list june\/peer$/);
});

test('output that creates something, opens the install page or waits fails R5.80 with the line', async () => {
  const cases: [string, RegExp][] = [
    ['  [confirmed] check or deploy Nibfin Worker nibfin-1: No change needed', /creates or deploys something.*deploy Nibfin Worker/],
    ['  [confirmed] check or write Worker secrets: updated', /creates or deploys something/],
    ['Install the Nibfin App: choose june, choose the repositories, then Install', /opens the install page.*Install the Nibfin App/],
    ['waiting: check or open installation (waiting for you to install the App)', /waits for an install/],
    ['https://github.com/apps/nibfin-staging/installations/new', /installations\/new/],
  ];
  for (const [line, why] of cases) {
    const r = await run({ setup: { stdout: output({ extra: [line] }) } });
    equal(r.out.status, 'failed', line);
    match(r.out.reason, why);
  }
});

test('a Cloudflare line, a failed command and a missing installation item fail R5.80', async () => {
  const cloud = await run({ setup: { stderr: 'Sign in to Cloudflare with wrangler' } });
  match(cloud.out.reason, /^R5\.80: .*mentions Cloudflare, in the line "Sign in to Cloudflare with wrangler"/);
  const failed = await run({ setup: { code: 1, stdout: '', stderr: `nope ${SECRET}` } });
  match(failed.out.reason, /exited 1: nope \[secret value removed by nibfin-e2e\]/);
  match(failed.out.reason, /no item says that the App is installed on june/);
  const open = await run({ setup: { stdout: output({ extra: ['  [not confirmed] pull image x: absent (gone)'] }) } });
  match(open.out.reason, /the read-back has \[not confirmed\] pull image x/);
});

test('status without the owner installation on the staging Worker fails R5.80', async () => {
  const none = await run({ workers: [{ ...OWN, owner: 'other' }] });
  match(none.out.reason, /^R5\.80: .*lists no installation of june/);
  const elsewhere = await run({ workers: [{ ...OWN, url: 'https://nibfin-1.june.workers.dev' }] });
  match(elsewhere.out.reason, /lists the installation of june on https:\/\/nibfin-1\.june\.workers\.dev, expected it on/);
});

test('setup is not run without a recorded directory outside any Repository', async () => {
  const r = await run({ dir: null });
  match(r.out.reason, /^precondition not reached: /);
  deepEqual(r.calls, []);
});

test('the hider removes secret values, 32-hex ids and email addresses, and keeps image digests', () => {
  const digest = `ghcr.io/taco3064/nibfin@sha256:${'a'.repeat(64)}`;
  equal(
    hider([SECRET])(`${SECRET} ${'0123456789ABCDEF'.repeat(2)} Some.One+x@mail.example.com's Account ${digest}`),
    `[secret value removed by nibfin-e2e] <id> <email>'s Account ${digest}`,
  );
});

test('the read-back is parsed into one item per line', () => {
  const r = parseReadBack(output({ extra: ['  [not confirmed] pull image x: absent (timeout)'] }).replaceAll('\n', '\r\n'));
  equal(r.items.length, 3);
  deepEqual(stateOf(r.items, 'pull image x'), { confirmed: false, state: 'absent (timeout)' });
  deepEqual(stateOf(r.items, INSTALL), { confirmed: true, state: 'installed on all repositories' });
  match((stateOf(r.items, 'nothing') as { problem: string }).problem, /lists "nothing" not at all; lines read: \[confirmed\]/);
  deepEqual(parseReadBack('').items, []);
});
