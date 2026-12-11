import { deepEqual, equal, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { childEnv, createExec, mustRun, resolveArgv } from '../../src/host/exec.ts';
import { createServices } from '../../src/host/services.ts';
import { cloudflareEnv } from '../../scenarios/management/setup.ts';

test('children get no E2E_* variable, no NIBFIN_GITHUB_TOKEN and no inherited GH_TOKEN; GH_TOKEN only when given', () => {
  const env = {
    PATH: '/bin',
    E2E_OWNER_TOKEN: 's',
    e2e_claude_token: 'c',
    E2E_APP_READ_TOKEN: 'ghs_app-read',
    GH_TOKEN: 'old',
    NIBFIN_GITHUB_TOKEN: 'owner',
    nibfin_github_token: 'o2',
  };
  deepEqual(childEnv(env), { PATH: '/bin', NIBFIN_PROFILE: 'e2e' });
  deepEqual(childEnv(env, 's'), { PATH: '/bin', NIBFIN_PROFILE: 'e2e', GH_TOKEN: 's' });
});

test("every child gets the test owner's profile, in place of an inherited one, and no command can be given another", () => {
  deepEqual(childEnv({ PATH: '/bin' }), { PATH: '/bin', NIBFIN_PROFILE: 'e2e' });
  deepEqual(childEnv({ PATH: '/bin', NIBFIN_PROFILE: 'mine', nibfin_profile: 'x' }), { PATH: '/bin', NIBFIN_PROFILE: 'e2e' });
  for (const name of ['NIBFIN_PROFILE', 'Nibfin_Profile'])
    throws(() => childEnv({}, undefined, { [name]: 'e2e' }), /cannot be set for a child/);
});

test('children inherit no Cloudflare credential and no owner token; one command gets what its own options name', () => {
  const env = {
    PATH: '/bin',
    CLOUDFLARE_API_TOKEN: 'relay-token',
    cloudflare_account_id: 'account',
    CLOUDFLARE_API_TOKEN_PEER: 'peer-token',
    E2E_CLOUDFLARE_API_TOKEN: 'owner-cloudflare',
    E2E_CLOUDFLARE_ACCOUNT_ID: 'owner-account',
    E2E_OWNER_TOKEN: 'owner-token',
  };
  deepEqual(childEnv(env), { PATH: '/bin', NIBFIN_PROFILE: 'e2e' });
  deepEqual(childEnv(env, 's', { CLOUDFLARE_API_TOKEN: 'given' }), { PATH: '/bin', CLOUDFLARE_API_TOKEN: 'given', NIBFIN_PROFILE: 'e2e', GH_TOKEN: 's' });
});

test("the test owner's Cloudflare variables are read only when asked for, and a missing one is named", () => {
  const old = { CLOUDFLARE_API_TOKEN: 'relay', CLOUDFLARE_ACCOUNT_ID: 'relay-account', CLOUDFLARE_API_TOKEN_PEER: 'peer' };
  const all = { ...old, E2E_CLOUDFLARE_API_TOKEN: 'owner', E2E_CLOUDFLARE_ACCOUNT_ID: 'account' };
  deepEqual(cloudflareEnv(all), { CLOUDFLARE_API_TOKEN: 'owner', CLOUDFLARE_ACCOUNT_ID: 'account' });
  const of = (env: Record<string, string>) => createServices('/tmp/none', () => {}, env);
  throws(() => cloudflareEnv(old), /^Error: missing environment variable E2E_CLOUDFLARE_API_TOKEN$/);
  throws(() => cloudflareEnv({ ...old, E2E_CLOUDFLARE_API_TOKEN: 'owner' }), /^Error: missing environment variable E2E_CLOUDFLARE_ACCOUNT_ID$/);
  throws(() => of({ E2E_SANDBOX_TOKEN: 'old' }).ownerToken(), /^Error: missing environment variable E2E_OWNER_TOKEN$/);
  equal(of({ E2E_OWNER_TOKEN: ' new\n', E2E_SANDBOX_TOKEN: 'old' }).ownerToken(), 'new');
});

test('the App read token is only an installation token; a missing one is named and another value is never shown', () => {
  const of = (env: Record<string, string>) => createServices('/tmp/none', () => {}, env);
  for (const token of ['ghs_abc123', 'ghs_12345_eyJhbGciOi.eyJpc3Mi.c2ln-_']) {
    const host = of({ E2E_APP_READ_TOKEN: ` ${token}\n` });
    equal(host.appReadToken(), token);
    equal(host.collaborator, undefined);
  }
  for (const env of [{}, { E2E_APP_READ_TOKEN: '  ' }] as Record<string, string>[])
    throws(() => of(env).appReadToken(), /^Error: missing environment variable E2E_APP_READ_TOKEN$/);
  for (const token of ['ghp_user', 'github_pat_user', 'gho_user', 'ghu_user'])
    throws(
      () => of({ E2E_APP_READ_TOKEN: token }).appReadToken(),
      (e: Error) => /^E2E_APP_READ_TOKEN must hold the run's own github\.token/.test(e.message) && !e.message.includes(token),
    );
});

test('npm runs through node on Windows and as is elsewhere', () => {
  deepEqual(resolveArgv(['npm', 'ci'], {}, 'linux'), ['npm', 'ci']);
  deepEqual(resolveArgv(['npm', 'ci'], { npm_execpath: 'C:\\npm\\npm-cli.js' }, 'win32', 'C:\\node\\node.exe'), [
    'C:\\node\\node.exe',
    'C:\\npm\\npm-cli.js',
    'ci',
  ]);
  deepEqual(resolveArgv(['git', 'status'], {}, 'win32'), ['git', 'status']);
});

test('the real exec passes stdin, never a shell, and filters the environment', async () => {
  const exec = createExec(
    { ...process.env, E2E_OWNER_TOKEN: 'secret-sandbox', E2E_CLAUDE_TOKEN: 'secret-claude' },
    () => {},
  );
  const script =
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({s,keys:Object.keys(process.env).filter(k=>/E2E_|GH_TOKEN/i.test(k)),gh:process.env.GH_TOKEN})))';
  const plain = await exec([process.execPath, '-e', script], { input: 'hello $HOME' });
  deepEqual(JSON.parse(plain.stdout), { s: 'hello $HOME', keys: [] });
  const gh = await exec([process.execPath, '-e', script], { ghToken: 'gh-token' });
  deepEqual(JSON.parse(gh.stdout), { s: '', keys: ['GH_TOKEN'], gh: 'gh-token' });
  await rejects(exec(['/nonexistent/binary']), /cannot run \/nonexistent\/binary/);
});

test('mustRun reports the exit code and output, or only stderr when stdout may hold a secret', async () => {
  const exec = createExec({ ...process.env }, () => {});
  await rejects(
    mustRun(exec, [process.execPath, '-e', 'console.log("out-"+"secret");process.exit(3)']),
    /exited 3: out-secret/,
  );
  const err = await mustRun(exec, [process.execPath, '-e', 'console.log("out-"+"secret");process.exit(3)'], {
    hideStdout: true,
  }).catch((e: Error) => e.message);
  equal(String(err).includes('out-secret'), false);
});

test('the stream delivers lines, filters the environment and stops on request', async () => {
  const { createStream } = await import('../../src/host/exec.ts');
  const stream = createStream({ ...process.env, E2E_OWNER_TOKEN: 'secret' }, () => {});
  const lines: string[] = [];
  const script =
    'console.log("a");console.log(Object.keys(process.env).filter(k=>/E2E_/.test(k)).length);setInterval(()=>{},1000)';
  const s = stream([process.execPath, '-e', script], (l) => {
    lines.push(l);
    if (lines.length === 2) s.stop();
  });
  await s.closed;
  deepEqual(lines, ['a', '0']);
  s.stop();
});

test('extra child variables are set after the filter, but never GH_TOKEN or E2E_*', async () => {
  deepEqual(childEnv({ PATH: '/bin', E2E_X: 's' }, undefined, { PATH: '/only', XDG_DATA_HOME: '/d' }), {
    PATH: '/only',
    XDG_DATA_HOME: '/d',
    NIBFIN_PROFILE: 'e2e',
  });
  deepEqual(childEnv({ Path: 'C:\\bin' }, undefined, { PATH: 'C:\\only' }, 'win32'), { Path: 'C:\\only', NIBFIN_PROFILE: 'e2e' });
  throws(() => childEnv({}, undefined, { GH_TOKEN: 'x' }), /GH_TOKEN cannot be set/);
  throws(() => childEnv({}, undefined, { e2e_sandbox_token: 'x' }), /e2e_sandbox_token cannot be set/);
  const exec = createExec({ ...process.env }, () => {});
  await rejects(exec([process.execPath, '-e', '0'], { env: { E2E_CLAUDE_TOKEN: 'x' } }), /cannot be set/);
  const r = await exec([process.execPath, '-e', 'console.log(process.env.NIBFIN_E2E_X)'], {
    env: { NIBFIN_E2E_X: 'y' },
  });
  equal(r.stdout.trim(), 'y');
});
