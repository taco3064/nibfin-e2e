import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { requireEnv } from '../src/host/config.ts';
import { CRONTAB_PROBE } from '../src/host/hoststate.ts';
import { createHostContext } from '../src/host/context.ts';
import type { Exec } from '../src/host/exec.ts';
import { createGitHub } from '../src/host/github.ts';
import { readTemplate, treeSha } from '../src/host/sandbox.ts';
import type { HostServices } from '../src/host/services.ts';
import { MAX_REASON } from '../src/gate/file.ts';
import {
  OUTPUT_BUDGET,
  RUNNER_COUNT,
  CHECK_POLL_MS,
  claudeRunnersLeft,
  createProvisioning,
  mergeInitPr,
  readInitPr,
  outputOf,
  readPeriodicBaseline,
  recordStartTask,
} from '../src/provisioning.ts';
import type { Platform, RunContext, StepOutcome } from '../src/types.ts';
import { FakeGitHub, cleanRepo, fakeExec, fakeStart, withFastClock } from './host/fakes.ts';
import type { FakeCheckRun, FakeRuleset } from './host/fakes.ts';
import { DEADLINE } from '../scenarios/lib/waits.ts';
import { testDataHome, writeSlotEnv } from './scenarios/kit.ts';

const EXEC = 'taco3064/nibfin-e2e-sandbox';
const PEER = 'taco3064/nibfin-e2e-sandbox-peer';
const repoRoot = join(import.meta.dirname, '..');
const tree = treeSha(readTemplate(join(repoRoot, 'sandbox-template')));
const COMMIT = 'a'.repeat(40);
const DIGEST = 'sha256:' + 'd'.repeat(64);

function harness(opts: { exec?: Exec; env?: Record<string, string>; fetch?: typeof fetch; platform?: Platform } = {}) {
  const fake = new FakeGitHub();
  fake.repos.set(EXEC, cleanRepo('public', tree));
  fake.repos.set(PEER, cleanRepo('private', tree));
  const dataHome = testDataHome();
  const env: Record<string, string | undefined> = opts.env ?? {
    E2E_SANDBOX_TOKEN: 'sbx-token',
    E2E_CLAUDE_TOKEN: 'claude-token',
    XDG_DATA_HOME: dataHome,
  };
  const work = mkdtempSync(join(tmpdir(), 'e2e-work-'));
  const recorded = fakeExec();
  const sandboxToken = () => requireEnv(env, 'E2E_SANDBOX_TOKEN');
  // A successful `runner add claude --count <n>` registers n online Runners and writes each
  // slot's .env with the command's provider, as gh-nibfin does.
  const base = opts.exec ?? recorded.exec;
  const exec: Exec = async (argv, o) => {
    const r = await base(argv, o);
    if (r.code === 0 && argv[1] === 'nibfin' && argv[2] === 'runner' && argv[3] === 'add') {
      const count = Number(argv[argv.indexOf('--count') + 1]);
      for (let i = 1; i <= count; i++) {
        writeSlotEnv(dataHome, `claude-${i}`, 'claude');
        fake.repos.get(EXEC)?.runners.push({ id: 100 + i, name: `myhost-1a2b3c4d-claude-${i}`, status: 'online' });
      }
    }
    return r;
  };
  const services: HostServices = {
    env,
    exec,
    start: fakeStart().start,
    fetch: opts.fetch ?? fake.fetch,
    github: createGitHub(sandboxToken, fake.fetch),
    repoRoot,
    workDir: () => work,
    sandboxToken,
    peerGithub: createGitHub(() => requireEnv(env, 'E2E_PEER_GITHUB_TOKEN'), fake.fetch),
    peerToken: () => requireEnv(env, 'E2E_PEER_GITHUB_TOKEN'),
    log: () => {},
  };
  const steps = new Map(createProvisioning(services).map((s) => [s.id, s]));
  const facts = new Map<string, Record<string, unknown> | undefined>();
  const ctx: RunContext = {
    ...createHostContext(services),
    target: { ghNibfinCommit: COMMIT, platform: opts.platform ?? 'linux', realAi: false },
    log: () => {},
    facts: (id) => facts.get(id),
    defer: () => {},
    upcoming: () => [],
  };
  const runStep = async (id: string): Promise<StepOutcome> => {
    const out = await withFastClock(() => steps.get(id)?.run(ctx) as Promise<StepOutcome>);
    facts.set(id, out.facts);
    return out;
  };
  const teardown = (id: string) => steps.get(id)?.teardown?.(ctx);
  return {
    fake,
    dataHome,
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
      ['sandboxes', []],
      ['nibfin', ['gh-nibfin', 'podman', 'claude-login', 'sandboxes']],
      ['observed-job', ['nibfin']],
      ['collaborator', ['gh-nibfin', 'podman', 'nibfin']],
    ],
  );
});

test('sandboxes: an online runner on the execution sandbox fails before any write, and teardown leaves it alone', async () => {
  const h = harness();
  h.repo(EXEC).runners.push({ id: 1, name: 'other-host', status: 'online' });
  h.repo(PEER).labels.push('scope');
  const out = await h.runStep('sandboxes');
  equal(out.status, 'failed');
  match(
    out.reason,
    /another host appears to be using the sandboxes: runner registrations other-host are online.*one after another/,
  );
  deepEqual(await h.teardown('sandboxes'), {
    status: 'passed',
    reason: 'this host did not reset the sandboxes; nothing to clean',
  });
  deepEqual(h.fake.writes, []);
});

test('sandboxes: offline registrations are crash leftovers and are deleted; teardown resets and reads back again', async () => {
  const h = harness();
  h.repo(EXEC).runners.push({ id: 1, name: 'dead-host', status: 'offline' });
  const out = await h.runStep('sandboxes');
  equal(out.status, 'passed', out.reason);
  deepEqual(h.repo(EXEC).runners, []);
  h.repo(PEER).secrets.push('NIBFIN_GITHUB_TOKEN');
  equal((await h.teardown('sandboxes'))?.status, 'passed');
  deepEqual(h.repo(PEER).secrets, []);
});

test('sandboxes: a missing token fails naming the variable', async () => {
  const h = harness({ env: { E2E_CLAUDE_TOKEN: 'c' } });
  await rejects(h.runStep('sandboxes'), /missing environment variable E2E_SANDBOX_TOKEN/);
});

function initPr(repo: ReturnType<typeof cleanRepo>, number: number, workflows: Record<string, string>) {
  repo.pulls.push({
    number,
    state: 'open',
    head: { sha: `h${number}` },
    files: Object.entries(workflows).map(([name, content]) => ({
      filename: `.github/workflows/${name}`,
      status: 'added',
      content,
    })),
  });
}

const image = (d: string) => `    run: podman run ghcr.io/taco3064/nibfin@${d} core\n`;

test('nibfin: runner add, init on execution then peer, digest read from the init PR, both PRs rebase-merged', async () => {
  const h = harness();
  initPr(h.repo(EXEC), 5, {
    'nibfin-issue.yml': image(DIGEST),
    'nibfin-shared-runner.yml': image(DIGEST) + image(DIGEST),
  });
  initPr(h.repo(PEER), 3, { 'nibfin-issue.yml': 'on: issues\n' });
  const out = await h.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  equal(out.facts?.imageDigest, DIGEST);
  deepEqual([out.facts?.executionPr, out.facts?.peerPr], [5, 3]);
  equal(out.facts?.runnerCount, 4);
  match(out.reason, /^4 Runners added on the scripted provider;/);
  // Every slot is switched to the scripted provider (R8.27), other lines kept, and restarted before init.
  equal(out.facts?.provider, 'scripted');
  for (let i = 1; i <= 4; i++)
    equal(
      readFileSync(join(h.dataHome, 'nibfin', 'runners', `claude-${i}`, '.env'), 'utf8'),
      `RUNNER_NAME=claude-${i}\nNIBFIN_PROVIDER=scripted\n`,
    );
  const order = h.calls.map((c) => c.argv.join(' '));
  const restarts = order.flatMap((c, i) => (/^systemctl --user restart nibfin-runner-claude-\d\.service$/.test(c) ? [i] : []));
  equal(restarts.length, 4);
  const add = order.indexOf('gh nibfin runner add claude --count 4 --yes');
  const init = order.indexOf('gh nibfin init --yes');
  equal(restarts.every((i) => i > add && i < init), true, order.join('\n'));
  const gh = h.calls.filter((c) => c.argv[0] === 'gh');
  deepEqual(
    gh.map((c) => c.argv.slice(2)),
    [
      ['runner', 'add', 'claude', '--count', '4', '--yes'],
      ['init', '--yes'],
      ['init', '-R', PEER, '--yes'],
    ],
  );
  equal(
    gh.every((c) => c.options.ghToken === 'sbx-token' && c.options.cwd?.endsWith(join('.e2e-work', 'sandbox'))),
    true,
  );
  const clone = h.calls[0];
  deepEqual(clone?.argv.slice(0, 4), ['git', 'clone', '--quiet', `https://github.com/${EXEC}.git`]);
  equal(clone?.options.ghToken, undefined);
  deepEqual([h.repo(EXEC).pulls[0]?.state, h.repo(PEER).pulls[0]?.state], ['closed', 'closed']);
  deepEqual(
    h.repo(EXEC).mainFiles,
    new Set(['.github/workflows/nibfin-issue.yml', '.github/workflows/nibfin-shared-runner.yml']),
  );
  // The baselines are main's head and tree read after the merges.
  deepEqual(out.facts?.executionBaseline, { commit: 'merge5', tree: 'tree-merge5' });
  deepEqual(out.facts?.peerBaseline, { commit: 'merge3', tree: 'tree-merge3' });

  equal((await h.teardown('nibfin'))?.status, 'passed');
  deepEqual(h.calls.at(-1)?.argv, ['gh', 'nibfin', 'runner', 'remove', 'claude', '--yes']);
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

test('nibfin: GHCR :main is read right before and right after init on the execution sandbox', async () => {
  const OTHER = 'sha256:' + 'e'.repeat(64);
  let calls: () => number = () => -1;
  const g = ghcrMain([DIGEST, OTHER], () => calls());
  const h = harness({ fetch: g.fetchFn });
  calls = () => h.calls.length;
  initPr(h.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(h.repo(PEER), 3, {});
  const out = await h.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  equal(out.facts?.imageDigest, DIGEST);
  deepEqual(out.facts?.mainAtInit, { before: { digest: DIGEST }, after: { digest: OTHER } });
  const order = h.calls.map((c) => c.argv.join(' '));
  const init = order.indexOf('gh nibfin init --yes');
  // Before: no init has run yet. After: init on the execution sandbox ran, the peer init not.
  deepEqual(g.at, [init, init + 1]);
  equal(order[init + 1], `gh nibfin init -R ${PEER} --yes`);
});

test('nibfin: a failed GHCR reading is recorded as its error and the step still passes', async () => {
  const token = harness({ fetch: async () => new Response(null, { status: 503 }) });
  initPr(token.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(token.repo(PEER), 3, {});
  const t = await token.runStep('nibfin');
  equal(t.status, 'passed', t.reason);
  equal(t.facts?.imageDigest, DIGEST);
  deepEqual(t.facts?.mainAtInit, {
    before: { error: 'GHCR token request returned 503' },
    after: { error: 'GHCR token request returned 503' },
  });

  const g = ghcrMain([DIGEST, 500], () => 0);
  const head = harness({ fetch: g.fetchFn });
  initPr(head.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(head.repo(PEER), 3, {});
  const out = await head.runStep('nibfin');
  equal(out.status, 'passed', out.reason);
  deepEqual(out.facts?.mainAtInit, {
    before: { digest: DIGEST },
    after: { error: 'GHCR HEAD taco3064/nibfin:main returned 500' },
  });
});

test('nibfin: a failed init keeps the reading before it and records none after', async () => {
  const { exec } = fakeExec((argv) =>
    argv[2] === 'init' && argv[3] === '--yes' ? { code: 1, stderr: 'init refused' } : undefined,
  );
  const g = ghcrMain([DIGEST], () => 0);
  const out = await harness({ exec, fetch: g.fetchFn }).runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /gh nibfin init --yes exited 1/);
  deepEqual(out.facts?.mainAtInit, { before: { digest: DIGEST } });
});

test('nibfin: the Linux leg adds four Runners and the Windows leg keeps two', () => {
  deepEqual(RUNNER_COUNT, { linux: 4, macos: 2, windows: 2 });
});

test('nibfin: a failed runner add still records the Runner count it asked for', async () => {
  const { exec } = fakeExec((argv) =>
    argv[2] === 'runner' && argv[3] === 'add' ? { code: 1, stderr: 'no podman machine exists' } : undefined,
  );
  const out = await harness({ exec }).runStep('nibfin');
  equal(out.status, 'failed');
  equal(out.facts?.runnerCount, 4);
});

test('nibfin: more than one open PR after init fails', async () => {
  const h = harness();
  initPr(h.repo(EXEC), 5, { 'a.yml': image(DIGEST) });
  initPr(h.repo(EXEC), 6, { 'b.yml': image(DIGEST) });
  const out = await h.runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /expected exactly one open pull request after init, found 2/);
});

test('nibfin: a missing or conflicting digest fails', async () => {
  const none = harness();
  initPr(none.repo(EXEC), 5, { 'a.yml': 'ghcr.io/taco3064/nibfin:latest\n' });
  initPr(none.repo(PEER), 3, {});
  match((await none.runStep('nibfin')).reason, /pins no ghcr.io\/taco3064\/nibfin@sha256 image/);
  const two = harness();
  initPr(two.repo(EXEC), 5, { 'a.yml': image(DIGEST), 'b.yml': image('sha256:' + 'e'.repeat(64)) });
  initPr(two.repo(PEER), 3, {});
  const out = await two.runStep('nibfin');
  match(out.reason, /conflicting image digests/);
  equal(out.facts?.imageDigest, undefined);
});

test('nibfin: a failed runner add keeps its output in the facts, and teardown still removes Runners', async () => {
  const { exec, calls } = fakeExec((argv) =>
    argv[2] === 'runner' && argv[3] === 'add' ? { code: 1, stderr: 'no podman machine exists' } : undefined,
  );
  const h = harness({ exec });
  const out = await h.runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /gh nibfin runner add claude --count 4 --yes exited 1: no podman machine exists/);
  deepEqual(
    (out.facts?.commands as { code: number }[]).map((c) => c.code),
    [1],
  );
  equal((await h.teardown('nibfin'))?.status, 'passed');
  deepEqual(calls.at(-1)?.argv.slice(2, 4), ['runner', 'remove']);
});

test('nibfin: a failed runner add with progress on stderr and the error on stdout keeps both in the reason (R1.14)', async () => {
  const { exec } = fakeExec((argv) =>
    argv[2] === 'runner' && argv[3] === 'add'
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
    /runner add claude --count 4 --yes exited 1: stderr: pulling image\nstarting podman machine\nstdout: runner_install_failed: configure claude-1: config\.sh: registration token expired$/,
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
  const reason = `provisioning step nibfin failed: gh nibfin init -R taco3064/nibfin-e2e-sandbox-peer --yes exited 1: ${both}`;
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

test('nibfin: teardown passes without runner remove when status lists no claude Runner', async () => {
  const { exec, calls } = fakeExec((argv) =>
    argv[2] === 'status'
      ? { stdout: JSON.stringify({ host: { runners: { runners: [{ provider: 'codex' }] } } }) }
      : undefined,
  );
  const h = harness({ exec });
  initPr(h.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(h.repo(PEER), 3, { 'nibfin-issue.yml': 'on: issues\n' });
  equal((await h.runStep('nibfin')).status, 'passed');
  deepEqual(await h.teardown('nibfin'), { status: 'passed', reason: 'no local Runners left' });
  equal(
    calls.some((c) => c.argv[3] === 'remove'),
    false,
  );
  deepEqual(
    [
      claudeRunnersLeft('{"host":{"runners":{"runners":null}}}'),
      claudeRunnersLeft('not json'),
      claudeRunnersLeft('{"host":{"runners":{"runners":[{"provider":"claude"}]}}}'),
    ],
    [false, undefined, true],
  );
});

test('nibfin: the host state before runner add is a fact', async () => {
  const { exec } = fakeExec((argv) => {
    // The unit-state reads after the provider restart keep the fakes' default (every unit active).
    if (argv[0] === 'systemctl' && argv[2] !== 'show') return { stdout: 'a.service enabled enabled\nb.timer static -\n' };
    if (argv[0] === 'loginctl') return { stdout: 'no\n' };
    return undefined;
  });
  const h = harness({ exec });
  initPr(h.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(h.repo(PEER), 3, { 'nibfin-issue.yml': 'on: issues\n' });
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

test('nibfin: the periodic baseline is part of the host state before runner add; a failed read is kept as an error and runner add still runs', async () => {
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
  initPr(h.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(h.repo(PEER), 3, { 'nibfin-issue.yml': 'on: issues\n' });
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
  initPr(f.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(f.repo(PEER), 3, { 'nibfin-issue.yml': 'on: issues\n' });
  const out2 = await f.runStep('nibfin');
  equal(out2.status, 'passed', out2.reason);
  match(
    String((out2.facts?.hostBefore as { periodic: { error: string } }).periodic.error),
    /the crontab probe printed no single marker/,
  );
  equal(
    failed.calls.some((c) => c.argv.slice(2, 4).join(' ') === 'runner add'),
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

test('nibfin: a slot that cannot be restarted on the scripted provider fails the step before init, naming its unit', async () => {
  const h = harness({
    exec: async (argv) =>
      argv[0] === 'systemctl' && argv[3] === 'nibfin-runner-claude-2.service'
        ? { code: 5, stdout: '', stderr: 'Unit not found' }
        : { code: 0, stdout: '', stderr: '' },
  });
  initPr(h.repo(EXEC), 5, { 'nibfin-issue.yml': image(DIGEST) });
  initPr(h.repo(PEER), 3, { 'nibfin-issue.yml': 'on: issues\n' });
  const out = await h.runStep('nibfin');
  equal(out.status, 'failed');
  match(out.reason, /restarting nibfin-runner-claude-2\.service exited 5: Unit not found/);
  equal(out.facts?.provider, undefined);
  equal(h.repo(EXEC).pulls[0]?.state, 'open');
});

/** A ruleset like init's (Proposal R5.76) requiring the sandbox CI job `test`. */
const checksRuleset = (): FakeRuleset => ({
  id: 40,
  name: 'nibfin-default-branch',
  enforcement: 'active',
  rules: [
    { type: 'pull_request' },
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test', integration_id: 15368 }] } },
  ],
});

/**
 * One init PR on the execution sandbox, the client, and a fake clock whose sleep advances
 * `now` and calls `onSleep` with the number of polls so far, so a test can move the checks.
 */
function mergeHarness(onSleep: (polls: number, repo: ReturnType<typeof cleanRepo>) => void = () => {}) {
  const fake = new FakeGitHub();
  const repo = cleanRepo('public', tree);
  fake.repos.set(EXEC, repo);
  initPr(repo, 5, { 'nibfin-issue.yml': 'on: issues\n' });
  const gh = createGitHub(() => 'tok', fake.fetch);
  const clock = { t: 0, polls: 0 };
  const wait = {
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
      onSleep(++clock.polls, repo);
    },
    signal: new AbortController().signal,
  };
  const run = (status: string, conclusion: string | null, id = 1): FakeCheckRun => ({
    id,
    name: 'test',
    status,
    conclusion,
    app_id: 15368,
  });
  const merges = () => fake.writes.filter((w) => w === `PUT /repos/${EXEC}/pulls/5/merge`).length;
  return { fake, repo, gh, clock, wait, run, merges, pr: () => readInitPr(gh, EXEC) };
}

test('init merge: without required checks the PR merges at once, as before', async () => {
  const h = mergeHarness();
  await mergeInitPr(h.gh, h.wait, EXEC, await h.pr());
  equal(h.merges(), 1);
  equal(h.clock.polls, 0);
  equal(h.fake.reads.some((r) => r.includes('/check-runs')), false);
  equal(h.repo.pulls[0]?.state, 'closed');
});

test('init merge: the peer, whose plan has no rulesets, merges at once', async () => {
  const h = mergeHarness();
  h.repo.rulesets = 'upgrade';
  await mergeInitPr(h.gh, h.wait, EXEC, await h.pr());
  equal(h.merges(), 1);
  equal(h.clock.polls, 0);
});

test('init merge: a required check that is pending holds the merge until it passes', async () => {
  const h = mergeHarness((polls, repo) => {
    if (polls === 1) repo.checkRuns?.set('h5', [{ id: 1, name: 'test', status: 'in_progress', conclusion: null, app_id: 15368 }]);
    if (polls === 3) repo.checkRuns?.set('h5', [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', app_id: 15368 }]);
  });
  h.repo.rulesets = [checksRuleset()];
  h.repo.checkRuns = new Map();
  await mergeInitPr(h.gh, h.wait, EXEC, await h.pr());
  equal(h.merges(), 1);
  equal(h.clock.polls, 3);
  equal(h.clock.t, 3 * CHECK_POLL_MS);
  ok(h.fake.urls.some((u) => u.includes('/commits/h5/check-runs?check_name=test') && u.includes('app_id=15368')));
  equal(h.repo.pulls[0]?.state, 'closed');
});

test('init merge: a failed required check ends the wait at once, naming the check, and nothing is merged', async () => {
  const h = mergeHarness();
  h.repo.rulesets = [checksRuleset()];
  h.repo.checkRuns = new Map([['h5', [h.run('completed', 'success', 1), h.run('completed', 'failure', 2)]]]);
  await rejects(
    mergeInitPr(h.gh, h.wait, EXEC, await h.pr()),
    /^Error: taco3064\/nibfin-e2e-sandbox: init PR #5 was not merged: a required check of ruleset nibfin-default-branch \(40\) failed: test: completed\/failure$/,
  );
  equal(h.merges(), 0);
  equal(h.clock.polls, 0);
});

test('init merge: at the deadline the error names each required check and its state', async () => {
  const h = mergeHarness();
  const ruleset = checksRuleset();
  ruleset.rules?.push({
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'lint' }] },
  });
  h.repo.rulesets = [ruleset];
  h.repo.checkRuns = new Map([['h5', [h.run('queued', null)]]]);
  await rejects(
    mergeInitPr(h.gh, h.wait, EXEC, await h.pr()),
    new RegExp(
      `^Error: taco3064/nibfin-e2e-sandbox: init PR #5 was not merged: timed out after ${DEADLINE.initChecks / 1000} s waiting for required checks of ruleset nibfin-default-branch \\(40\\): test: queued/none; lint: no check run$`,
    ),
  );
  equal(h.merges(), 0);
  equal(h.clock.t >= DEADLINE.initChecks, true);
});

test('init merge: a commit status that passes counts; a 405 after the checks pass is sent again and merges once', async () => {
  const h = mergeHarness();
  h.repo.rulesets = [
    { id: 41, name: 'ci', enforcement: 'active', rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci/x' }] } }] },
  ];
  h.repo.statuses = new Map([['h5', [{ context: 'ci/x', state: 'success' }]]]);
  h.fake.failures.set(`PUT /repos/${EXEC}/pulls/5/merge`, 405);
  const fail = h.fake.failures;
  const sleep = h.wait.sleep;
  h.wait.sleep = async (ms) => {
    await sleep(ms);
    fail.delete(`PUT /repos/${EXEC}/pulls/5/merge`);
  };
  await mergeInitPr(h.gh, h.wait, EXEC, await h.pr());
  equal(h.merges(), 2);
  equal(h.repo.pulls[0]?.state, 'closed');
});

test('init merge: a refused merge names the PR, head, method, GitHub message and the rulesets covering main', async () => {
  const h = mergeHarness();
  h.repo.rulesets = [{ id: 42, name: 'other', enforcement: 'active', rules: [{ type: 'deletion' }] }];
  h.fake.failures.set(`PUT /repos/${EXEC}/pulls/5/merge`, 409);
  await rejects(
    mergeInitPr(h.gh, h.wait, EXEC, await h.pr()),
    /^Error: taco3064\/nibfin-e2e-sandbox: merging init PR #5 \(head h5, method rebase\) was refused: GitHub PUT .*merge returned 409: refused by fake; ruleset "other" \(id 42, enforcement active\): deletion$/,
  );
  equal(h.merges(), 1);
});

test('init merge: an abort during the check wait ends it with the abort reason', async () => {
  const h = mergeHarness();
  h.repo.rulesets = [checksRuleset()];
  const controller = new AbortController();
  h.wait.signal = controller.signal;
  h.wait.sleep = async () => controller.abort(new Error('run aborted'));
  await rejects(mergeInitPr(h.gh, h.wait, EXEC, await h.pr()), /^Error: run aborted$/);
  equal(h.merges(), 0);
});
