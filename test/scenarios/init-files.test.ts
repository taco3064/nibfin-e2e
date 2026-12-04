// init-files over the fake GitHub: what each init run leaves is judged, removed and read back on its own.
import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { addedRefs, removeAdded, repoRefs } from '../../scenarios/lib/github.ts';
import { OLD_WORKFLOWS } from '../../scenarios/lib/init.ts';
import { cleanupPullProblems, initFiles, oldWorkflow } from '../../scenarios/management/init-files.ts';
import type { PullRead } from '../../scenarios/management/init-files.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { BASE_TREE, EXEC, PEER, mainFiles, setup } from './kit.ts';
import { ctxFor } from './sim.ts';

type Harness = ReturnType<typeof setup>;

/** Opens a pull request from a new branch, as init's cleanup does. */
function openPull(h: Harness, repo: string, number: number, files: string[] = [], branch = `cleanup-${number}`) {
  const r = h.repo(repo);
  r.branches.set(branch, 'c0');
  r.pulls.push({
    number,
    state: 'open',
    head: { sha: `h${number}`, ref: branch },
    base: { ref: 'main' },
    commits: [`h${number}`],
    files: files.map((filename) => ({ filename, status: 'removed', content: '' })),
  });
}

/** What init does on each sandbox: a pull request that deletes the old files on main, when there are any. */
function correctInit(h: Harness, repo: string): Partial<ExecResult> {
  const old = OLD_WORKFLOWS.filter((f) => mainFiles(h, repo)?.has(f));
  if (old.length) openPull(h, repo, 40 + h.repo(repo).pulls.filter((p) => p.number >= 40).length, old);
  return { stdout: 'init done' };
}

/** A run over clean sandboxes; `init` answers each `gh nibfin init`, with how many ran before it. */
function harness(init: (h: Harness, repo: string, n: number) => Partial<ExecResult> = correctInit) {
  let runs = 0;
  const h: Harness = setup({
    respond: (argv) =>
      argv.slice(0, 3).join(' ') === 'gh nibfin init' ? init(h, argv.includes(PEER) ? PEER : EXEC, runs++) : undefined,
  });
  h.fake.trees.get(BASE_TREE)?.delete('.github/workflows/nibfin-issue.yml');
  // An earlier pull request and branch, which nothing here may touch.
  for (const repo of [EXEC, PEER]) openPull(h, repo, 3, [], 'earlier');
  const nibfin = { ...h.kit.facts('nibfin'), commands: [], hostBefore: {} };
  const ctx = { ...ctxFor({ nibfin }), github: h.kit.github };
  const run = async () => initFiles(() => h.kit).run(ctx);
  const clean = (repo: string) => {
    const r = h.repo(repo);
    equal(r.commits.get(r.branches.get('main') ?? '')?.tree, BASE_TREE, `${repo} main`);
    deepEqual([...r.branches.keys()], ['main', 'earlier']);
    deepEqual(r.pulls.filter((p) => p.state === 'open').map((p) => p.number), [3]);
  };
  return { h, run, clean, runs: () => runs };
}
const reasonOf = (o: unknown) => (o as { status: string; reason: string }).reason;
const statusOf = (o: unknown) => (o as { status: string }).status;

test('init-files passes when init writes nothing and then proposes exactly the deletion of the old files', async () => {
  const t = harness();
  const out = await t.run();
  equal(statusOf(out), 'passed', reasonOf(out));
  equal(t.runs(), 3);
  t.clean(EXEC);
  t.clean(PEER);
});

test('init-files names another nibfin-host image under R5.7 and still judges init', async () => {
  const t = harness();
  t.h.nibfin.image = 'ghcr.io/taco3064/nibfin@sha256:' + 'e'.repeat(64);
  match(reasonOf(await t.run()), /^R5\.7: nibfin-host runs the image \S+@sha256:e+, expected \S+@sha256:d+; [^;]*$/);
  equal(t.runs(), 3);
});

for (const repo of [EXEC, PEER])
  test(`init-files reports a pull request a clean init opens on ${repo} under R5.4, removes it and judges R5.37 on its own`, async () => {
    const at = repo === EXEC ? 0 : 1;
    const t = harness((h, r, n) => {
      if (n === at) openPull(h, r, 30);
      return n === at ? { stdout: 'surprise' } : correctInit(h, r);
    });
    const reason = reasonOf(await t.run());
    match(reason, new RegExp(`R5\\.4: gh nibfin init .*on ${repo} opened pull request #30; .*surprise`));
    match(reason, /created the branch cleanup-30/);
    equal(reason.includes('R5.37'), false);
    equal(t.runs(), 3);
    t.clean(EXEC);
    t.clean(PEER);
  });

test('init-files reports a moved main, a new branch and a failed init under R5.4 and restores the sandbox', async () => {
  const t = harness((h, r, n) => {
    if (n !== 0) return correctInit(h, r);
    const repo = h.repo(r);
    h.fake.trees.set('wrote', new Map([['x', { mode: '100644', content: 'x' }]]));
    repo.commits.set('bad', { tree: 'wrote', parents: ['c0'] });
    repo.branches.set('main', 'bad');
    repo.branches.set('nibfin/extra', 'c0');
    return { code: 3, stderr: 'boom: cause' };
  });
  const reason = reasonOf(await t.run());
  match(reason, /moved main from c0 to bad/);
  match(reason, /created the branch nibfin\/extra/);
  match(reason, /gh nibfin init --yes on o\/exec exited 3: boom: cause/);
  equal(reason.includes('R5.37'), false);
  t.clean(EXEC);
});

test('init-files names an old file already on main under R5.4', async () => {
  const t = harness();
  const old = OLD_WORKFLOWS[0] as string;
  const repo = t.h.repo(EXEC);
  const files = new Map([...(t.h.fake.trees.get(BASE_TREE) ?? []), [old, { mode: '100644', content: 'on: push\n' }]]);
  t.h.fake.trees.set('with-old', files);
  repo.commits.set('c-old', { tree: 'with-old', parents: ['c0'] });
  repo.branches.set('main', 'c-old');
  const reason = reasonOf(await t.run());
  match(reason, /^R5\.4: o\/exec: main has the Nibfin files \.github\/workflows\/nibfin-issue\.yml/);
  equal(reason.includes('R5.37:'), false);
  t.clean(EXEC);
});

test('an init that fails after creating its branch or pull request fails R5.37 with its output and leaves nothing', async () => {
  for (const withPull of [false, true]) {
    const t = harness((h, r, n) => {
      if (n < 2) return correctInit(h, r);
      if (withPull) openPull(h, r, 41, OLD_WORKFLOWS.slice(1));
      else h.repo(r).branches.set('cleanup-41', 'c0');
      return { code: 1, stderr: 'scope_missing: workflow' };
    });
    const reason = reasonOf(await t.run());
    match(reason, /R5\.37: .* exited 1: scope_missing: workflow/);
    match(reason, withPull ? /pull request #41 does not delete \S+nibfin-issue\.yml/ : /init opened no pull request.*scope_missing/);
    t.clean(EXEC);
  }
});

test('an init that deletes the old files on main itself fails R5.37', async () => {
  const t = harness((h, r, n) => {
    if (n === 2) {
      h.repo(r).commits.set('direct', { tree: BASE_TREE, parents: [] });
      h.repo(r).branches.set('main', 'direct');
    }
    return {};
  });
  match(reasonOf(await t.run()), /R5\.37: .* moved main from \S+ to direct; init must only propose/);
  t.clean(EXEC);
});

test('a cleanup that does not stick ends the scenario naming what is left and the problems so far', async () => {
  const first = harness((h, r, n) => {
    if (n === 0) openPull(h, r, 30);
    return correctInit(h, r);
  });
  first.h.fake.failures.set(`PATCH /repos/${EXEC}/pulls/30`, 403);
  await rejects(first.run, (e: Error) => {
    match(e.message, /^cleaning up o\/exec after gh nibfin init --yes did not stick: o\/exec: pull request #30 is still open \(GitHub PATCH \S+ returned 403: refused by fake\)/);
    match(e.message, /recorded before: R5\.4: .*opened pull request #30/);
    return true;
  });
  // Neither the peer's init nor the one with old files ran.
  equal(first.runs(), 1);

  const last = harness((h, r, n) => {
    if (n === 1) openPull(h, r, 30);
    return correctInit(h, r);
  });
  last.h.fake.failures.set(`DELETE /repos/${EXEC}/git/refs/heads/cleanup-40`, 403);
  await rejects(last.run, /branch cleanup-40 still exists \(.*403.*recorded before: R5\.4: .* on o\/peer opened pull request #30/);
  equal(last.runs(), 3);
  // main was restored although the branch was not removed.
  equal(last.h.repo(EXEC).commits.get(last.h.repo(EXEC).branches.get('main') ?? '')?.tree, BASE_TREE);
});

const good = (over: Partial<PullRead> = {}): PullRead => ({
  number: 5,
  base: 'main',
  commits: 1,
  files: OLD_WORKFLOWS.map((filename) => ({ filename, status: 'removed' })),
  ...over,
});
const problems = (...pulls: PullRead[]) => cleanupPullProblems(pulls, OLD_WORKFLOWS);

test('the cleanup pull request deletes exactly the old files in one commit on main', () => {
  deepEqual(problems(good()), []);
  deepEqual(problems(), ['init opened no pull request, expected exactly one that deletes the old workflow files']);
  match(problems(good(), good({ number: 6 })).join(), /^init opened 2 pull requests \(#5, #6\), expected exactly one/);
  deepEqual(problems(good({ files: good().files.slice(1) })), [`pull request #5 does not delete ${OLD_WORKFLOWS[0]}`]);
  deepEqual(problems(good({ files: [...good().files, { filename: 'x', status: 'added' }] })), ['pull request #5 also changes x (added)']);
  const modified = good().files.map((f, i) => (i ? f : { ...f, status: 'modified' }));
  deepEqual(problems(good({ files: modified })), [`pull request #5 has ${OLD_WORKFLOWS[0]} as modified, expected removed`]);
  deepEqual(problems(good({ commits: 2 })), ['pull request #5 has 2 commits, expected one']);
  deepEqual(problems(good({ base: 'dev' })), ['pull request #5 is based on dev, expected main']);
});

test('the seeded old workflows start from nothing but a manual dispatch or a caller', () => {
  const on = (f: string) => /^on: (.*)$/m.exec(oldWorkflow(f))?.[1];
  deepEqual(OLD_WORKFLOWS.map(on), ['workflow_dispatch', 'workflow_dispatch', 'workflow_call', 'workflow_dispatch']);
  for (const f of OLD_WORKFLOWS) equal(/permissions|secrets|uses:/.test(oldWorkflow(f)), false);
});

test('removeAdded removes only what was added, and only the read afterwards decides', async () => {
  const h = setup();
  const gh = h.kit.github;
  openPull(h, EXEC, 3, [], 'earlier');
  const before = await repoRefs(gh, EXEC);
  deepEqual(await removeAdded(gh, EXEC, before), []);
  deepEqual(h.fake.writes, []);

  openPull(h, EXEC, 7, [], 'nibfin/added');
  deepEqual(addedRefs(before, await repoRefs(gh, EXEC)), { pulls: [7], branches: ['nibfin/added'] });
  deepEqual(await removeAdded(gh, EXEC, before), []);
  deepEqual(h.fake.writes, [`PATCH /repos/${EXEC}/pulls/7`, `DELETE /repos/${EXEC}/git/refs/heads/nibfin/added`]);
  deepEqual([...h.repo(EXEC).branches.keys()], ['main', 'earlier']);

  // A pull request whose branch is already gone: no delete is sent.
  h.fake.writes = [];
  openPull(h, EXEC, 8, [], 'gone');
  h.repo(EXEC).branches.delete('gone');
  deepEqual(await removeAdded(gh, EXEC, before), []);
  deepEqual(h.fake.writes, [`PATCH /repos/${EXEC}/pulls/8`]);

  // main is never deleted, even when the snapshot lacks it.
  h.fake.writes = [];
  deepEqual(await removeAdded(gh, EXEC, { ...before, branches: ['earlier'] }), []);
  deepEqual(h.fake.writes, []);
});

test('removeAdded ignores the error of a delete that reads back gone and keeps the error of one that does not', async () => {
  const h = setup();
  const before = await repoRefs(h.kit.github, EXEC);
  const path = `DELETE /repos/${EXEC}/git/refs/heads/b`;
  h.repo(EXEC).branches.set('b', 'c0');
  h.fake.lost.set(path, { applied: true });
  deepEqual(await removeAdded(h.kit.github, EXEC, before), []);

  h.fake.lost.clear();
  h.repo(EXEC).branches.set('b', 'c0');
  h.repo(EXEC).branches.set('c', 'c0');
  h.fake.failures.set(path, 422);
  deepEqual(await removeAdded(h.kit.github, EXEC, before), [
    `${EXEC}: branch b still exists (GitHub ${path} returned 422: refused by fake)`,
  ]);
  equal(h.repo(EXEC).branches.has('c'), false);
});
