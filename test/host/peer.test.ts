import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createExec, createStream } from '../../src/host/exec.ts';
import type { Exec, ExecResult } from '../../src/host/exec.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import { createGitHub } from '../../src/host/github.ts';
import { deviceFlowLines, freeRange, peerArgv, peerFiles, peerStream, preparePeer, teardownPeer } from '../../src/host/peer.ts';
import type { PeerFacts } from '../../src/host/peer.ts';
import type { CollaboratorAccount, HostServices } from '../../src/host/services.ts';
import { collaboratorStep } from '../../src/provisioning.ts';
import type { Kit } from '../../scenarios/lib/kit.ts';
import { context } from '../scenarios/fake.ts';
import { FakeNibfinHost } from '../scenarios/nibfin-host.ts';
import { setup, testDataHome } from '../scenarios/kit.ts';
import { cleanRepo, fakeExec, fakeRunning } from './fakes.ts';

const INNER = 10;
const inner = (argv: string[]) =>
  argv[0] === 'sudo' && argv[1] === '-u' && argv[5] === '/bin/sh' ? argv.slice(INNER) : undefined;

test('peerArgv runs as e2epeer through sudo and passes the token only as the first stdin line', () => {
  const p = peerArgv(['gh', 'nibfin', 'status'], { cwd: '/home/e2epeer/sandbox', token: 'peer-secret', input: 'rest' });
  deepEqual(p.argv.slice(0, 7), ['sudo', '-u', 'e2epeer', '-H', '--', '/bin/sh', '-c']);
  deepEqual(p.argv.slice(8), ['sh', '/home/e2epeer/sandbox', 'gh', 'nibfin', 'status']);
  equal(
    p.argv.some((a) => a.includes('peer-secret')),
    false,
  );
  equal(p.input, 'peer-secret\nrest');
  equal(peerArgv(['id']).input, '');
  equal(peerArgv(['id']).argv[2], 'e2epeer');
});

test('the peer prelude exports GH_TOKEN from stdin, keeps the rest of stdin, and the child gets no E2E_* variable', async () => {
  const exec = createExec({ ...process.env, E2E_COLLABORATOR_TOKEN: 'peer-secret', E2E_OWNER_TOKEN: 'sbx' }, () => {});
  const script =
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({s,cwd:process.cwd(),gh:process.env.GH_TOKEN,e2e:Object.keys(process.env).filter(k=>/^E2E_/i.test(k)),rt:process.env.XDG_RUNTIME_DIR})))';
  const p = peerArgv([process.execPath, '-e', script], { cwd: '/tmp', token: 'peer-secret', input: 'more input' });
  // Without sudo: the same /bin/sh script and positional arguments.
  const r = await exec(p.argv.slice(5), { input: p.input });
  const out = JSON.parse(r.stdout);
  equal(out.s, 'more input');
  equal(out.gh, 'peer-secret');
  equal(out.cwd, '/tmp');
  deepEqual(out.e2e, []);
  match(out.rt, /^\/run\/user\/\d+$/);
  const none = peerArgv([process.execPath, '-e', script], { cwd: '/tmp' });
  equal(JSON.parse((await exec(none.argv.slice(5), { input: none.input })).stdout).gh, undefined);
});

test('the peer prelude points the XDG folders at the peer home and unsets GH_CONFIG_DIR, whatever reached it', async () => {
  // HOME comes from the passwd entry of the user the session runs as, not from the
  // runner-like HOME passed in.
  const home = userInfo().homedir;
  const exec = createExec(
    {
      ...process.env,
      HOME: '/tmp/nibfin-runner-home',
      E2E_COLLABORATOR_TOKEN: 'peer-secret',
      XDG_CONFIG_HOME: '/home/runner/.config',
      XDG_DATA_HOME: '/home/runner/.local/share',
      XDG_CACHE_HOME: '/home/runner/.cache',
      XDG_STATE_HOME: '/home/runner/.local/state',
      GH_CONFIG_DIR: '/home/runner/.config/gh',
    },
    () => {},
  );
  const script =
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=process.env;console.log(JSON.stringify({s,cwd:process.cwd(),gh:e.GH_TOKEN,e2e:Object.keys(e).filter(k=>/^E2E_/i.test(k)),rt:e.XDG_RUNTIME_DIR,home:e.HOME,config:e.XDG_CONFIG_HOME,data:e.XDG_DATA_HOME,cache:e.XDG_CACHE_HOME,state:e.XDG_STATE_HOME,ghConfig:e.GH_CONFIG_DIR}))})';
  for (const token of ['peer-secret', undefined]) {
    const p = peerArgv([process.execPath, '-e', script], { cwd: '/tmp', token, input: 'more input' });
    // Without sudo: the same /bin/sh script and positional arguments.
    const out = JSON.parse((await exec(p.argv.slice(5), { input: p.input })).stdout);
    equal(out.home, home);
    equal(out.config, join(home, '.config'));
    equal(out.data, join(home, '.local', 'share'));
    equal(out.cache, join(home, '.cache'));
    equal(out.state, join(home, '.local', 'state'));
    equal(out.ghConfig, undefined);
    equal(out.s, 'more input');
    equal(out.gh, token);
    equal(out.cwd, '/tmp');
    deepEqual(out.e2e, []);
    match(out.rt, /^\/run\/user\/\d+$/);
    // Without a cwd the session starts in the passwd home, with the same folders.
    const q = peerArgv([process.execPath, '-e', script], { token, input: 'more input' });
    const atHome = JSON.parse((await exec(q.argv.slice(5), { input: q.input })).stdout);
    equal(atHome.cwd, home);
    equal(atHome.home, home);
    equal(atHome.config, join(home, '.config'));
    equal(atHome.data, join(home, '.local', 'share'));
    equal(atHome.cache, join(home, '.cache'));
    equal(atHome.state, join(home, '.local', 'state'));
    equal(atHome.ghConfig, undefined);
    equal(atHome.gh, token);
  }
});

test('the peer prelude selects the profile e2e for every session, before the command, and the token stays on stdin', async () => {
  const exec = createExec({ ...process.env, NIBFIN_PROFILE: 'mine' }, () => {});
  const script = 'console.log(process.env.NIBFIN_PROFILE)';
  for (const token of ['peer-secret', undefined]) {
    const p = peerArgv([process.execPath, '-e', script], { cwd: '/tmp', token });
    const prelude = p.argv[7] ?? '';
    const lines = prelude.split('\n');
    equal(lines.indexOf('export NIBFIN_PROFILE=e2e') >= 0, true, prelude);
    equal(lines.indexOf('export NIBFIN_PROFILE=e2e') < lines.indexOf('exec "$@"'), true, prelude);
    equal(p.argv.some((a) => a.includes('peer-secret')), false);
    equal(p.input, token === undefined ? '' : `${token}\n`);
    // Without sudo: the same /bin/sh script and positional arguments.
    equal((await exec(p.argv.slice(5), { input: p.input })).stdout, 'e2e\n');
  }
});

test('freeRange starts after every used range and at least at 100000', () => {
  deepEqual(freeRange(''), { start: 100000, end: 165535 });
  deepEqual(freeRange('runner:100000:65536\nother:231072:65536\n'), { start: 296608, end: 362143 });
});

const EXEC = 'june-shoal/nibfin-e2e-sandbox';
const PRIVATE = 'june-shoal/nibfin-e2e-sandbox-peer';
const ID = 333159609;
const PEER_WORKER = STAGING_WORKER_URL;
const TOKEN = 'collaborator-secret';
const CLAUDE = 'claude-secret';
/** The clone of the private sandbox as the peer user: git asks only gh for the credential. */
const CLONE = (home: string) =>
  `peer: git -c credential.helper= -c credential.helper=!gh auth git-credential clone --quiet https://github.com/${PRIVATE}.git ${home}/sandbox`;

/** Runs a peer command's own script for real, as the test's user instead of e2epeer. */
const realExec = createExec({ ...process.env }, () => {});
const withoutSudo: Exec = (argv, options) => realExec(argv.slice(5), options);

interface Options {
  me?: { login: string; id: number };
  /** peer-dev's permission by sandbox, `write` where not given; `missing` answers 404. */
  permission?: Record<string, string>;
  env?: Record<string, string>;
  /** What the starter gives of the collaborator's account; `null` gives none. */
  collaborator?: Partial<CollaboratorAccount> | null;
  /** Answers a peer command first; undefined falls through to the default answers. */
  peerAnswer?: (cmd: string[]) => Partial<ExecResult> | undefined;
}

/**
 * The shared machine: the Owner's nibfin-host and the collaborator's, each answering only its own
 * user's commands, and both sandboxes on GitHub. The collaborator's home is a real directory, so the
 * scripts that read and replace its settings file run for real.
 */
function world(options: Options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'e2epeer-'));
  const me = options.me ?? { login: 'peer-dev', id: ID };
  const s = setup({ runners: 4 });
  const mine = new FakeNibfinHost({ dataHome: join(home, '.local', 'share'), userId: ID, profile: 'e2e', owner: 'peer-dev', worker: PEER_WORKER });
  mine.name = 'desk-peer';
  s.fake.repos.set(EXEC, cleanRepo('public', 'base-tree'));
  s.fake.repos.set(PRIVATE, cleanRepo('private', 'base-tree'));
  const env = options.env ?? { E2E_OWNER_TOKEN: 'sandbox-secret', E2E_CLAUDE_TOKEN: CLAUDE };
  const requests: { as: string; method: string; path: string }[] = [];
  const fetchAs =
    (as: string): typeof fetch =>
      async (input, init) => {
        const path = new URL(String(input)).pathname;
        requests.push({ as, method: init?.method ?? 'GET', path });
        if (as === 'peer') return path === '/user' ? Response.json(me) : new Response('{}', { status: 404 });
        const repo = /^\/repos\/(.+)\/collaborators\/peer-dev\/permission$/.exec(path)?.[1];
        if (repo === undefined) return s.fake.fetch(input, init);
        const permission = options.permission?.[repo] ?? 'write';
        return permission === 'missing' ? new Response('{}', { status: 404 }) : Response.json({ permission });
      };
  let userExists = false;
  let written = false;
  const { exec: recorded, calls } = fakeExec((argv) => {
    const cmd = inner(argv);
    if (cmd) {
      const answer = options.peerAnswer?.(cmd);
      if (answer) return answer;
      const line = cmd.join(' ');
      if (line === 'printenv HOME XDG_CONFIG_HOME') return { stdout: `${home}\n${home}/.config\n` };
      if (line === 'gh api user') return { stdout: JSON.stringify(me) };
      if (line === 'gh extension remove nibfin') return { code: 1 };
      if (line.endsWith('git rev-parse --git-dir')) return { code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' };
      if (cmd[0] === 'podman' && cmd.includes('-i')) {
        written = true;
        return {};
      }
      if (cmd[0] === 'podman' && cmd[1] === 'run')
        return {
          stdout: written ? `0 700\n0 600\n${JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE } })}\n` : '0 700\n-\n',
        };
      return mine.respond(cmd) ?? {};
    }
    const line = argv.join(' ');
    if (line === 'id -u e2epeer') return userExists ? { stdout: '1001\n' } : { code: 1 };
    if (line.startsWith('sudo useradd')) userExists = true;
    if (line === 'cat /etc/subuid') return { stdout: 'runner:100000:65536\n' };
    if (line === 'cat /etc/subgid') return { stdout: 'runner:100000:65536\ne2epeer:165536:65536\n' };
    if (line === 'getent passwd e2epeer') return { stdout: `e2epeer:x:1001:1001::${home}:/bin/bash\n` };
    return {};
  });
  const exec: Exec = async (argv, o) => {
    const r = await recorded(argv, o);
    const cmd = inner(argv);
    return cmd?.[0] === '/bin/sh' && !options.peerAnswer?.(cmd) ? withoutSudo(argv, o) : r;
  };
  const collaborator: CollaboratorAccount | undefined =
    options.collaborator === null
      ? undefined
      : { login: 'peer-dev', token: TOKEN, github: createGitHub(() => TOKEN, fetchAs('peer')), ...options.collaborator };
  const github = createGitHub(() => 'sandbox-secret', fetchAs('owner'));
  const host: HostServices = {
    env,
    exec,
    fetch,
    github,
    repoRoot: '/tmp/none',
    workDir: () => '/tmp/none/.e2e-work',
    ownerToken: () => 'sandbox-secret',
    appReadToken: () => 'ghs_app-read',
    appGithub: github,
    collaborator,
    start: () => fakeRunning(),
    log: () => {},
  };
  const kit: Kit = { ...s.kit, github, sandbox: { execution: EXEC, peer: PRIVATE } };
  const lines = (from = 0) =>
    calls.slice(from).map((c) => {
      const cmd = inner(c.argv);
      if (!cmd) return c.argv.join(' ');
      return `peer: ${cmd[0] === '/bin/sh' ? `sh ${cmd.slice(4).join(' ')}` : cmd.join(' ')}`;
    });
  const facts: PeerFacts = {};
  return {
    home,
    host,
    kit,
    facts,
    mine,
    owner: s.nibfin,
    ownerCalls: s.calls,
    calls,
    requests,
    lines,
    repo: (name: string) => s.fake.repos.get(name) as ReturnType<typeof cleanRepo>,
    prepare: () => preparePeer(host, kit, facts),
    teardown: () => teardownPeer(host, kit, facts),
  };
}

const failure = async (p: Promise<unknown>): Promise<string> => {
  let reason = '';
  await rejects(p, (e: Error) => {
    reason = e.message;
    return true;
  });
  return reason;
};

test('preparePeer: the collaborator signs in, adds its own nibfin-host on scripted and registers the private sandbox with the staging Worker', async () => {
  const w = world();
  match(await w.prepare(), /is signed in as peer-dev \(write\); its nibfin-host desk-peer has 1 Runner on scripted; /);
  const lines = w.lines();
  let at = -1;
  for (const o of [
    'sudo useradd -m -s /bin/bash e2epeer',
    'sudo usermod --add-subuids 165536-231071 e2epeer',
    'sudo loginctl enable-linger e2epeer',
    'sudo systemctl start user@1001.service',
    `sudo install -o e2epeer -g e2epeer -m 0755 /tmp/none/.e2e-work/gh-nibfin/gh-nibfin ${w.home}/gh-nibfin/gh-nibfin`,
    'peer: gh extension install .',
    'peer: gh nibfin --help',
    CLONE(w.home),
    'peer: podman volume create --ignore nibfin-home-claude',
    'peer: gh api user',
    'peer: gh nibfin station add claude --jobs 1 --yes',
    `peer: systemctl --user restart nibfin-host-${ID}-e2e.service`,
    `peer: gh nibfin init -R ${PRIVATE} --yes`,
  ]) {
    const i = lines.indexOf(o);
    equal(i > at, true, `${o} after the previous step (got ${i}): ${lines.join('\n')}`);
    at = i;
  }
  equal(lines.some((l) => l.includes('--add-subgids')), false, 'an existing subgid range is kept');
  deepEqual(w.mine.slots(), { scripted: 1 });
  deepEqual(w.mine.loaded, { scripted: 1 });

  const { commands, providerRestart, nibfinHost, ...facts } = w.facts;
  deepEqual(facts, {
    login: 'peer-dev',
    id: ID,
    home: w.home,
    userReady: true,
    installed: true,
    cloned: true,
    runnerCount: 1,
    stationAdd: true,
    provider: 'scripted',
    registered: [PRIVATE],
  });
  deepEqual(commands, [
    { args: ['station', 'add', 'claude', '--jobs', '1', '--yes'], code: 0, stdout: `jobs: 1\njobsAuto: false\nworker: ${PEER_WORKER}\nname: desk-peer\n`, stderr: '' },
    { args: ['init', '-R', PRIVATE, '--yes'], code: 0, stdout: 'registered', stderr: '' },
  ]);
  equal(providerRestart?.provider, 'scripted');
  deepEqual([nibfinHost?.name, nibfinHost?.worker, nibfinHost?.service], ['desk-peer', PEER_WORKER, 'active']);

  // Credentials stay on stdin, and each account's commands use only its own.
  for (const c of w.calls) equal(/secret/.test(c.argv.join(' ')), false, `secret in argv: ${c.argv.join(' ')}`);
  for (const c of w.calls) {
    // gh and the clone of the private sandbox get the token, and no other command.
    const withToken = ['gh', 'git'].includes(inner(c.argv)?.[0] ?? '');
    equal(c.options.input?.startsWith(`${TOKEN}\n`) ?? false, withToken, c.argv.join(' '));
    equal(c.options.input?.includes('sandbox-secret') ?? false, false);
  }
  deepEqual(lines.filter((l) => /^peer: (git|gh nibfin init)/.test(l)), [CLONE(w.home), `peer: gh nibfin init -R ${PRIVATE} --yes`]);
  // Access is checked on the private sandbox only.
  deepEqual(w.requests.filter((r) => r.path.endsWith('/permission')).map((r) => r.path), [`/repos/${PRIVATE}/collaborators/peer-dev/permission`]);
  deepEqual(w.mine.repos, [PRIVATE]);
  // No SSH key: the collaborator's account is only read, and nothing generates a key.
  deepEqual([...new Set(w.requests.filter((r) => r.as === 'peer').map((r) => `${r.method} ${r.path}`))], ['GET /user']);
  equal(lines.some((l) => /ssh/.test(l)), false);
  // The Owner's nibfin-host is only read.
  deepEqual([...new Set(w.ownerCalls.map((c) => c.argv.join(' ')))], ['gh nibfin status --json']);

  const peer = w.host.peer;
  deepEqual([peer?.login, peer?.id, peer?.dir], ['peer-dev', ID, join(w.home, 'sandbox')]);
  const runnerHost = peer?.runnerHost(w.kit);
  equal((await runnerHost?.ghNibfin(['status', '--json']))?.stdout.includes('desk-peer'), true);
  equal(runnerHost?.facts('nibfin'), undefined, "the Owner's Runner count is never taken for the collaborator");
});

test('preparePeer: a missing variable or account, another account, wrong access and another platform fail before any command or write', async () => {
  // A token the environment still holds under the old name is not taken for the collaborator's.
  const env = { E2E_CLAUDE_TOKEN: CLAUDE, E2E_COLLABORATOR_TOKEN: 'old-secret' };
  const cases: [Options, RegExp][] = [
    [{ env, collaborator: null }, /^the collaborator's account is missing; next step: whoever starts the collaborator scenarios must give the collaborator's account: /],
    [{ collaborator: { token: '  ' } }, /^the collaborator's token is blank; next step: whoever starts the collaborator scenarios must give /],
    [{ env: { ...env, E2E_CLAUDE_TOKEN: '' } }, /^missing environment variable E2E_CLAUDE_TOKEN$/],
    [{ me: { login: 'taco3064', id: 1 } }, /^the collaborator's token belongs to taco3064, expected peer-dev; next step: give a token of peer-dev$/],
    [{ collaborator: { login: 'someone-else' } }, /^the collaborator's token belongs to peer-dev, expected someone-else; /],
    [{ me: { login: 'peer-dev', id: -1 } }, /is not a positive integer/],
    [{ permission: { [PRIVATE]: 'admin' } }, new RegExp(`^peer-dev is admin on ${PRIVATE}, .*next step: change its role to Write`)],
    [{ permission: { [PRIVATE]: 'read' } }, new RegExp(`^peer-dev has read permission on ${PRIVATE}, expected write; next step: invite it`)],
    [{ permission: { [PRIVATE]: 'missing' } }, new RegExp(`^peer-dev has none permission on ${PRIVATE}, expected write`)],
  ];
  for (const [options, why] of cases) {
    const w = world(options);
    match(await failure(w.prepare()), why);
    deepEqual([w.calls, w.ownerCalls, w.requests.filter((r) => r.method !== 'GET')], [[], [], []]);
    deepEqual(w.facts, {});
  }
  const w = world();
  match(await failure(preparePeer(w.host, { ...w.kit, platform: 'windows' }, {})), /collaborator scenarios are Linux-only/);
  deepEqual([w.calls, w.requests], [[], []]);
});

test('preparePeer: access to the public execution sandbox is not needed, and a Worker that still lists it is no error', async () => {
  for (const permission of ['admin', 'missing']) {
    const w = world({ permission: { [EXEC]: permission } });
    w.mine.repos = [EXEC];
    await w.prepare();
    deepEqual(w.facts.registered, [PRIVATE]);
  }
});

test('the clone asks only gh for the credential, which answers from GH_TOKEN, and keeps neither in the clone', async () => {
  const w = world();
  await w.prepare();
  const clone = w.calls.map((c) => inner(c.argv)).find((c) => c?.[0] === 'git') ?? [];
  const options = clone.slice(1, clone.indexOf('clone'));
  // A stand-in gh and a helper from the user's configuration, in a folder of this test.
  const dir = testDataHome();
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\n[ "$*" = "auth git-credential get" ] && printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"\n', { mode: 0o755 });
  writeFileSync(join(dir, 'gitconfig'), '[credential]\n\thelper = "!echo password=other; echo username=other; :"\n');
  const exec = createExec(
    { PATH: `${dir}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    () => {},
  );
  // The token arrives as in the clone itself, on stdin through the peer prelude, here without sudo.
  const p = peerArgv(['git', ...options, 'credential', 'fill'], { cwd: dir, token: TOKEN, input: 'protocol=https\nhost=github.com\n\n' });
  const filled = await exec(p.argv.slice(5), { input: p.input });
  match(filled.stdout, new RegExp(`^username=x-access-token\\npassword=${TOKEN}$`, 'm'));
  // The options of a clone are for that command only: a real clone keeps none of them.
  const source = join(dir, 'source');
  equal((await exec(['git', 'init', '--quiet', source])).code, 0);
  equal((await exec(['git', ...options, 'clone', '--quiet', source, join(dir, 'clone')])).code, 0);
  equal(/credential|secret/.test(readFileSync(join(dir, 'clone', '.git', 'config'), 'utf8')), false);
});

test('teardownPeer: without the account nothing runs, and the problem says what to give', async () => {
  const w = world();
  await w.prepare();
  const from = w.calls.length;
  delete w.host.collaborator;
  const problems = await w.teardown();
  equal(problems.length, 1);
  match(problems[0] ?? '', /^the collaborator's account is missing; next step: whoever starts/);
  equal(w.calls.length, from);
});

test('collaboratorStep: a handed-in token the product prints reaches no reason and no fact', async () => {
  const w = world({
    peerAnswer: (cmd) => (cmd.includes('add') && cmd.includes('--jobs') ? { code: 1, stdout: `token ${TOKEN}`, stderr: `bad ${TOKEN}` } : undefined),
  });
  const ctx = context(w.kit.github, { ghNibfin: w.kit.ghNibfin });
  const out = await collaboratorStep(w.host).run(ctx);
  equal(out.status, 'failed');
  match(out.reason, /station add claude --jobs 1 --yes exited 1: .*\[secret value removed by nibfin-e2e\]/s);
  match(JSON.stringify(out.facts?.commands), /bad \[secret value removed by nibfin-e2e\]/);
  equal(JSON.stringify(out).includes(TOKEN), false);
});

test('preparePeer: a failed command names the user, its HOME, the whole command and both streams, and no token', async () => {
  const fails = (line: string) => (cmd: string[]) =>
    cmd.join(' ') === line ? { code: 1, stdout: 'progress', stderr: 'scope_missing: the token has no gist scope' } : undefined;
  for (const line of [
    'gh extension install .',
    'gh api user',
    'gh nibfin station add claude --jobs 1 --yes',
    `systemctl --user restart nibfin-host-${ID}-e2e.service`,
    `gh nibfin init -R ${PRIVATE} --yes`,
  ]) {
    const w = world({ peerAnswer: fails(line) });
    const reason = await failure(w.prepare());
    equal(reason.startsWith('as e2epeer: '), true, reason);
    equal(reason.includes(`${line} exited 1: `), true, reason);
    match(reason, /scope_missing: the token has no gist scope/);
    if (line.startsWith('gh')) match(reason, /stdout: progress/);
    equal(reason.endsWith(`; peer session HOME=${w.home}, XDG_CONFIG_HOME=${w.home}/.config`), true, reason);
    equal(reason.split('peer session HOME').length, 2, 'the session is named once');
    equal(/secret/.test(reason), false, reason);
    equal(w.host.peer, undefined);
    if (line.includes('station add')) deepEqual([w.facts.stationAdd, w.facts.commands?.map((c) => c.code)], [true, [1]]);
  }
  // Podman's stdout can hold the Claude login, so only its stderr is shown.
  const w = world({ peerAnswer: (cmd) => (cmd[0] === 'podman' ? { code: 125, stdout: CLAUDE, stderr: 'no storage' } : undefined) });
  const reason = await failure(w.prepare());
  match(reason, /^as e2epeer: podman volume create --ignore nibfin-home-claude exited 125: stderr: no storage; /);
  equal(reason.includes(CLAUDE), false);
  const unread = world({
    peerAnswer: (cmd) => (cmd[0] === 'printenv' || cmd[0] === 'git' ? { code: 125, stderr: 'cannot read the passwd entry of e2epeer' } : undefined),
  });
  match(await failure(unread.prepare()), /HOME could not be read: printenv exited 125: stderr: cannot read the passwd entry of e2epeer/);
});

test('preparePeer: the read-back names another login, a wrong Worker, a sandbox not listed and a changed Owner host', async () => {
  const login = world({ peerAnswer: (cmd) => (cmd.join(' ') === 'gh api user' ? { stdout: '{"login":"taco3064","id":1}' } : undefined) });
  match(await failure(login.prepare()), /^as e2epeer: checking the GitHub login: gh api user is taco3064 \(id 1\), expected peer-dev \(id 333159609\); peer session HOME=/);
  equal(login.facts.stationAdd, undefined);

  const wrong = world();
  wrong.mine.worker = 'https://nibfin-1.test.workers.dev';
  match(await failure(wrong.prepare()), /registered with the Worker https:\/\/nibfin-1\.test\.workers\.dev, expected the staging Worker https:/);

  const unlisted = world({ peerAnswer: (cmd) => (cmd.includes('-R') ? { stdout: 'ok' } : undefined) });
  unlisted.mine.repos = [EXEC];
  match(await failure(unlisted.prepare()), /sandbox-peer not registered with https:\/\/nibfin-worker-staging\.june-shoal\.workers\.dev after init; it lists june-shoal\/nibfin-e2e-sandbox; /);
  equal(unlisted.facts.registered, undefined);

  const taken = world({
    peerAnswer: (cmd) => {
      if (cmd.includes('-R')) taken.owner.install({ scripted: 3 });
      return undefined;
    },
  });
  match(await failure(taken.prepare()), /^the Owner's nibfin-host changed during the collaborator's preparation, .*R5\.75\): slots was scripted 4 and is scripted 3; last read: /);
  equal(taken.host.peer, undefined);

  // The Owner's jobs come and go by themselves.
  const busy = world({
    peerAnswer: (cmd) => {
      if (cmd.includes('-R')) busy.owner.busy = { scripted: 1 };
      return undefined;
    },
  });
  await busy.prepare();
});

test("peerFiles: the collaborator's settings are read and replaced whole; absent, unreadable and unwritable files are told apart", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-files-'));
  const file = join(dir, "it's $(here)", 'settings.json');
  const files = peerFiles(withoutSudo);
  equal(await files.read(file), undefined);
  await rejects(files.replace(file, 'x'), /sh -c .* exited 1: stderr: .*(No such file|cannot create|nonexistent)/i);
  mkdirSync(join(file, '..'));
  // A leftover of an interrupted write must not lend the new file its mode.
  writeFileSync(`${file}.e2e`, 'half', { mode: 0o644 });
  const text = '{"name":"桌機"}\n';
  await files.replace(file, text);
  equal(await files.read(file), text);
  equal(statSync(file).mode & 0o777, 0o600);
  deepEqual(readdirSync(join(file, '..')), ['settings.json']);

  // A text cut off on its way leaves the old file.
  const cut = peerFiles((argv, o) => withoutSudo(argv, { ...o, input: o?.input?.slice(0, 4) }));
  await rejects(cut.replace(file, '{"name":"other"}'), /the text arrived incomplete/);
  equal(readFileSync(file, 'utf8'), text);
  deepEqual(readdirSync(join(file, '..')), ['settings.json']);

  // Something is there but cannot be read: never taken for absent.
  rmSync(file);
  symlinkSync(join(dir, 'gone'), file);
  await rejects(files.read(file), /exited 1: stderr: /);
  rmSync(file);
  mkdirSync(file);
  await rejects(files.read(file), /exited 1: stderr: .*directory/i);
  const refused = peerFiles(async () => ({ code: 1, stdout: 'part of a file', stderr: 'Permission denied' }));
  await rejects(refused.read(file), (e: Error) => /Permission denied/.test(e.message) && !e.message.includes('part of a file'));
});

test('preparePeer: the provider switch keeps the other settings; a failed write names the file', async () => {
  const w = world({
    peerAnswer: (cmd) => {
      if (cmd.join(' ') === 'gh nibfin station add claude --jobs 1 --yes') w.mine.install({ claude: 1 }, { limits: { enabled: false } });
      return cmd.includes('add') ? { stdout: 'added' } : undefined;
    },
  });
  await w.prepare();
  deepEqual(w.mine.settings().limits, { enabled: false });

  const full = world({ peerAnswer: (cmd) => (cmd[0] === '/bin/sh' && cmd.length === 6 ? { code: 1, stderr: 'No space left on device' } : undefined) });
  const reason = await failure(full.prepare());
  match(reason, /^as e2epeer: putting the Runner slots on scripted: .*settings\.json cannot be written: .*No space left on device/);
  deepEqual(full.mine.slots(), { claude: 1 });
});

test('peerStream: the lines of the command arrive without the process id, and stop ends the process as the peer user', { timeout: 20_000 }, async () => {
  const killed: string[][] = [];
  const exec: Exec = (argv, o) => {
    killed.push(inner(argv) ?? []);
    return withoutSudo(argv, o);
  };
  const real = createStream({ ...process.env }, () => {});
  const stream = peerStream(exec, (argv, onLine) => real(argv.slice(5), onLine), () => {});
  let first = () => {};
  const seen: string[] = [];
  const arrived = new Promise<void>((r) => (first = r));
  const child = stream(['/bin/sh', '-c', 'echo 42; exec sleep 60'], (line) => {
    seen.push(line);
    first();
  });
  await arrived;
  child.stop();
  child.stop();
  await child.closed;
  deepEqual(seen, ['42'], 'only the first number is the process id');
  equal(killed.length, 1);
  match(killed[0]?.join(' ') ?? '', /^\/bin\/sh -c kill "\$1" sh [0-9]+$/);

  // Stopped before the id arrived: it ends as soon as it does.
  const early = stream(['sleep', '60'], () => {});
  early.stop();
  await early.closed;
  equal(killed.length, 2);
});

test("teardownPeer: the slots go back to claude without a restart, the work is ended, and the collaborator's own removal ends its host", async () => {
  const w = world();
  await w.prepare();
  w.repo(EXEC).issues.push({ number: 4, node_id: 'I4', state: 'open' });
  w.repo(PRIVATE).issues.push({ number: 5, node_id: 'I5', state: 'open' });
  const from = w.calls.length;
  deepEqual(await w.teardown(), []);
  deepEqual([w.repo(EXEC).issues[0]?.state, w.repo(PRIVATE).issues[0]?.state], ['open', 'closed']);
  const lines = w.lines(from);
  equal(lines.every((l) => l.startsWith('peer: ')), true, lines.join('\n'));
  equal(lines.some((l) => l.includes('restart')), false);
  deepEqual(
    lines.filter((l) => /podman ps|station remove|status/.test(l)).map((l) => l.split(' ').slice(1, 4).join(' ')),
    ['podman ps --quiet', 'gh nibfin station', 'gh nibfin status'],
  );
  deepEqual(w.mine.loadedAtRemove, [{ scripted: 1 }], 'no job could run on Claude before the removal');
  deepEqual([w.mine.slots(), w.mine.service], [{}, 'inactive']);
  deepEqual(w.mine.repos, [PRIVATE], 'the registration stays with the Worker');
  deepEqual([w.owner.slots(), w.owner.service], [{ scripted: 4 }, 'active']);
  equal(w.requests.some((r) => r.as === 'peer' && r.method !== 'GET'), false);

  // A repeat finds no slot (no_stations), and the Owner's slots may already be gone.
  w.owner.install({ claude: 0, scripted: 0 });
  deepEqual(await w.teardown(), []);
});

test('teardownPeer: a step that stopped part way is undone as far as it came', async () => {
  const before = world({ peerAnswer: (cmd) => (cmd[0] === 'git' ? { code: 1 } : undefined) });
  await failure(before.prepare());
  const from = before.calls.length;
  deepEqual(await before.teardown(), []);
  equal(before.calls.length, from, 'runner add did not run, so there is nothing to remove');
  deepEqual(await teardownPeer(before.host, before.kit, undefined), []);

  const add = world({ peerAnswer: (cmd) => (cmd.includes('add') ? { code: 1, stderr: 'scope_missing' } : undefined) });
  await failure(add.prepare());
  deepEqual(await add.teardown(), []);
  equal(existsSync(add.mine.file), false);

  const init = world({ peerAnswer: (cmd) => (cmd.includes('init') ? { code: 1 } : undefined) });
  await failure(init.prepare());
  deepEqual(await init.teardown(), []);
  equal(init.mine.service, 'inactive');
});

test('teardownPeer: every problem is reported, the removal still runs, and a changed Owner host is named', async () => {
  let down = false;
  const w = world({
    peerAnswer: (cmd) => {
      if (down && cmd[1] === 'ps') return { code: 125, stderr: 'cannot connect to Podman' };
      if (down && cmd.includes('remove') && cmd[1] === 'nibfin') w.owner.install({ scripted: 3 });
      return undefined;
    },
  });
  await w.prepare();
  down = true;
  const problems = await w.teardown();
  equal(problems.length, 2, problems.join('\n'));
  match(problems[0] ?? '', /^as e2epeer: ending the work left on june-shoal\/nibfin-e2e-sandbox-peer: podman ps exited 125: cannot connect to Podman; peer session HOME=/);
  match(problems[1] ?? '', /^the Owner's nibfin-host changed during the collaborator's cleanup, .*slots was scripted 4 and is scripted 3/);
  equal(w.mine.service, 'inactive');

  const stuck = world({
    peerAnswer: (cmd) => (cmd.join(' ') === 'gh nibfin station remove claude --yes' ? { code: 1, stderr: 'runner_remove_failed' } : undefined),
  });
  await stuck.prepare();
  const left = await stuck.teardown();
  match(left.join('\n'), /^as e2epeer: removing the station: gh nibfin station remove claude --yes exited 1: stderr: runner_remove_failed; .*\nas e2epeer: reading back the removal: nibfin-host must have no slot and not run after station remove; nibfin-host desk-peer: service active/);
});

test('preparePeer: station add runs in the collaborator home, outside any Repository, before the clone is used for init', async () => {
  const w = world();
  await w.prepare();
  const add = w.calls.find((c) => inner(c.argv)?.join(' ') === 'gh nibfin station add claude --jobs 1 --yes');
  equal(add?.argv[7 + 1], 'sh');
  equal(add?.argv[9], w.home, 'the working directory is the home');
  const init = w.calls.find((c) => inner(c.argv)?.join(' ') === `gh nibfin init -R ${PRIVATE} --yes`);
  equal(init?.argv[9], join(w.home, 'sandbox'));
  equal(w.lines().some((l) => /\brunner (add|remove)\b/.test(l)), false);

  // A home inside a Repository stops the step before station add runs.
  const inRepo = world({ peerAnswer: (cmd) => (cmd.join(' ').endsWith('git rev-parse --git-dir') ? { code: 0, stdout: '.git\n' } : undefined) });
  match(await failure(inRepo.prepare()), /station add must run outside any Repository/);
  equal(inRepo.facts.stationAdd, undefined);
});

test('preparePeer: a station that is not started yet gets the scripted provider by file, and init starts it', async () => {
  const w = world();
  w.mine.noRegistrationYet = true;
  await w.prepare();
  deepEqual(w.mine.slots(), { scripted: 1 });
  equal(w.mine.service, 'active');
  equal(w.facts.providerRestart, undefined);
  equal(w.lines().some((l) => l.includes('systemctl --user restart')), false);
});

test('deviceFlowLines: only the two prompt lines of the device flow reach the log', () => {
  const log: string[] = [];
  const forward = deviceFlowLines((m) => log.push(m), 'peer-dev');
  for (const line of ['open https://github.com/login/device', 'enter code ABCD-1234', 'polling GitHub', 'error: enter code later', ' open https://github.com/login/device']) forward(line);
  deepEqual(log, [
    'as e2epeer (peer-dev): authorize the staging Nibfin App: open https://github.com/login/device',
    'as e2epeer (peer-dev): authorize the staging Nibfin App: enter code ABCD-1234',
  ]);
});

test('preparePeer: the device-flow prompt of station add is logged live and nothing else of its stderr', async () => {
  const w = world();
  const logged: string[] = [];
  w.host.log = (m) => void logged.push(m);
  const exec = w.host.exec;
  w.host.exec = async (argv, o) => {
    if (inner(argv)?.join(' ') === 'gh nibfin station add claude --jobs 1 --yes') {
      for (const line of ['open https://github.com/login/device', 'enter code WXYZ-9876', 'token stored']) o?.onStderrLine?.(line);
    }
    return exec(argv, o);
  };
  await w.prepare();
  deepEqual(logged.filter((l) => l.includes('authorize')), [
    'as e2epeer (peer-dev): authorize the staging Nibfin App: open https://github.com/login/device',
    'as e2epeer (peer-dev): authorize the staging Nibfin App: enter code WXYZ-9876',
  ]);
});

test('preparePeer: station add that cannot get an App user token names the account to authorize', async () => {
  const w = world({
    peerAnswer: (cmd) => (cmd.join(' ') === 'gh nibfin station add claude --jobs 1 --yes' ? { code: 1, stderr: 'auth_unavailable: no user token' } : undefined),
  });
  const reason = await failure(w.prepare());
  match(reason, /station add claude --jobs 1 --yes exited 1: .*auth_unavailable: no user token; stdout: no output; next step: when the code is shown, authorize the staging Nibfin App as peer-dev, the account of the gh login/);
  deepEqual([w.facts.stationAdd, w.host.peer], [true, undefined]);
});
