import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { appTokenFile } from '../src/host/app-token.ts';
import { STAGING_WORKER_URL, requireEnv } from '../src/host/config.ts';
import { CRONTAB_PROBE } from '../src/host/hoststate.ts';
import { createHostContext } from '../src/host/context.ts';
import type { Exec, ExecResult } from '../src/host/exec.ts';
import { createGitHub } from '../src/host/github.ts';
import { readTemplate, treeSha } from '../src/host/sandbox.ts';
import type { CollaboratorAccount, HostServices } from '../src/host/services.ts';
import { MAX_REASON } from '../src/gate/file.ts';
import {
  GUARD_WAIT_MS,
  OUTPUT_BUDGET,
  REST_WAIT_MS,
  RUNNER_COUNT,
  collaboratorStep,
  createProvisioning,
  outputOf,
  readPeriodicBaseline,
  recordStartTask,
} from '../src/provisioning.ts';
import type { Platform, RunContext, StepOutcome } from '../src/types.ts';
import { FakeGitHub, cleanRepo, fakeExec, fakeStart, withFastClock } from './host/fakes.ts';
import { testDataHome } from './scenarios/kit.ts';
import { FakeNibfinHost, IMAGE, WORKER } from './scenarios/nibfin-host.ts';

const EXEC = 'june-shoal/nibfin-e2e-sandbox';
const PEER = 'june-shoal/nibfin-e2e-sandbox-peer';
const repoRoot = join(import.meta.dirname, '..');
const tree = treeSha(readTemplate(join(repoRoot, 'sandbox-template')));
const COMMIT = 'a'.repeat(40);
const DIGEST = 'sha256:' + 'd'.repeat(64);

function harness(
  opts: { exec?: Exec; env?: Record<string, string>; fetch?: typeof fetch; platform?: Platform; collaborator?: CollaboratorAccount } = {},
) {
  const fake = new FakeGitHub();
  fake.repos.set(EXEC, cleanRepo('public', tree));
  fake.repos.set(PEER, cleanRepo('private', tree));
  const dataHome = testDataHome();
  const env: Record<string, string | undefined> = opts.env ?? {
    E2E_OWNER_TOKEN: 'sbx-token',
    E2E_CLAUDE_TOKEN: 'claude-token',
    E2E_APP_USER_TOKEN: 'app-user-token',
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: join(dataHome, 'config'),
    AppData: join(dataHome, 'appdata'),
  };
  const work = mkdtempSync(join(tmpdir(), 'e2e-work-'));
  const recorded = fakeExec();
  const ownerToken = () => requireEnv(env, 'E2E_OWNER_TOKEN');
  // The test's own answers come first; a command they leave empty goes to the machine's nibfin-host.
  const nibfin = new FakeNibfinHost({ dataHome, owner: 'june-shoal' });
  nibfin.execution = EXEC;
  const base = opts.exec ?? recorded.exec;
  const exec: Exec = async (argv, o) => {
    const r = await base(argv, o);
    if (r.code !== 0 || r.stdout) return r;
    // The home directory is in no Repository unless a test says otherwise.
    if (argv[0] === 'git' && argv[1] === 'rev-parse') return { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' };
    return nibfin.respond(argv) ?? r;
  };
  const logs: string[] = [];
  const services: HostServices = {
    env,
    exec,
    start: fakeStart().start,
    fetch: opts.fetch ?? fake.fetch,
    github: createGitHub(ownerToken, fake.fetch),
    repoRoot,
    workDir: () => work,
    ownerToken,
    appReadToken: () => 'ghs_app-read',
    appGithub: createGitHub(() => 'ghs_app-read', fake.fetch),
    collaborator: opts.collaborator,
    log: (m) => void logs.push(m),
  };
  const steps = new Map(createProvisioning(services).map((s) => [s.id, s]));
  // The collaborator's step is not registered; its tests run it beside the registered ones.
  const runnable = new Map([...steps, ['collaborator', collaboratorStep(services)]]);
  const facts = new Map<string, Record<string, unknown> | undefined>();
  const ctx: RunContext = {
    ...createHostContext(services),
    target: { ghNibfinCommit: COMMIT, platform: opts.platform ?? 'linux', realAi: false },
    log: (m) => void logs.push(m),
    facts: (id) => facts.get(id),
    defer: () => {},
    upcoming: () => [],
  };
  const runStep = async (id: string): Promise<StepOutcome> => {
    const out = await withFastClock(() => runnable.get(id)?.run(ctx) as Promise<StepOutcome>);
    facts.set(id, out.facts);
    return out;
  };
  const teardown = (id: string) => withFastClock(async () => runnable.get(id)?.teardown?.(ctx));
  return {
    fake,
    env,
    nibfin,
    facts,
    logs,
    calls: recorded.calls,
    runStep,
    teardown,
    steps,
    repo: (r: string) => fake.repos.get(r) as ReturnType<typeof cleanRepo>,
  };
}

test('the steps are registered in order with their prerequisites', () => {
  const { steps } = harness();
  deepEqual(
    [...steps.values()].map((s) => [s.id, s.requires ?? []]),
    [
      ['gh-nibfin', []],
      ['podman', []],
      ['claude-login', ['podman']],
      ['sandboxes', ['gh-nibfin']],
      ['nibfin', ['gh-nibfin', 'podman', 'claude-login', 'sandboxes']],
      ['observed-job', ['nibfin']],
    ],
  );
  const kept = collaboratorStep({} as HostServices);
  deepEqual([kept.id, kept.requires], ['collaborator', ['gh-nibfin', 'podman', 'nibfin']]);
});

const STATUS = 'gh nibfin status --json';
const lines = (calls: { argv: string[] }[]) => calls.map((c) => c.argv.join(' '));

test('sandboxes: the guard reads status with the owner token outside any repository; a clean Worker lets the reset run', async () => {
  const h = harness();
  h.nibfin.others = [{ name: 'gone', online: false }];
  h.repo(PEER).labels.push('scope');
  const out = await h.runStep('sandboxes');
  equal(out.status, 'passed', out.reason);
  deepEqual(h.repo(PEER).labels, []);
  deepEqual(lines(h.calls), [STATUS]);
  deepEqual([h.calls[0]?.options.ghToken, h.calls[0]?.options.cwd], ['sbx-token', undefined]);
  h.repo(PEER).secrets.push('OLD');
  // runner add did not run, so the teardown has no host of its own to wait for.
  equal((await h.teardown('sandboxes'))?.status, 'passed');
  deepEqual(h.repo(PEER).secrets, []);
  deepEqual(lines(h.calls), [STATUS]);
});

test('sandboxes: without an installation of june-shoal nothing is written, and the reason names the error, the Worker, the App and the token', async () => {
  const error = { code: 'user_token_refused', message: 'the Worker refused the user token' };
  const other = { url: WORKER, owner: 'someone-else', repos: [], reposError: { code: 'repos_unread', message: 'not read' } };
  const answers = [
    { path: 'earlier', host: 'absent', error },
    { path: 'worker', source: 'gist', host: 'absent', error, workers: [] },
    { path: 'worker', source: 'gist', host: 'absent', error, workers: [other] },
  ];
  for (const nibfin of answers) {
    const { exec } = fakeExec((argv) => (argv[2] === 'status' ? { stdout: JSON.stringify({ host: {}, nibfin }) } : undefined));
    const h = harness({ exec });
    h.repo(PEER).labels.push('scope');
    const out = await h.runStep('sandboxes');
    equal(out.status, 'failed');
    match(
      out.reason,
      /^gh nibfin status --json lists no installation of june-shoal: user_token_refused: the Worker refused the user token(, repos_unread: not read)? \(path (earlier|worker), Worker URL (not named|https:\/\/nibfin-1\.test\.workers\.dev), installations listed: .*\); nothing was reset\. Check that the staging Nibfin App \(profile e2e\) is installed on june-shoal, and that E2E_APP_USER_TOKEN holds june-shoal's user token that does not expire, of the App with the client id Iv23likNwY8F0czSQXUJ$/,
    );
    equal(out.reason.includes('app-user-token'), false);
    deepEqual(h.fake.writes, []);
    deepEqual(await h.teardown('sandboxes'), {
      status: 'passed',
      reason: 'this host did not reset the sandboxes; nothing to clean',
    });
  }
});

/** The status of a Worker that lists no installation of the user yet: one entry with no installation, owner or repository error. */
const emptyStatus = (entry: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  path: 'worker',
  source: 'gist',
  host: 'absent',
  queueError: { code: 'host_missing', message: 'no host' },
  statusError: { code: 'host_missing', message: 'no host' },
  workers: [{ url: STAGING_WORKER_URL, repos: [], ...entry }],
  ...extra,
});
const statusExec = (nibfin: unknown) => fakeExec((argv) => (argv[2] === 'status' ? { stdout: JSON.stringify({ host: {}, nibfin }) } : undefined)).exec;
const installation = (login: string, app_slug = 'nibfin-staging') => ({ id: 191885801, app_id: 1, app_slug, account: { login } });

test('sandboxes: a Worker that lists no installation yet lets the reset run once the owner\'s installation is confirmed', async () => {
  const h = harness({ exec: statusExec(emptyStatus()) });
  h.fake.installations.push(installation('june-shoal'));
  h.repo(PEER).labels.push('scope');
  const out = await h.runStep('sandboxes');
  equal(out.status, 'passed', out.reason);
  deepEqual(out.facts, { guard: 'passed', hostsCounted: false, emptyInstallation: 191885801 });
  deepEqual(h.repo(PEER).labels, []);
  match(h.logs.join('\n'), /installation 191885801 of the staging App on june-shoal holds no registration and no host/);
  equal(h.fake.reads.includes('/user/installations'), true);
  equal(h.fake.auth.includes('Bearer app-user-token'), true);
});

test('sandboxes: a Worker that lists no installation yet refuses when the confirmation shows no installation of the owner', async () => {
  const lists = [[], [installation('someone-else')], [installation('june-shoal', 'other-app')]];
  for (const list of lists) {
    const h = harness({ exec: statusExec(emptyStatus()) });
    h.fake.installations.push(...list);
    h.repo(PEER).labels.push('scope');
    const out = await h.runStep('sandboxes');
    equal(out.status, 'failed');
    match(out.reason, /^gh nibfin status --json lists the staging Worker .* with no installation, and GET \/user\/installations with E2E_APP_USER_TOKEN lists no installation of the nibfin-staging App on june-shoal \(listed: .*\); nothing was reset\. Check that the staging Nibfin App/);
    equal(out.reason.includes('app-user-token'), false);
    deepEqual(out.facts, { guard: 'refused' });
    deepEqual(h.fake.writes, []);
    deepEqual(h.repo(PEER).labels, ['scope']);
    equal((await h.teardown('sandboxes'))?.reason, 'this host did not reset the sandboxes; nothing to clean');
  }
});

test('sandboxes: a Worker that lists no installation yet refuses when the confirmation fails, without naming the token', async () => {
  for (const status of [401, 403]) {
    const h = harness({ exec: statusExec(emptyStatus()) });
    h.fake.installations.push(installation('june-shoal'));
    h.fake.failures.set('GET /user/installations', status);
    const out = await h.runStep('sandboxes');
    equal(out.status, 'failed');
    match(out.reason, new RegExp(`and GET /user/installations with E2E_APP_USER_TOKEN failed: .*${status}.*; nothing was reset\\. Check that`));
    equal(out.reason.includes('app-user-token'), false);
    deepEqual(out.facts, { guard: 'refused' });
    deepEqual(h.fake.writes, []);
  }
});

test('sandboxes: other statuses that lack an installation refuse without reading the installations', async () => {
  const error = { code: 'user_token_refused', message: 'refused' };
  const answers = [
    emptyStatus({ url: 'https://other.workers.dev' }),
    emptyStatus({}, { workers: [{ url: STAGING_WORKER_URL, repos: [] }, { url: STAGING_WORKER_URL, repos: [] }] }),
    emptyStatus({ reposError: { code: 'repos_unread', message: 'not read' } }),
    emptyStatus({}, { error }),
    emptyStatus({ owner: 'someone-else' }),
  ];
  for (const nibfin of answers) {
    const h = harness({ exec: statusExec(nibfin) });
    h.fake.installations.push(installation('june-shoal'));
    h.repo(PEER).labels.push('scope');
    const out = await h.runStep('sandboxes');
    equal(out.status, 'failed');
    match(out.reason, /^gh nibfin status --json lists no installation of june-shoal: /);
    equal(h.fake.reads.includes('/user/installations'), false);
    deepEqual(h.fake.writes, []);
    deepEqual(h.repo(PEER).labels, ['scope']);
  }
});

test('sandboxes: a status that exits non-zero resets nothing and names what to check', async () => {
  const { exec } = fakeExec((argv) => (argv[2] === 'status' ? { code: 1, stderr: 'user_token_refused' } : undefined));
  const h = harness({ exec });
  await rejects(h.runStep('sandboxes'), /exited 1: stderr: user_token_refused; .*; nothing was reset\. Check that the staging Nibfin App .*E2E_APP_USER_TOKEN/);
  deepEqual(h.fake.writes, []);
});

test("sandboxes: without this machine's station the Worker lists no hosts, so the reset runs and records that none were counted", async () => {
  const h = harness();
  h.nibfin.others = [{ name: 'other', online: true }];
  const out = await h.runStep('sandboxes');
  equal(out.status, 'passed', out.reason);
  deepEqual(out.facts, { guard: 'passed', hostsCounted: false });
  deepEqual(lines(h.calls), [STATUS]);
  match(h.logs.join('\n'), /hosts cannot be counted before station add/);
});

test('sandboxes: another online host that leaves within the wait lets the reset run', async () => {
  let reads = 0;
  const { exec } = fakeExec((argv) => {
    if (argv[2] !== 'status') return undefined;
    // Nothing is reset before the read that shows the host offline.
    deepEqual([h.fake.writes, h.repo(PEER).labels], [[], ['scope']]);
    if (++reads === 4) h.nibfin.others = [{ name: 'other', online: false }];
    return undefined;
  });
  const h = harness({ exec });
  h.nibfin.install({ scripted: 1 });
  h.nibfin.others = [{ name: 'other', online: true }];
  h.repo(PEER).labels.push('scope');
  const out = await h.runStep('sandboxes');
  equal(out.status, 'passed', out.reason);
  equal(reads, 4);
  deepEqual(h.repo(PEER).labels, []);
  deepEqual(out.facts, { guard: 'passed', hostsCounted: true });
});

/** The whole refusal for what status showed: the causes and next steps are the same whatever the counts are. */
const refusal = (seen: string) =>
  `another host stayed online: ${seen}, after waiting ${GUARD_WAIT_MS / 1000} s; nothing was reset. ` +
  'gh nibfin status cannot tell which of two causes applies. ' +
  '(1) Another run or machine is using the sandboxes: wait for it to end, then run again. ' +
  '(2) A host left by an interrupted leg is still counted as online: check that the deployed Worker has nibfin-core#882, which stops counting silent hosts. ' +
  `The staging Worker's \`build\` at ${WORKER}/live is the nibfin-core commit it was built from`;

const named = (queue: string, url = WORKER) => `host(s) other online on ${url}; 2 host(s) online of 3 registered, this machine's included; jobs: ${queue}`;
const refusals: [string, (n: FakeNibfinHost) => void, string][] = [
  ['an idle queue', () => {}, named('0 queued, 0 running')],
  ['a busy queue', (n) => Object.assign(n, { queued: 3, running: 2 }), named('3 queued, 2 running')],
  ['a Worker URL with a final slash', (n) => (n.worker = `${WORKER}/`), named('0 queued, 0 running', `${WORKER}/`)],
];
for (const [name, change, seen] of refusals)
  test(`sandboxes: another host that stays online is refused after the bounded wait, with nothing written or cleaned: ${name}`, async () => {
    const h = harness();
    h.nibfin.others = [{ name: 'other', online: true }, { name: 'gone', online: false }];
    change(h.nibfin);
    h.nibfin.install({ scripted: 1 });
    h.repo(PEER).labels.push('scope');
    const out = await h.runStep('sandboxes');
    equal(out.status, 'failed');
    equal(out.reason, refusal(seen));
    deepEqual(out.facts, { guard: 'refused' });
    equal((await h.teardown('sandboxes'))?.reason, 'this host did not reset the sandboxes; nothing to clean');
    deepEqual(h.fake.writes, []);
    deepEqual(h.repo(PEER).labels, ['scope']);
  });

test('sandboxes: a missing token fails naming the variable, also beside the old name, and writes nothing', async () => {
  for (const env of [{ E2E_CLAUDE_TOKEN: 'c' }, { E2E_CLAUDE_TOKEN: 'c', E2E_SANDBOX_TOKEN: 'old' }, { E2E_OWNER_TOKEN: ' ' }] as Record<string, string>[]) {
    const h = harness({ env });
    h.repo(PEER).labels.push('scope');
    await rejects(h.runStep('sandboxes'), /missing environment variable E2E_OWNER_TOKEN/);
    deepEqual([h.fake.writes, h.repo(PEER).labels, h.calls], [[], ['scope'], []]);
  }
});

test("sandboxes: a host online on another owner's Worker neither delays nor refuses the reset", async () => {
  const elsewhere = { url: 'https://nibfin-1.taco3064.workers.dev', owner: 'taco3064', repos: [], queue: { queued: 1, running: 1, hostsOnline: 1, hostsTotal: 1 } };
  let reads = 0;
  const h = harness({
    exec: async (argv) => {
      if (argv[2] !== 'status') return { code: 0, stdout: '', stderr: '' };
      reads++;
      const mine = { url: WORKER, owner: 'june-shoal', repos: [], queue: { queued: 0, running: 0, hostsOnline: 0, hostsTotal: 0 } };
      const nibfin = { path: 'worker', source: 'gist', host: 'absent', workers: [elsewhere, mine] };
      return { code: 0, stdout: JSON.stringify({ host: {}, nibfin }), stderr: '' };
    },
  });
  h.repo(PEER).labels.push('scope');
  const out = await h.runStep('sandboxes');
  equal(out.status, 'passed', out.reason);
  equal(reads, 1);
  deepEqual(out.facts, { guard: 'passed', hostsCounted: false });
  deepEqual(h.repo(PEER).labels, []);
});

test('nibfin: runner add, the switch to scripted, then init on both sandboxes, with what they reported in the facts', async () => {
  const h = harness();
  const out = await h.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  const ours = lines(h.calls).filter((c) => /^(git clone|gh nibfin (station|init)|systemctl --user restart)/.test(c));
  deepEqual(ours.map((c) => c.replace(/ \S*\.e2e-work\S*$/, '')), [
    `git clone --quiet https://github.com/${EXEC}.git`,
    'gh nibfin station add claude --jobs 4 --yes',
    'systemctl --user restart nibfin-host-1-e2e.service',
    'gh nibfin init --yes',
    `gh nibfin init -R ${PEER} --yes`,
  ]);
  // Only station add runs outside the clone: registering the host must not depend on a Repository (R5.29).
  for (const c of h.calls.filter((x) => x.argv[0] === 'gh')) {
    equal(c.options.ghToken, 'sbx-token');
    equal(c.options.cwd === homedir(), c.argv[3] === 'add', c.argv.join(' '));
    equal(c.options.env, undefined, c.argv.join(' '));
    equal(c.options.cwd?.endsWith(join('.e2e-work', 'sandbox')), c.argv[3] !== 'add', c.argv.join(' '));
  }
  const probe = h.calls.find((c) => c.argv.join(' ') === 'git rev-parse --git-dir');
  deepEqual([probe?.options.cwd, probe?.options.ghToken, out.facts?.runnerAddDir], [homedir(), undefined, homedir()]);
  equal(h.calls[0]?.options.ghToken, undefined);
  deepEqual(h.nibfin.loaded, { scripted: 4 });

  const f = out.facts ?? {};
  deepEqual(
    (f.commands as { args: string[]; code: number; stdout: string }[]).map((c) => [c.args.join(' '), c.code, c.stdout]),
    [
      ['station add claude --jobs 4 --yes', 0, `jobs: 4\njobsAuto: false\nworker: ${WORKER}\nname: ${h.nibfin.name}\n`],
      ['init --yes', 0, 'registered'],
      [`init -R ${PEER} --yes`, 0, 'registered'],
    ],
  );
  deepEqual([f.runnerCount, f.runnerAdd, f.provider, f.imageDigest], [4, true, 'scripted', DIGEST]);
  deepEqual(f.nibfinHost, {
    name: h.nibfin.name,
    worker: WORKER,
    image: IMAGE,
    service: 'active',
    shared: { total: 4, busy: 0 },
    jobsAuto: false,
    slots: [{ provider: 'scripted', total: 4, busy: 0 }],
  });
  deepEqual(f.registered, [EXEC, PEER]);
  equal((f.providerRestart as { provider: string }).provider, 'scripted');
  deepEqual([f.executionBaseline, f.peerBaseline], [{ commit: 'c0', tree }, { commit: 'c0', tree }]);
  equal('executionPr' in f || 'peerPr' in f, false);
  equal(
    out.reason,
    `station ${h.nibfin.name}: 4 concurrent jobs on scripted; ${EXEC} and ${PEER} registered with ${WORKER} (installation of june-shoal); image ${DIGEST}`,
  );
  // The harness itself writes nothing to either sandbox here.
  deepEqual(h.fake.writes, []);
});

test('nibfin: a station that station add did not start gets scripted written without a restart; init starts it', async () => {
  const h = harness();
  h.nibfin.noRegistrationYet = true;
  const out = await h.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  const ours = lines(h.calls).filter((c) => /^(gh nibfin (station|init)|systemctl --user restart)/.test(c));
  deepEqual(ours, ['gh nibfin station add claude --jobs 4 --yes', 'gh nibfin init --yes', `gh nibfin init -R ${PEER} --yes`]);
  // The service started with the scripted setting, so no job could run on Claude.
  deepEqual([h.nibfin.loaded, h.nibfin.service], [{ scripted: 4 }, 'active']);
  deepEqual([out.facts?.provider, out.facts?.providerRestart], ['scripted', undefined]);
  match(out.reason, /^station desk-1a2b3c4d: 4 concurrent jobs on scripted; /);
});

test('nibfin: a home directory in a Repository, or one git cannot judge, fails the step before station add naming it', async () => {
  const cases: [Partial<ExecResult>, RegExp][] = [
    [{ stdout: '.git\n' }, /^station add must run outside any Repository, but the home directory (.*) is in one \(git rev-parse --git-dir printed \.git\)$/],
    [
      { code: 128, stderr: "fatal: detected dubious ownership in repository at '/home'" },
      /^whether the home directory (.*) is in a Repository could not be read: git rev-parse --git-dir exited 128: fatal: detected dubious ownership/,
    ],
  ];
  for (const [answer, want] of cases) {
    const { exec, calls } = fakeExec((argv) => (argv[1] === 'rev-parse' ? answer : undefined));
    const h = harness({ exec });
    const out = await h.runStep('nibfin');
    equal(out.status, 'failed');
    equal(want.exec(out.reason)?.[1], homedir(), out.reason);
    equal(lines(calls).some((c) => c.startsWith('gh nibfin station')), false);
    equal((await h.teardown('nibfin'))?.reason, 'station add did not run; nothing to remove');
  }
});

test('nibfin: each thing init must not leave, or must register, fails the step naming the Repository and what was found', async () => {
  type H = ReturnType<typeof harness>;
  const cases: [(h: H) => void, RegExp][] = [
    [(h) => (h.nibfin.repos = h.nibfin.repos.filter((r) => r !== PEER)), /sandbox-peer: not registered with https:\/\/nibfin-1\.test\.workers\.dev after init; it lists june-shoal\/nibfin-e2e-sandbox$/],
    [
      (h) => h.repo(EXEC).pulls.push({ number: 5, state: 'open', head: { sha: 'h5', ref: 'nibfin-maint/remove-workflows' } }),
      /sandbox: init must write no file, but pull request\(s\) #5 \(nibfin-maint\/remove-workflows\) are open after it$/,
    ],
    [
      (h) => {
        h.repo(PEER).commits.set('c1', { tree: 'other', parents: ['c0'] });
        h.repo(PEER).branches.set('main', 'c1');
      },
      /sandbox-peer: init must write no file, but main moved from c0 to c1$/,
    ],
  ];
  for (const [after, want] of cases) {
    const { exec } = fakeExec((argv) => {
      if (argv[2] !== 'init' || argv[3] !== '-R') return undefined;
      h.nibfin.ghNibfin(argv.slice(2));
      after(h);
      return { stdout: 'done' };
    });
    const h = harness({ exec });
    const out = await h.runStep('nibfin');
    equal(out.status, 'failed');
    match(out.reason, want);
    equal(out.facts?.executionBaseline, undefined);
    deepEqual(out.facts?.mainAtInit !== undefined && out.facts.imageDigest, DIGEST);
  }
});

/**
 * GHCR behind `fetch`: an anonymous token, then each `HEAD …/manifests/main` answered from
 * `heads` in turn (a digest, or a failing status), recording how many commands had run.
 */
function ghcrMain(heads: (string | number)[], calls: () => number) {
  const at: number[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://ghcr.io/token?scope=repository:taco3064/nibfin:pull')
      return new Response(JSON.stringify({ token: 'anon' }));
    if (url === 'https://ghcr.io/v2/taco3064/nibfin/manifests/main' && init?.method === 'HEAD') {
      equal(new Headers(init.headers).get('authorization'), 'Bearer anon');
      at.push(calls());
      const next = heads.shift();
      if (typeof next === 'string') return new Response(null, { headers: { 'docker-content-digest': next } });
      return new Response(null, { status: next ?? 599 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchFn, at };
}

test('nibfin: GHCR :main is read right before and right after station add, which chooses the image', async () => {
  const OTHER = 'sha256:' + 'e'.repeat(64);
  let calls: () => number = () => -1;
  const g = ghcrMain([DIGEST, OTHER], () => calls());
  const h = harness({ fetch: g.fetchFn });
  calls = () => h.calls.length;
  const out = await h.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  equal(out.facts?.imageDigest, DIGEST);
  deepEqual(out.facts?.mainAtInit, { before: { digest: DIGEST }, after: { digest: OTHER } });
  const add = lines(h.calls).indexOf('gh nibfin station add claude --jobs 4 --yes');
  deepEqual(g.at, [add, add + 1]);
});

test('nibfin: a failed GHCR reading is recorded as its error and the step still passes', async () => {
  const token = harness({ fetch: async () => new Response(null, { status: 503 }) });
  const t = await token.runStep('nibfin');
  equal(t.status, 'passed', t.reason);
  equal(t.facts?.imageDigest, DIGEST);
  deepEqual(t.facts?.mainAtInit, {
    before: { error: 'GHCR token request returned 503' },
    after: { error: 'GHCR token request returned 503' },
  });

  const g = ghcrMain([DIGEST, 500], () => 0);
  const head = harness({ fetch: g.fetchFn });
  const out = await head.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  deepEqual(out.facts?.mainAtInit, {
    before: { digest: DIGEST },
    after: { error: 'GHCR HEAD taco3064/nibfin:main returned 500' },
  });
});

test('nibfin: a failed station add keeps the reading before it and records none after', async () => {
  const { exec } = fakeExec((argv) => (argv[3] === 'add' ? { code: 1, stderr: 'add refused' } : undefined));
  const g = ghcrMain([DIGEST], () => 0);
  const out = await harness({ exec, fetch: g.fetchFn }).runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /gh nibfin station add claude --jobs 4 --yes exited 1: add refused/);
  deepEqual(out.facts?.mainAtInit, { before: { digest: DIGEST } });
});

test('nibfin: the Linux leg runs four jobs at once and the Windows leg two', () => {
  deepEqual(RUNNER_COUNT, { linux: 4, macos: 2, windows: 2 });
});

test('nibfin: a failed station add still records the job count it asked for', async () => {
  const { exec } = fakeExec((argv) =>
    argv[2] === 'station' && argv[3] === 'add' ? { code: 1, stderr: 'no podman machine exists' } : undefined,
  );
  const out = await harness({ exec }).runStep('nibfin');
  equal(out.status, 'failed');
  equal(out.facts?.runnerCount, 4);
});

test('nibfin: a failed init fails the step with its output, after the facts of station add', async () => {
  const { exec } = fakeExec((argv) => (argv[2] === 'init' ? { code: 1, stderr: 'worker_missing: no record' } : undefined));
  const out = await harness({ exec }).runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /^gh nibfin init --yes exited 1: worker_missing: no record$/);
  equal(out.facts?.provider, 'scripted');
});

test('nibfin: an image that is not pinned by digest fails before the provider is changed', async () => {
  const h = harness();
  h.nibfin.image = 'ghcr.io/taco3064/nibfin:main';
  const out = await h.runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /^after station add, nibfin-host runs the image ghcr\.io\/taco3064\/nibfin:main, expected ghcr\.io\/taco3064\/nibfin@sha256:<digest>; nibfin-host desk-1a2b3c4d: /);
  equal(out.facts?.imageDigest, undefined);
  deepEqual(h.nibfin.slots(), { claude: 4 });
});

test('nibfin: a failed station add keeps its output in the facts, and teardown still removes the station', async () => {
  const { exec, calls } = fakeExec((argv) =>
    argv[2] === 'station' && argv[3] === 'add' ? { code: 1, stderr: 'no podman machine exists' } : undefined,
  );
  const h = harness({ exec });
  const out = await h.runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /gh nibfin station add claude --jobs 4 --yes exited 1: no podman machine exists/);
  deepEqual(
    (out.facts?.commands as { code: number }[]).map((c) => c.code),
    [1],
  );
  equal((await h.teardown('nibfin'))?.status, 'passed');
  deepEqual(calls.at(-1)?.argv.slice(2, 4), ['station', 'remove']);
});

test('nibfin: a failed station add with progress on stderr and the error on stdout keeps both in the reason (R1.14)', async () => {
  const { exec } = fakeExec((argv) =>
    argv[2] === 'station' && argv[3] === 'add'
      ? {
          code: 1,
          stderr: 'pulling image\nstarting podman machine',
          stdout: 'runner_install_failed: configure claude-1: config.sh: registration token expired',
        }
      : undefined,
  );
  const out = await harness({ exec }).runStep('nibfin');
  equal(out.status, 'failed');
  match(
    out.reason,
    /station add claude --jobs 4 --yes exited 1: stderr: pulling image\nstarting podman machine\nstdout: runner_install_failed: configure claude-1: config\.sh: registration token expired$/,
  );
});

test('outputOf: one stream alone is unlabelled; neither gives an empty string', () => {
  equal(outputOf({ code: 1, stdout: '', stderr: ' no podman machine exists\n' }), 'no podman machine exists');
  equal(outputOf({ code: 1, stdout: 'only stdout', stderr: '  ' }), 'only stdout');
  equal(outputOf({ code: 1, stdout: ' \n', stderr: '' }), '');
  equal(outputOf({ code: 1, stdout: 'a', stderr: 'b' }), 'stderr: b\nstdout: a');
});

test('outputOf: a long stream keeps its end within the budget and never pushes out the other one', () => {
  equal(OUTPUT_BUDGET < MAX_REASON, true);
  const long = 'FIRST' + 'x'.repeat(20_000) + 'LAST error line';
  for (const r of [
    { code: 1, stderr: long, stdout: 'short stdout' },
    { code: 1, stderr: 'short stderr', stdout: long },
  ]) {
    const text = outputOf(r);
    equal(text.length <= OUTPUT_BUDGET, true, `${text.length} > ${OUTPUT_BUDGET}`);
    equal(text.length, OUTPUT_BUDGET);
    match(text, /short (stderr|stdout)/);
    match(text, /…x+LAST error line/);
    equal(text.includes('FIRST'), false);
  }
  match(
    outputOf({ code: 1, stderr: 'short stderr', stdout: long }),
    /^stderr: short stderr\nstdout: …x+LAST error line$/,
  );

  const alone = outputOf({ code: 1, stderr: long, stdout: '' });
  equal(alone.length, OUTPUT_BUDGET);
  match(alone, /^…x+LAST error line$/);

  const both = outputOf({ code: 1, stderr: 'A'.repeat(9000) + 'stderr end', stdout: 'B'.repeat(9000) + 'stdout end' });
  equal(both.length <= OUTPUT_BUDGET, true);
  const [err = '', out = ''] = both.split('\n');
  match(err, /^stderr: …A+stderr end$/);
  match(out, /^stdout: …B+stdout end$/);
  equal(Math.abs(err.length - out.length) <= 1, true, 'each stream gets half');

  // A reason with the longest step and command prefixes still fits, so cap keeps the end.
  const reason = `provisioning step nibfin failed: gh nibfin init -R june-shoal/nibfin-e2e-sandbox-peer --yes exited 1: ${both}`;
  equal(reason.length <= MAX_REASON, true);
});
test('claude-login: the token reaches the helper only on stdin; a new file is 0600 for the host user', async () => {
  let written = '';
  const { exec, calls } = fakeExec((argv, o) => {
    const script = argv.at(-1) ?? '';
    if (script.startsWith('umask')) return ((written = o.input ?? ''), {});
    if (script.startsWith('stat')) return { stdout: written ? `0 755\n0 600\n${written}` : '0 755\n-\n' };
    return undefined;
  });
  const h = harness({ exec });
  const out = await h.runStep('claude-login');
  equal(out.status, 'passed', out.reason);
  deepEqual(JSON.parse(written), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'claude-token' } });
  equal(
    calls.some((c) => c.argv.join(' ').includes('claude-token')),
    false,
  );
  equal(out.reason.includes('claude-token'), false);
  deepEqual(calls[0]?.argv, ['podman', 'volume', 'create', '--ignore', 'nibfin-home-claude']);
  const write = calls.find((c) => c.options.input);
  deepEqual(write?.argv.slice(0, 6), ['podman', 'run', '--rm', '-i', '-v', 'nibfin-home-claude:/v']);
  match(write?.argv[6] ?? '', /^docker\.io\/library\/busybox:[\d.]+@sha256:[0-9a-f]{64}$/);
  // A new file: the helper sets a temporary file to 0600 before any content, then renames it.
  const script = write?.argv.at(-1) ?? '';
  equal(
    script,
    'umask 077 && : > /v/.settings.json.new && chmod 600 /v/.settings.json.new && ' +
      'cat > /v/.settings.json.new && mv -f /v/.settings.json.new /v/settings.json',
  );
  const chmodAt = script.indexOf('chmod 600');
  equal(chmodAt >= 0 && chmodAt < script.indexOf('cat >') && script.indexOf('cat >') < script.indexOf('mv -f'), true);
  equal(
    calls.some((c) => c.argv.some((a) => /chown|--userns/.test(a))),
    false,
  );
  equal(
    calls.some((c) => c.argv[0] === 'chmod' || (c !== write && c.argv.some((a) => a.includes('chmod')))),
    false,
    'chmod runs only inside the new-file helper script',
  );
});

test('claude-login: other keys, the owner and the mode of an existing file are kept', async () => {
  let written = '';
  const { exec, calls } = fakeExec((argv, o) => {
    const script = argv.at(-1) ?? '';
    if (script.startsWith('umask')) return ((written = o.input ?? ''), {});
    if (script.startsWith('stat'))
      return { stdout: `0 755\n0 644\n${written || '{"enableAllProjectMcpServers":true,"env":{"A":"1"}}'}` };
    return undefined;
  });
  const out = await harness({ exec }).runStep('claude-login');
  equal(out.status, 'passed', out.reason);
  deepEqual(JSON.parse(written), {
    enableAllProjectMcpServers: true,
    env: { A: '1', CLAUDE_CODE_OAUTH_TOKEN: 'claude-token' },
  });
  // An existing file is rewritten in place, with no chmod, so its 0 644 is kept.
  equal(calls.find((c) => c.options.input)?.argv.at(-1), 'umask 077 && cat > /v/settings.json');
  equal(
    calls.some((c) => c.argv.some((a) => /chmod|chown/.test(a))),
    false,
  );
  match(out.reason, /owner and mode 0 644/);
});

test('claude-login: a read-back with the wrong mode fails without printing the token; Windows starts and stops the machine', async () => {
  let written = '';
  const { exec, calls } = fakeExec((argv, o) => {
    const script = argv.at(-1) ?? '';
    if (script.startsWith('umask')) return ((written = o.input ?? ''), {});
    if (script.startsWith('stat')) return { stdout: written ? `0 755\n0 644\n${written}` : '0 755\n-\n' };
    return undefined;
  });
  const h = harness({ exec, platform: 'windows' });
  const err = await h.runStep('claude-login').catch((e: Error) => e.message);
  match(
    String(err),
    /^login volume read-back: settings\.json did not exist before the write; after it is "0 644", expected "0 600" \(uid mode\); the helper's explicit chmod 600 did not hold on this volume's storage: check the storage's ACL or mount options/,
  );
  equal(String(err).includes('claude-token'), false);
  deepEqual(
    [calls[0]?.argv, calls.at(-1)?.argv],
    [
      ['podman', 'machine', 'start'],
      ['podman', 'machine', 'stop'],
    ],
  );
});

test('claude-login: a new file that reads back 0 664 names that it did not exist before, and the token is not printed', async () => {
  let written = '';
  const { exec } = fakeExec((argv, o) => {
    const script = argv.at(-1) ?? '';
    if (script.startsWith('umask')) return ((written = o.input ?? ''), {});
    if (script.startsWith('stat')) return { stdout: written ? `0 755\n0 664\n${written}` : '0 755\n-\n' };
    return undefined;
  });
  const err = await harness({ exec })
    .runStep('claude-login')
    .then((o) => o.reason)
    .catch((e: Error) => e.message);
  match(err, /settings\.json did not exist before the write; after it is "0 664", expected "0 600" \(uid mode\)/);
  equal(err.includes('claude-token'), false);
});

test('claude-login: an existing file whose mode changes names its owner and mode before and after, and the token is not printed', async () => {
  let written = '';
  const { exec } = fakeExec((argv, o) => {
    const script = argv.at(-1) ?? '';
    if (script.startsWith('umask')) return ((written = o.input ?? ''), {});
    if (script.startsWith('stat'))
      return { stdout: written ? `0 755\n0 664\n${written}` : '0 755\n0 644\n{"env":{"A":"1"}}' };
    return undefined;
  });
  const err = await harness({ exec })
    .runStep('claude-login')
    .then((o) => o.reason)
    .catch((e: Error) => e.message);
  match(
    err,
    /settings\.json was "0 644" before the write; after it is "0 664", expected "0 644" \(uid mode\); the in-place write changed its owner or mode/,
  );
  equal(err.includes('claude-token'), false);
});

const ALREADY_RUNNING = { code: 125, stderr: 'Error: unable to start "podman-machine-default": already running' };

test('claude-login on Windows: an already running machine is used, the token is written and the machine is stopped at the end', async () => {
  let written = '';
  const { exec, calls } = fakeExec((argv, o) => {
    if (argv.join(' ') === 'podman machine start') return ALREADY_RUNNING;
    const script = argv.at(-1) ?? '';
    if (script.startsWith('umask')) return ((written = o.input ?? ''), {});
    if (script.startsWith('stat')) return { stdout: written ? `0 755\n0 600\n${written}` : '0 755\n-\n' };
    return undefined;
  });
  const out = await harness({ exec, platform: 'windows' }).runStep('claude-login');
  equal(out.status, 'passed', out.reason);
  deepEqual(JSON.parse(written), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'claude-token' } });
  deepEqual(
    [calls[0]?.argv, calls.at(-1)?.argv],
    [
      ['podman', 'machine', 'start'],
      ['podman', 'machine', 'stop'],
    ],
  );
  equal(calls.filter((c) => c.argv[2] === 'start').length, 1);
});

test("claude-login on Windows: any other start failure fails with Podman's exit code and output and writes nothing", async () => {
  const { exec, calls } = fakeExec((argv) =>
    argv.join(' ') === 'podman machine start'
      ? { code: 125, stderr: 'Error: machine is broken', stdout: 'claude-token' }
      : undefined,
  );
  const err = await harness({ exec, platform: 'windows' })
    .runStep('claude-login')
    .then((o) => o.reason)
    .catch((e: Error) => e.message);
  equal(err, 'podman machine start exited 125: Error: machine is broken');
  equal(String(err).includes('claude-token'), false);
  deepEqual(
    calls.map((c) => c.argv.join(' ')),
    ['podman machine start'],
  );
  equal(
    calls.some((c) => c.options.input),
    false,
  );
});

test('gh-nibfin: builds the Dashboard first, then the binary, installs it and checks it runs', async () => {
  const { exec, calls } = fakeExec((argv) => (argv[1] === 'rev-parse' ? { stdout: COMMIT + '\n' } : undefined));
  const out = await harness({ exec }).runStep('gh-nibfin');
  equal(out.status, 'passed', out.reason);
  deepEqual(
    calls.map((c) => c.argv.slice(0, 3).join(' ')),
    [
      'git clone --quiet',
      'git checkout --quiet',
      'git rev-parse HEAD',
      'npm ci',
      'npm run build',
      'go build -trimpath',
      'gh extension remove',
      'gh extension install',
      'gh nibfin --help',
    ],
  );
  equal(calls[3]?.options.cwd?.endsWith(join('gh-nibfin', 'dashboard')), true);
  deepEqual(calls[5]?.argv.slice(3), ['-o', 'gh-nibfin', '.']);
  deepEqual(
    calls.map((c) => c.options.ghToken === 'sbx-token'),
    [false, false, false, false, false, false, true, true, true],
  );
});

test('gh-nibfin: a checkout at another commit fails', async () => {
  const { exec } = fakeExec((argv) => (argv[1] === 'rev-parse' ? { stdout: 'b'.repeat(40) } : undefined));
  await rejects(harness({ exec }).runStep('gh-nibfin'), /gh-nibfin checkout is at b{40}, expected a{40}/);
});

for (const platform of ['linux', 'windows'] as const)
  test(`gh-nibfin on ${platform}: writes the staging App user token file for the gh account from the secret, and the teardown removes it`, async () => {
    const { exec } = fakeExec((argv) => (argv[1] === 'rev-parse' ? { stdout: COMMIT + '\n' } : undefined));
    const h = harness({ exec, platform });
    const config = (platform === 'windows' ? h.env.AppData : h.env.XDG_CONFIG_HOME) as string;
    const file = join(config, 'nibfin', 'auth', '1-e2e.json');
    const out = await h.runStep('gh-nibfin');
    equal(out.status, 'passed', out.reason);
    const { login } = JSON.parse(readFileSync(file, 'utf8')) as { login: string };
    deepEqual(JSON.parse(readFileSync(file, 'utf8')), { client_id: 'Iv23likNwY8F0czSQXUJ', user_id: 1, login, access_token: 'app-user-token' });
    deepEqual([statSync(file).mode & 0o777, statSync(dirname(file)).mode & 0o777], [0o600, 0o700]);
    deepEqual(readdirSync(dirname(file)), ['1-e2e.json']);
    equal(out.reason, `gh-nibfin ${COMMIT} built and installed; App user token file written for ${login} (profile e2e)`);
    deepEqual(out.facts, { tokenFile: file });
    deepEqual(await h.teardown('gh-nibfin'), { status: 'passed', reason: 'the App user token file is removed' });
    equal(existsSync(file), false);
  });

test('gh-nibfin: without E2E_APP_USER_TOKEN the step fails naming it before anything runs, and the teardown has nothing to remove', async () => {
  for (const value of [undefined, ' ']) {
    const h = harness();
    h.env.E2E_APP_USER_TOKEN = value;
    await rejects(h.runStep('gh-nibfin'), /^Error: missing environment variable E2E_APP_USER_TOKEN$/);
    deepEqual(h.calls, []);
    equal((await h.teardown('gh-nibfin'))?.reason, 'no App user token file was written');
  }
});

test("the token file lies where Go's os.UserConfigDir puts gh-nibfin's configuration", () => {
  equal(appTokenFile({ HOME: '/h' }, 'linux', 7), '/h/.config/nibfin/auth/7-e2e.json');
  equal(appTokenFile({ HOME: '/h', XDG_CONFIG_HOME: '/c' }, 'linux', 7), '/c/nibfin/auth/7-e2e.json');
  equal(appTokenFile({ HOME: '/h' }, 'macos', 7), '/h/Library/Application Support/nibfin/auth/7-e2e.json');
  equal(appTokenFile({ AppData: '/a' }, 'windows', 7), '/a/nibfin/auth/7-e2e.json');
  throws(() => appTokenFile({ HOME: '/h', XDG_CONFIG_HOME: 'c' }, 'linux', 7), /XDG_CONFIG_HOME is relative/);
  throws(() => appTokenFile({}, 'linux', 7), /the environment variable HOME is not set/);
  throws(() => appTokenFile({}, 'windows', 7), /the environment variable AppData is not set/);
});

test('podman: Linux checks podman runs; macOS is out of scope; a Windows MSI with the wrong checksum is not installed', async () => {
  const linux = harness();
  equal((await linux.runStep('podman')).status, 'passed');
  deepEqual(
    linux.calls.map((c) => c.argv),
    [['podman', '--version']],
  );
  await rejects(
    harness({ platform: 'macos' }).runStep('podman'),
    /macOS host provisioning is not supported \(Phase 5\)/,
  );
  const win = harness({ platform: 'windows', fetch: async () => new Response('not the msi') });
  await rejects(win.runStep('podman'), /Podman MSI checksum mismatch/);
  deepEqual(win.calls, []);
});

test('nibfin: teardown closes the Issues, stops the agent stages of both sandboxes and removes the station, found on claude', async () => {
  const h = harness();
  equal((await h.runStep('nibfin')).status, 'passed');
  h.repo(EXEC).issues.push({ number: 4, node_id: 'I4', state: 'open' });
  h.repo(PEER).issues.push({ number: 5, node_id: 'I5', state: 'open' });
  const from = h.calls.length;
  deepEqual(await h.teardown('nibfin'), { status: 'passed', reason: 'the local station is removed' });
  deepEqual([h.repo(EXEC).issues[0]?.state, h.repo(PEER).issues[0]?.state], ['closed', 'closed']);
  const after = lines(h.calls.slice(from));
  deepEqual(after.map((c) => c.split(' ').slice(0, 3).join(' ')), ['podman ps --quiet', 'podman ps --quiet', 'gh nibfin station']);
  equal(after.at(-1), 'gh nibfin station remove claude --yes');
  // The running process kept its scripted slots until the removal, so no job could run on Claude.
  deepEqual(h.nibfin.loadedAtRemove, [{ scripted: 4 }]);
  deepEqual(h.nibfin.slots(), {});
  equal(h.nibfin.service, 'inactive');
});

test('nibfin: teardown after a scenario removed every slot passes with no_stations', async () => {
  const h = harness();
  equal((await h.runStep('nibfin')).status, 'passed');
  h.nibfin.install({ claude: 0, scripted: 0 });
  equal((await h.teardown('nibfin'))?.status, 'passed');
  equal(lines(h.calls).at(-1), 'gh nibfin station remove claude --yes');
});

test('nibfin: teardown problems before the removal are in the reason, and the removal still runs', async () => {
  let down = false;
  const { exec, calls } = fakeExec((argv) =>
    down && argv[1] === 'ps' ? { code: 125, stderr: 'cannot connect to Podman' } : undefined,
  );
  const h = harness({ exec });
  equal((await h.runStep('nibfin')).status, 'passed');
  down = true;
  writeFileSync(h.nibfin.file, '{"providers":1}');
  h.nibfin.ghNibfin = () => ({ code: 1, stdout: '', stderr: 'station_remove_failed: settings.json' });
  const out = await h.teardown('nibfin');
  equal(out?.status, 'failed');
  match(
    out?.reason ?? '',
    /^putting the station back on claude in nibfin-host's settings: .*has no providers object; ending the work left on june-shoal\/nibfin-e2e-sandbox: podman ps exited 125: cannot connect to Podman; ending the work left on june-shoal\/nibfin-e2e-sandbox-peer: podman ps exited 125: .*; removing the station: gh nibfin station remove claude --yes exited 1: stderr: station_remove_failed: settings\.json; stdout: no output$/,
  );
  equal(lines(calls).at(-1), 'gh nibfin station remove claude --yes');
});

test('sandboxes: the teardown resets only once this host is at rest, and otherwise names its last state', async () => {
  for (const ends of [true, false]) {
    let reads = -1;
    const { exec } = fakeExec((argv) => {
      if (argv[2] === 'status' && reads >= 0 && ++reads === 3 && ends) h.nibfin.busy = {};
      return undefined;
    });
    const h = harness({ exec });
    h.facts.set('sandboxes', { guard: 'passed' });
    h.facts.set('nibfin', { runnerAdd: true });
    h.nibfin.install({ scripted: 4 });
    h.nibfin.busy = { scripted: 1 };
    h.repo(EXEC).labels.push('scope');
    reads = 0;
    const out = await h.teardown('sandboxes').catch((e: Error) => e.message);
    if (ends) {
      equal((out as StepOutcome).status, 'passed');
      equal(reads, 3);
      deepEqual(h.repo(EXEC).labels, []);
    } else {
      match(
        String(out),
        new RegExp(`^timed out after ${REST_WAIT_MS / 1000} s waiting for this host's station to be idle; the sandboxes were not reset: busy: 1 of 4 scripted; last read: nibfin-host desk-1a2b3c4d: `),
      );
      deepEqual(h.fake.writes, []);
    }
  }
});

/** A job an earlier leg left in the Worker, as a new host holds it after the reset deleted its Issue. */
const LEFTOVER = { id: 'j-1', repo: EXEC, issue: 1306, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: '2026-12-01T10:00:00Z' };

test('nibfin: a held job of a deleted sandbox Issue does not keep the slots from moving to scripted; one that is not confirmed does', async () => {
  for (const deleted of [true, false]) {
    const h = harness();
    if (deleted) h.repo(EXEC).deletedIssues = [1306];
    h.nibfin.jobs = [LEFTOVER];
    const out = await h.runStep('nibfin').catch((e: Error) => ({ status: 'failed', reason: e.message }));
    equal(out.status, deleted ? 'passed' : 'failed', out.reason);
    if (deleted) equal(h.logs.some((l) => /^not counted, .*nibfin-e2e-sandbox#1306 \(job j-1, /.test(l)), true);
    else match(out.reason, /Runner slots are not idle .*issues\/1306 returned 404, which does not confirm a deletion; last read: .*#1306/);
  }
});

test('sandboxes: the teardown resets beside a held job of a deleted Issue, also without a slot, and not beside one that is not confirmed', async () => {
  for (const slots of [4, 0])
    for (const deleted of [true, false]) {
      const h = harness();
      h.facts.set('sandboxes', { guard: 'passed' });
      h.facts.set('nibfin', { runnerAdd: true });
      h.nibfin.install({ scripted: slots });
      h.nibfin.jobs = [LEFTOVER];
      if (deleted) h.repo(EXEC).deletedIssues = [1306];
      h.repo(EXEC).labels.push('scope');
      const out = await h.teardown('sandboxes').catch((e: Error) => e.message);
      if (deleted) {
        equal((out as StepOutcome).status, 'passed');
        deepEqual(h.repo(EXEC).labels, []);
        equal(h.logs.filter((l) => l.startsWith('not counted, ')).length, 1);
      } else {
        match(String(out), /the sandboxes were not reset: .*issues\/1306 returned 404, which does not confirm a deletion; last read: .*#1306/);
        deepEqual(h.fake.writes, []);
      }
    }
});

test('nibfin: the host state before runner add is a fact', async () => {
  const { exec } = fakeExec((argv) => {
    // The unit-state reads after the provider restart keep the fakes' default (every unit active).
    if (argv[0] === 'systemctl' && argv[2] !== 'show') return { stdout: 'a.service enabled enabled\nb.timer static -\n' };
    if (argv[0] === 'loginctl') return { stdout: 'no\n' };
    return undefined;
  });
  const h = harness({ exec });
  const out = await h.runStep('nibfin');
  const before = out.facts?.hostBefore as {
    platform: string;
    units: unknown;
    linger: string;
    readAt: unknown;
    pathDirs: unknown;
  };
  deepEqual(
    [before.platform, before.units, before.linger],
    [
      'linux',
      [
        { name: 'a.service', state: 'enabled' },
        { name: 'b.timer', state: 'static' },
      ],
      'no',
    ],
  );
  equal(typeof before.readAt, 'number');
  equal(Array.isArray(before.pathDirs), true);
});

test('nibfin: the periodic baseline is part of the host state before station add; a failed read is kept as an error and station add still runs', async () => {
  const { exec } = fakeExec((argv) => {
    const words = argv.join(' ');
    if (words === 'systemctl --user list-unit-files --no-legend --plain') return { stdout: 'a.timer static -\n' };
    if (words.startsWith('systemctl --user list-timers')) return { stdout: 'n/a n/a n/a n/a a.timer a.service\n' };
    if (argv[0] === 'sh') return { stdout: 'nibfin-e2e:crontab=present\n' };
    if (words === 'crontab -l') return { code: 1, stderr: 'no crontab for runner' };
    if (argv[0] === 'loginctl') return { stdout: 'no\n' };
    return undefined;
  });
  const h = harness({ exec });
  const out = await h.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  deepEqual((out.facts?.hostBefore as { periodic: unknown }).periodic, {
    units: [{ name: 'a.timer', state: 'static' }],
    timers: ['a.timer'],
    cron: { available: true, entries: [] },
    manager: true,
  });

  // fakeExec answers the probe with no output, so the baseline cannot be read.
  const failed = fakeExec((argv) =>
    argv[1] === '--user' && argv[2] === 'list-unit-files' ? { stdout: 'a.service enabled enabled\n' } : undefined,
  );
  const f = harness({ exec: failed.exec });
  const out2 = await f.runStep('nibfin');
  equal(out2.status, 'passed', out2.reason);
  match(
    String((out2.facts?.hostBefore as { periodic: { error: string } }).periodic.error),
    /the crontab probe printed no single marker/,
  );
  equal(
    failed.calls.some((c) => c.argv.slice(2, 4).join(' ') === 'station add'),
    true,
  );
});

test('readPeriodicBaseline on Windows: start, read the VM, stop even when the read fails; a failed start is an error; a failed stop throws', async () => {
  const win = () => ({
    platform: 'windows' as const,
    wslconfig: null,
    tasks: [],
    requestsOverride: { ok: true, output: '' },
  });
  const run = (exec: Exec) => (argv: string[], env?: Record<string, string>) => exec(argv, { env });

  const failing = fakeExec((argv) =>
    argv[2] === 'ssh'
      ? { code: 255, stderr: 'ssh: connect to host localhost port 2222: Connection refused' }
      : undefined,
  );
  const a = win();
  await readPeriodicBaseline(run(failing.exec), { env: {}, exec: failing.exec }, a);
  match(
    String((a as { vm?: { error?: string } }).vm?.error),
    /systemctl --user list-unit-files --no-legend --plain exited 255: ssh: connect to host/,
  );
  deepEqual(
    failing.calls.map((c) => c.argv.slice(0, 3).join(' ')),
    ['podman machine start', 'podman machine ssh', 'podman machine stop'],
  );

  const noStart = fakeExec((argv) => (argv[2] === 'start' ? { code: 125, stderr: 'machine is broken' } : undefined));
  const b = win();
  await readPeriodicBaseline(run(noStart.exec), { env: {}, exec: noStart.exec }, b);
  deepEqual(b, { ...win(), vm: { error: 'podman machine start exited 125: machine is broken' } });
  deepEqual(
    noStart.calls.map((c) => c.argv.join(' ')),
    ['podman machine start'],
  );

  const running = fakeExec((argv) => {
    if (argv.join(' ') === 'podman machine start') return ALREADY_RUNNING;
    const command = argv[2] === 'ssh' ? (argv[4] ?? '') : '';
    if (command.startsWith('systemctl --user list-unit-files')) return { stdout: 'a.timer static -\n' };
    if (command === CRONTAB_PROBE) return { stdout: 'nibfin-e2e:crontab=absent\n' };
    if (command.startsWith('systemctl list-unit-files')) return { stdout: 'ssh.service enabled enabled\n' };
    return undefined;
  });
  const c = win();
  await readPeriodicBaseline(run(running.exec), { env: {}, exec: running.exec }, c);
  const vm = (c as { vm?: { error?: string; units?: unknown; manager?: boolean } }).vm;
  deepEqual([vm?.error, vm?.units, vm?.manager], [undefined, [{ name: 'a.timer', state: 'static' }], true]);
  const steps = running.calls.map((x) => x.argv.slice(0, 3).join(' '));
  deepEqual(
    [steps[0], new Set(steps.slice(1, -1)), steps.at(-1)],
    ['podman machine start', new Set(['podman machine ssh']), 'podman machine stop'],
  );

  const noStop = fakeExec((argv) => (argv[2] === 'stop' ? { code: 125, stderr: 'cannot stop' } : undefined));
  await rejects(
    readPeriodicBaseline(run(noStop.exec), { env: {}, exec: noStop.exec }, win()),
    /podman machine stop after reading the VM baseline exited 125: cannot stop/,
  );
});

test('recordStartTask: records the new tasks and the one that runs podman machine start', async () => {
  const details: Record<string, { execute: string; arguments: string }[]> = {
    '\\other': [{ execute: 'cmd.exe', arguments: '/c echo' }],
    '\\nibfin-podman': [{ execute: '"C:\\Podman\\podman.exe"', arguments: 'machine start' }],
  };
  const read: string[] = [];
  const r = await recordStartTask(
    () => Promise.resolve(['\\old', '\\other', '\\nibfin-podman']),
    (t) => {
      read.push(t);
      return Promise.resolve({ actions: details[t] ?? [], triggers: ['MSFT_TaskLogonTrigger'], repetitions: [] });
    },
    ['\\old'],
  );
  deepEqual(read, ['\\other', '\\nibfin-podman']);
  deepEqual(r.task, { name: '\\nibfin-podman', actions: details['\\nibfin-podman'], triggers: ['MSFT_TaskLogonTrigger'] });
  deepEqual(
    r.tasks.map((t) => t.name),
    ['\\other', '\\nibfin-podman'],
  );
  equal(r.error, undefined);
});

test('recordStartTask: records a task that runs podman machine start through conhost --headless', async () => {
  const actions = [
    {
      execute: 'C:\\Windows\\System32\\conhost.exe',
      arguments: '--headless C:\\Program Files\\RedHat\\Podman\\podman.exe machine start podman-machine-default',
    },
  ];
  const r = await recordStartTask(
    () => Promise.resolve(['\\Nibfin podman machine']),
    () => Promise.resolve({ actions, triggers: ['MSFT_TaskLogonTrigger'], repetitions: [] }),
    [],
  );
  deepEqual(r.task, { name: '\\Nibfin podman machine', actions, triggers: ['MSFT_TaskLogonTrigger'] });
});

test('recordStartTask: a failed list read is recorded and the helper resolves; a failed detail read stays on that task', async () => {
  deepEqual(
    await recordStartTask(
      () => Promise.reject(new Error('powershell exited 1')),
      () => Promise.reject(new Error('unused')),
      [],
    ),
    { tasks: [], error: 'powershell exited 1' },
  );
  const r = await recordStartTask(
    () => Promise.resolve(['\\a', '\\b']),
    (t) =>
      t === '\\a'
        ? Promise.reject(new Error('access denied'))
        : Promise.resolve({ actions: [{ execute: 'podman', arguments: 'machine start' }], triggers: [], repetitions: [] }),
    [],
  );
  deepEqual(r.tasks[0], { name: '\\a', error: 'access denied' });
  equal(r.task?.name, '\\b');
});

test('nibfin: a nibfin-host that cannot be restarted on the scripted provider fails the step before init, naming its unit', async () => {
  const { exec, calls } = fakeExec((argv) =>
    argv[2] === 'restart' ? ({ code: 5, stderr: 'Unit not found' } satisfies Partial<ExecResult>) : undefined,
  );
  const out = await harness({ exec }).runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /^systemctl --user restart nibfin-host-1-e2e\.service exited 5: Unit not found$/);
  equal(out.facts?.provider, undefined);
  equal(lines(calls).some((c) => c.startsWith('gh nibfin init')), false);
});

test("collaborator: without the collaborator's account the step fails saying what to give, and its teardown runs no command", async () => {
  const h = harness();
  const out = await h.runStep('collaborator');
  equal(out.status, 'failed');
  match(out.reason, /^the collaborator's account is missing; next step: whoever starts the collaborator scenarios must give /);
  deepEqual(out.facts, {});
  deepEqual(await h.teardown('collaborator'), {
    status: 'passed',
    reason: 'station add did not run as the collaborator; nothing to remove',
  });
  deepEqual(h.calls, []);
});

test("collaborator: a handed-in token is hidden from the step's reason and facts", async () => {
  const token = 'handed-in-collaborator-token';
  const github = createGitHub(
    () => token,
    async () => Response.json({ login: token, id: 2 }),
  );
  const out = await harness({ collaborator: { login: 'someone', token, github } }).runStep('collaborator');
  equal(out.status, 'failed');
  match(out.reason, /^the collaborator's token belongs to \[secret value removed by nibfin-e2e\], expected someone; /);
  equal(JSON.stringify(out).includes(token), false);
});
