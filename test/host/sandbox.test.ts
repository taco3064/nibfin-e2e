import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostContext } from '../../src/host/context.ts';
import { GitHubError, GitHubNoResponse, createGitHub } from '../../src/host/github.ts';
import {
  branchRules,
  commitOnMain,
  createTree,
  describeRulesets,
  ISSUE_GONE_WAIT_MS,
  requiredChecks,
  planHasNoRulesets,
  readTemplate,
  REFUSED_PAUSE_MS,
  RESET_PASSES,
  resetSandbox,
  setVisibility,
  treeSha,
  VISIBILITY_WAIT_MS,
} from '../../src/host/sandbox.ts';
import type { HostServices } from '../../src/host/services.ts';
import { FakeGitHub, cleanRepo, fakeExec } from './fakes.ts';

const template = readTemplate(join(import.meta.dirname, '..', '..', 'sandbox-template'));
const tree = treeSha(template);

function setup(visibility = 'public') {
  const fake = new FakeGitHub();
  fake.repos.set('o/exec', cleanRepo(visibility, tree));
  const github = createGitHub(() => 'tok', fake.fetch);
  // A fake clock: sleep advances now at once, so a wait passes no real time.
  const clock = { t: 0, sleeps: 0 };
  const logs: string[] = [];
  const deps = {
    github,
    template,
    log: (m: string) => void logs.push(m),
    now: () => clock.t,
    sleep: async (ms: number) => void ((clock.t += ms), clock.sleeps++),
  };
  return { fake, repo: fake.repos.get('o/exec') as ReturnType<typeof cleanRepo>, deps, clock, logs };
}

test('treeSha matches git write-tree, including the order of d.txt and d/', () => {
  const files = [
    { path: 'a.txt', content: Buffer.from('a\n') },
    { path: 'd.txt', content: Buffer.from('c\n') },
    { path: 'd/b.txt', content: Buffer.from('b\n') },
  ];
  equal(treeSha(files), '474b715739874d6b8a581c27db9521f6f8cb6189');
  deepEqual(template.map((f) => f.path).includes('.github/workflows/ci.yml'), true);
});

test('an already clean sandbox gets no write and reads back clean', async () => {
  const { fake, deps } = setup();
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(fake.writes, []);
  equal(
    fake.auth.every((a) => a === 'Bearer tok'),
    true,
  );
  equal(
    fake.urls.some((u) => u.includes('tok')),
    false,
  );
});

test('a dirty sandbox is converged: everything deleted, settings fixed, main fast-forwarded to the template', async () => {
  const { fake, repo, deps } = setup();
  Object.assign(repo.settings, {
    visibility: 'private',
    allow_squash_merge: false,
    delete_branch_on_merge: true,
    pull_request_creation_policy: 'all',
  });
  repo.commits.set('c0', { tree: 'old', parents: [] });
  repo.branches.set('nibfin/issue-1', 'c0');
  repo.pulls.push({ number: 2, state: 'open', head: { sha: 'c0' } });
  repo.issues.push({ number: 1, node_id: 'I1' });
  repo.labels.push('scope', 'nibfin-1');
  repo.secrets.push('NIBFIN_GITHUB_TOKEN');
  repo.variables.push('NIBFIN_X');
  repo.keys.push({ id: 7, title: 'hook' });
  repo.runners.push({ id: 9, name: 'old', status: 'offline' });
  repo.rulesets = [{ id: 3, name: 'main' }];
  repo.tags.push('r1-a-cd', 'nested/tag');

  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.tags, []);
  equal(fake.writes.includes('DELETE /repos/o/exec/git/refs/tags/nested/tag'), true);
  equal(repo.settings.visibility, 'public');
  equal(repo.settings.pull_request_creation_policy, 'collaborators_only');
  deepEqual([...repo.branches.keys()], ['main']);
  const head = repo.branches.get('main') as string;
  deepEqual(repo.commits.get(head), { tree, parents: ['c0'] });
  deepEqual(
    [repo.issues, repo.labels, repo.secrets, repo.variables, repo.keys, repo.runners, repo.rulesets],
    [[], [], [], [], [], [], []],
  );
  equal(repo.pulls[0]?.state, 'closed');
  equal(fake.writes.includes('PATCH /repos/o/exec/git/refs/heads/main'), true);
  equal(fake.writes.includes('POST /graphql'), true);
});

test('a private peer whose rules API answers "Upgrade to GitHub Pro" has no rulesets', async () => {
  const { fake, repo, deps } = setup('private');
  repo.rulesets = 'upgrade';
  deepEqual(await resetSandbox(deps, 'o/exec', 'private'), []);
  deepEqual(fake.writes, []);
});

test('only the "Upgrade to GitHub Pro" 403 means a plan without rulesets', () => {
  equal(planHasNoRulesets('Upgrade to GitHub Pro or make this repository public to enable this feature.'), true);
  equal(planHasNoRulesets('Resource not accessible by integration'), false);
  equal(planHasNoRulesets(''), false);
});

test('a public sandbox with branch protection on main is reset before the template commit and reads back clean', async () => {
  const { fake, repo, deps } = setup();
  repo.protection = {
    required_status_checks: { strict: true, contexts: ['x'] },
    required_linear_history: { enabled: true },
  };
  repo.commits.set('c0', { tree: 'old', parents: [] });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(repo.protection, undefined);
  const del = fake.writes.indexOf('DELETE /repos/o/exec/branches/main/protection');
  const commit = fake.writes.indexOf('PATCH /repos/o/exec/git/refs/heads/main');
  equal(del >= 0 && commit > del, true, fake.writes.join(', '));
});

test('a private peer whose branch protection answers "Upgrade to GitHub Pro" gets no write and reads back clean', async () => {
  const { fake, repo, deps } = setup('private');
  repo.rulesets = 'upgrade';
  repo.protection = 'upgrade';
  deepEqual(await resetSandbox(deps, 'o/exec', 'private'), []);
  deepEqual(fake.writes, []);
});

test('a branch protection DELETE that does not stick is reported by the read-back', async () => {
  const { fake, repo, deps } = setup();
  repo.protection = { required_linear_history: { enabled: true } };
  fake.failures.set('DELETE /repos/o/exec/branches/main/protection', 204);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), ['o/exec: branch main has branch protection']);
});

test("any other 403 on branch protection fails with GitHub's message", async () => {
  const { fake, deps } = setup();
  fake.failures.set('GET /repos/o/exec/branches/main/protection', 403);
  await rejects(resetSandbox(deps, 'o/exec', 'public'), /branches\/main\/protection returned 403: refused by fake/);
});

test('a write that does not stick is reported by the read-back', async () => {
  const { fake, repo, deps } = setup();
  repo.labels.push('scope');
  // A settings change other than visibility: a visibility change that does not stick fails
  // the reset in its read-back wait instead (see the visibility tests below).
  repo.settings.allow_squash_merge = false;
  fake.failures.set('DELETE /repos/o/exec/labels/scope', 204);
  fake.failures.set('PATCH /repos/o/exec', 200);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), [
    'o/exec: allow_squash_merge is false, expected true',
    'o/exec: label scope exists',
  ]);
});

test('a GitHub refusal fails with its message', async () => {
  const { fake, repo, deps } = setup();
  repo.keys.push({ id: 1, title: 'k' });
  fake.failures.set('DELETE /repos/o/exec/keys/1', 403);
  await rejects(
    resetSandbox(deps, 'o/exec', 'public'),
    /DELETE \/repos\/o\/exec\/keys\/1 returned 403: refused by fake/,
  );
});

const count = (writes: string[], w: string) => writes.filter((x) => x === w).length;

test('a deleteIssue that applies but loses its response is read again and not sent twice', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  repo.labels.push('scope');
  fake.lost.set('POST /graphql', { applied: true, times: 1 });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual([repo.issues, repo.labels], [[], []]);
  equal(count(fake.writes, 'POST /graphql'), 1);
  equal(count(fake.writes, 'DELETE /repos/o/exec/labels/scope'), 1);
  deepEqual(logs, [
    'o/exec: GitHub POST /graphql got no response: UND_ERR_SOCKET; reading the sandbox again and converging from what it reports (pass 2 of 3)',
  ]);
});

test('a deleteIssue that loses its response without applying is sent again on the next pass', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  fake.lost.set('POST /graphql', { applied: false, times: 1 });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.issues, []);
  equal(count(fake.writes, 'POST /graphql'), 2);
  equal(logs.length, 1);
  match(logs[0] as string, /POST \/graphql got no response: UND_ERR_SOCKET.*\(pass 2 of 3\)/);
});

test('an Issue listing that still shows a deleted Issue reads back clean once its node is gone', async () => {
  const { fake, repo, deps, logs, clock } = setup();
  repo.issues.push({ number: 1140, node_id: 'I1140' }, { number: 1130, node_id: 'I1130' });
  fake.issueListLag.set('o/exec', undefined);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.issues, []);
  equal(count(fake.writes, 'POST /graphql'), 2);
  // Each deleted Issue's node is read once; it is gone on the first read, so nothing waits.
  equal(count(fake.reads, 'POST /graphql'), 2);
  equal(clock.sleeps, 0);
  deepEqual(logs, []);
});

test('a lagging listing in a later pass gets no second deleteIssue, and its confirmed Issue is not counted', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  repo.labels.push('scope');
  fake.issueListLag.set('o/exec', undefined);
  // The label delete loses its response after the Issue was deleted, so pass 2 reads a listing that still shows it.
  fake.lost.set('DELETE /repos/o/exec/labels/scope', { applied: true, times: 1 });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(count(fake.writes, 'POST /graphql'), 1);
  equal(count(fake.reads, 'POST /graphql'), 1);
  equal(logs.length, 1);
  match(logs[0] as string, /labels\/scope got no response: UND_ERR_SOCKET.*\(pass 2 of 3\)/);
});

test('a deleted Issue whose node reads back gone only after a while is waited on and logged', async () => {
  const { fake, repo, deps, logs, clock } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  // deleteIssue reports success but has not applied yet; the Issue is gone 6s later.
  fake.failures.set('POST /graphql', 200);
  fake.failureTimes.set('POST /graphql', 1);
  const sleep = deps.sleep;
  deps.sleep = async (ms: number) => {
    await sleep(ms);
    if (clock.t >= 6000) repo.issues = [];
  };
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(logs, ['o/exec: deleted Issues read back gone by their nodes after waiting 6s']);
});

test('a deleteIssue that reports success but does not apply fails, naming the Issue, its node, what was read and the wait', async () => {
  const { fake, repo, deps, clock } = setup();
  repo.issues.push({ number: 7, node_id: 'I7' });
  fake.failures.set('POST /graphql', 200);
  fake.failureTimes.set('POST /graphql', 1);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), [
    `o/exec: Issue #7 (node I7) was deleted by the reset (deleteIssue reported success), but node(id:) still returned it after 60s of ${ISSUE_GONE_WAIT_MS / 1000}s, and the Issue listing did return it`,
  ]);
  equal(clock.t, ISSUE_GONE_WAIT_MS);
  equal(count(fake.writes, 'POST /graphql'), 1);
});

test('an Issue the reset never deleted still counts, next to a deleted one the lagging listing shows', async () => {
  const { fake, repo, deps } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  fake.issueListLag.set('o/exec', undefined);
  // An Issue that appears after the reset's first read, as a late Nibfin run would create it.
  const inner = deps.github;
  deps.github = {
    ...inner,
    rest: async (...args: Parameters<typeof inner.rest>) => {
      if (args[0] === 'POST' && args[1] === '/graphql' && !repo.issues.some((i) => i.number === 2))
        repo.issues.push({ number: 2, node_id: 'I2' });
      return inner.rest(...args);
    },
  } as typeof inner;
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), ['o/exec: Issue #2 exists']);
});

test('a node read with an unexpected GraphQL error fails the reset, naming the node and the error', async () => {
  const { fake, repo, deps } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  const route = fake.fetch;
  fake.fetch = async (input, init) => {
    if (String(init?.body ?? '').includes('node(id:'))
      return new Response(JSON.stringify({ data: null, errors: [{ type: 'FORBIDDEN', message: 'no access' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    return route(input, init);
  };
  deps.github = createGitHub(() => 'tok', (i, o) => fake.fetch(i, o));
  await rejects(resetSandbox(deps, 'o/exec', 'public'), /node\(id: "I1"\) returned an unexpected answer: FORBIDDEN: no access/);
});

for (const applied of [true, false]) {
  test(`a REST DELETE that loses its response (${applied ? 'applied' : 'not applied'}) converges on the next pass`, async () => {
    const { fake, repo, deps, logs } = setup();
    repo.branches.set('nibfin/issue-1', 'c0');
    repo.labels.push('scope');
    fake.lost.set('DELETE /repos/o/exec/git/refs/heads/nibfin/issue-1', { applied, times: 1 });
    deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
    deepEqual([[...repo.branches.keys()], repo.labels], [['main'], []]);
    equal(count(fake.writes, 'DELETE /repos/o/exec/git/refs/heads/nibfin/issue-1'), applied ? 1 : 2);
    equal(logs.length, 1);
    match(logs[0] as string, /DELETE \/repos\/o\/exec\/git\/refs\/heads\/nibfin\/issue-1 got no response: UND_ERR_SOCKET/);
  });
}

test('a template commit whose main ref PATCH applies but loses its response is not committed again', async () => {
  const { fake, repo, deps } = setup();
  repo.commits.set('c0', { tree: 'old', parents: [] });
  fake.lost.set('PATCH /repos/o/exec/git/refs/heads/main', { applied: true, times: 1 });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(count(fake.writes, 'PATCH /repos/o/exec/git/refs/heads/main'), 1);
  const head = repo.branches.get('main') as string;
  deepEqual(repo.commits.get(head), { tree, parents: ['c0'] });
});

test('a write that gets no response on every pass fails naming the call, its cause and the pass count', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.labels.push('scope');
  fake.lost.set('DELETE /repos/o/exec/labels/scope', { applied: false });
  await rejects(resetSandbox(deps, 'o/exec', 'public'), (e: unknown) => {
    equal(e instanceof GitHubNoResponse, true);
    equal(
      (e as Error).message,
      'o/exec: the reset got no response in each of 3 passes; last: GitHub DELETE /repos/o/exec/labels/scope got no response: UND_ERR_SOCKET',
    );
    const cause = (e as Error).cause;
    equal(cause instanceof GitHubNoResponse, true);
    match(String((cause as Error).message), /UND_ERR_SOCKET/);
    return true;
  });
  equal(count(fake.writes, 'DELETE /repos/o/exec/labels/scope'), 3);
  equal(logs.length, 2);
});

test('a read that gets no response is retried by a new pass', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.labels.push('scope');
  fake.lost.set('GET /repos/o/exec', { applied: false, times: 1 });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.labels, []);
  equal(logs.length, 1);
  match(logs[0] as string, /GET \/repos\/o\/exec got no response: UND_ERR_SOCKET.*\(pass 2 of 3\)/);
});

test('an HTTP error still fails the reset at once, without another pass', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.labels.push('scope');
  fake.failures.set('DELETE /repos/o/exec/labels/scope', 403);
  await rejects(
    resetSandbox(deps, 'o/exec', 'public'),
    /^Error: GitHub DELETE \/repos\/o\/exec\/labels\/scope returned 403: refused by fake$/,
  );
  equal(count(fake.writes, 'DELETE /repos/o/exec/labels/scope'), 1);
  deepEqual(logs, []);
});

// The sandbox is private and the reset makes it public; a branch is left to delete after the change.
function afterVisibilityChange() {
  const t = setup();
  t.repo.settings.visibility = 'private';
  t.repo.branches.set('e2e-hook-digest-1', 'c0');
  return { ...t, branch: 'DELETE /repos/o/exec/git/refs/heads/e2e-hook-digest-1' };
}

test('a write refused with 403 right after a visibility change is converged by the next pass', async () => {
  const { fake, repo, deps, clock, logs, branch } = afterVisibilityChange();
  fake.failures.set(branch, 403);
  fake.failureTimes.set(branch, 1);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(repo.settings.visibility, 'public');
  deepEqual([...repo.branches.keys()], ['main']);
  equal(count(fake.writes, branch), 2);
  // The second pass reads the new visibility and sends no second change.
  equal(count(fake.writes, 'PATCH /repos/o/exec'), 1);
  deepEqual(logs, [
    'o/exec: settings visibility',
    'o/exec: GitHub DELETE /repos/o/exec/git/refs/heads/e2e-hook-digest-1 returned 403: refused by fake after changing visibility from private to public; reading the sandbox again and converging from what it reports (pass 2 of 3)',
  ]);
  deepEqual([clock.sleeps, clock.t], [1, REFUSED_PAUSE_MS]);
});

test('a 403 that persists after a visibility change fails naming the change, the refused call and the passes', async () => {
  const { fake, deps, logs, branch } = afterVisibilityChange();
  fake.failures.set(branch, 403);
  await rejects(resetSandbox(deps, 'o/exec', 'public'), (e: unknown) => {
    equal(
      (e as Error).message,
      'o/exec: the reset changed visibility from private to public in pass 1, and GitHub DELETE /repos/o/exec/git/refs/heads/e2e-hook-digest-1 returned 403: refused by fake in each of the 3 passes since then (3 of 3 passes made); ' +
        "the visibility read back as changed before these calls, so a 403 that keeps coming points to the token's permissions or an account policy rather than the change still settling; " +
        "check the sandbox token's permissions on this repository, then rerun the sandboxes step",
    );
    const cause = (e as Error).cause;
    equal(cause instanceof GitHubError, true);
    equal((cause as GitHubError).status, 403);
    return true;
  });
  equal(count(fake.writes, branch), RESET_PASSES);
  equal(count(fake.writes, 'PATCH /repos/o/exec'), 1);
  equal(logs.filter((l) => l.includes('after changing visibility from private to public')).length, RESET_PASSES - 1);
});

test('a reset waits for a changed visibility to read back before it sends the next write', async () => {
  const { fake, deps, clock, logs, branch } = afterVisibilityChange();
  fake.visibilityLag.set('o/exec', 2);
  // Every wait happens while the settings PATCH is still the last write sent.
  const last: (string | undefined)[] = [];
  const sleep = deps.sleep;
  deps.sleep = async (ms: number) => (last.push(fake.writes.at(-1)), sleep(ms));
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(last, ['PATCH /repos/o/exec', 'PATCH /repos/o/exec']);
  equal(clock.sleeps, 2);
  deepEqual(fake.writes.slice(0, 2), ['PATCH /repos/o/exec', branch]);
  deepEqual(logs, ['o/exec: settings visibility', 'o/exec: visibility read back public after waiting 6s for the change from private']);
});

test('a changed visibility that reads back on the first read logs no wait, even when that read takes time', async () => {
  const { deps, clock, logs } = afterVisibilityChange();
  // The clock moves on every reading of it, as a real request's round trip would.
  deps.now = () => (clock.t += 700);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(clock.sleeps, 0);
  deepEqual(logs, ['o/exec: settings visibility']);
});

test('a visibility that never reads back fails within the wait, naming the change, the last value and the time, with no write after it', async () => {
  const { fake, deps, clock } = afterVisibilityChange();
  fake.visibilityLag.set('o/exec', undefined);
  await rejects(
    resetSandbox(deps, 'o/exec', 'public'),
    new Error(
      `o/exec: the reset changed visibility from private to public in pass 1 of 3, but GitHub still reports private after ${VISIBILITY_WAIT_MS / 1000}s of ${VISIBILITY_WAIT_MS / 1000}s; ` +
        "no write after the change was sent; rerun the sandboxes step, and if this repeats, check the repository's visibility on GitHub",
    ),
  );
  deepEqual(fake.writes, ['PATCH /repos/o/exec']);
  equal(clock.t, VISIBILITY_WAIT_MS);
});

test('setVisibility reads the visibility back', async () => {
  const { fake, repo, deps } = setup();
  await setVisibility(deps.github, 'o/exec', 'private');
  equal(repo.settings.visibility, 'private');
  fake.failures.set('PATCH /repos/o/exec', 200);
  await rejects(setVisibility(deps.github, 'o/exec', 'public'), /reads back private, expected public/);
});

function context(fake: FakeGitHub) {
  const services = {
    github: createGitHub(() => 'tok', fake.fetch),
    exec: fakeExec().exec,
    repoRoot: '/tmp/x',
    sandboxToken: () => 'tok',
  } as unknown as HostServices;
  return createHostContext(services);
}

test('withExecutionVisibility runs fn private and restores public, also after a throw', async () => {
  const fake = new FakeGitHub();
  fake.repos.set('taco3064/nibfin-e2e-sandbox', cleanRepo('public', tree));
  const repo = fake.repos.get('taco3064/nibfin-e2e-sandbox') as ReturnType<typeof cleanRepo>;
  const ctx = context(fake);
  let seen = '';
  equal(await ctx.withExecutionVisibility('private', async () => ((seen = String(repo.settings.visibility)), 42)), 42);
  equal(seen, 'private');
  equal(repo.settings.visibility, 'public');
  await rejects(
    ctx.withExecutionVisibility('private', async () => {
      throw new Error('scenario broke');
    }),
    /scenario broke/,
  );
  equal(repo.settings.visibility, 'public');
});

test('a failed restore fails the scenario and names both causes', async () => {
  const fake = new FakeGitHub();
  fake.repos.set('taco3064/nibfin-e2e-sandbox', cleanRepo('public', tree));
  let calls = 0;
  const original = fake.fetch;
  fake.fetch = async (input, init) => {
    if (init?.method === 'PATCH' && ++calls === 2)
      return new Response(JSON.stringify({ message: 'nope' }), { status: 500 });
    return original(input, init);
  };
  const ctx = context(fake);
  const err = await ctx
    .withExecutionVisibility('private', async () => {
      throw new Error('inner');
    })
    .catch((e: Error) => e);
  match(
    String(err),
    /restoring taco3064\/nibfin-e2e-sandbox to public failed: .*500: nope; the scenario had also failed: inner/,
  );
});

test('a leftover tag that does not delete is reported by the read-back', async () => {
  const { fake, repo, deps } = setup();
  repo.tags.push('r1-a-ci2');
  fake.failures.set('DELETE /repos/o/exec/git/refs/tags/r1-a-ci2', 204);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), ['o/exec: tag r1-a-ci2 exists']);
});

const GITHUB_BUSY = 'Bad request - Runner host-claude-1 is currently running a job and cannot be deleted.';

test('an in-progress run is cancelled before its busy runner is deleted, and the sandbox reads back clean', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.runs.push({ id: 41, name: 'Nibfin', status: 'in_progress' });
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'offline', busy: true });
  fake.onCancel = (r, id) => {
    const run = r.runs.find((x) => x.id === id);
    if (run) run.status = 'completed';
    for (const rn of r.runners) rn.busy = false;
  };
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.runners, []);
  const cancel = fake.writes.indexOf('POST /repos/o/exec/actions/runs/41/cancel');
  const del = fake.writes.indexOf('DELETE /repos/o/exec/actions/runners/61');
  equal(cancel >= 0 && del > cancel, true, fake.writes.join(', '));
  equal(
    fake.writes.some((w) => w.includes('force-cancel')),
    false,
  );
  equal(clock.sleeps, 1);
  deepEqual(logs, [
    'o/exec: cancel requested for workflow run 41 (Nibfin, in_progress)',
    'o/exec: waited 10s for runner(s) host-claude-1 to be released; released',
  ]);
});

test('a runner that stays busy fails within the wait limit, naming the runner, its job, the cancels and the next step', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.runs.push({
    id: 41,
    name: 'Nibfin',
    status: 'in_progress',
    jobs: [
      {
        name: 'route',
        status: 'completed',
        runner_name: 'other',
        html_url: 'https://github.com/o/exec/actions/runs/41/job/1',
      },
      {
        name: 'review',
        status: 'in_progress',
        runner_name: 'host-claude-1',
        html_url: 'https://github.com/o/exec/actions/runs/41/job/2',
      },
    ],
  });
  repo.runners.push(
    { id: 61, name: 'host-claude-1', status: 'offline', busy: true },
    { id: 62, name: 'idle', status: 'offline', busy: false },
  );
  const err = (await resetSandbox(deps, 'o/exec', 'public').catch((e: unknown) => e)) as Error;
  equal(err instanceof Error, true);
  const m = err.message;
  match(m, /o\/exec: runner registration host-claude-1 \(id 61\) could not be deleted/);
  equal(m.includes(`GitHub DELETE /repos/o/exec/actions/runners/61 returned 422: ${GITHUB_BUSY}`), true, m);
  match(
    m,
    /held by job "review" \(https:\/\/github\.com\/o\/exec\/actions\/runs\/41\/job\/2\) of workflow run 41 \(Nibfin\)/,
  );
  match(m, /last listed status offline, busy true; 1 delete attempt\(s\), first at 360s, last at 360s; cancel/);
  match(m, /cancel requested for runs 41; force-cancel for 41/);
  match(m, /waited 360s of 360s/);
  match(
    m,
    /the runner must finish its job, or its job must be cancelled or the runner released on GitHub, before the sandboxes can be reset; then rerun the sandboxes step/,
  );
  match(String((err.cause as Error).message), /returned 422: Bad request - Runner host-claude-1/);
  equal((err.cause as { status?: number }).status, 422);
  // The idle registration is still deleted; the busy one is kept.
  deepEqual(
    repo.runners.map((r) => r.id),
    [61],
  );
  equal(clock.t <= 360_000 + 10_000, true);
  equal(fake.writes.filter((w) => w === 'POST /repos/o/exec/actions/runs/41/force-cancel').length, 1);
  deepEqual(logs, [
    'o/exec: cancel requested for workflow run 41 (Nibfin, in_progress)',
    'o/exec: force-cancel requested for workflow run 41 (Nibfin, in_progress)',
    'o/exec: waited 360s for runner(s) host-claude-1 to be released; still busy: host-claude-1',
  ]);
});

test('a busy runner released at 60s gets no force-cancel for a cancelled run still completing', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.runs.push({ id: 41, name: 'Nibfin', status: 'in_progress' });
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'offline', busy: true });
  // The run stays unfinished throughout; the runner is released once 60s have passed.
  const sleep = deps.sleep;
  deps.sleep = async (ms: number) => {
    await sleep?.(ms);
    if (clock.t >= 60_000) for (const rn of repo.runners) rn.busy = false;
  };
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.runners, []);
  equal(clock.t, 60_000);
  equal(
    fake.writes.some((w) => w.includes('force-cancel')),
    false,
    fake.writes.join(', '),
  );
  deepEqual(logs.slice(0, 2), [
    'o/exec: cancel requested for workflow run 41 (Nibfin, in_progress)',
    'o/exec: waited 60s for runner(s) host-claude-1 to be released; released',
  ]);
});

test('a runner refused with no in-progress job of the repository says so', async () => {
  const { repo, deps } = setup();
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'offline', busy: true });
  await rejects(
    resetSandbox(deps, 'o/exec', 'public'),
    /no in-progress job of this repository names it; last listed status offline, busy true; 1 delete attempt\(s\), first at 360s, last at 360s; cancel requested for runs none; force-cancel for none; waited 360s/,
  );
});

test('an idle runner whose delete GitHub refuses as running a job is retried until GitHub accepts it', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'offline', busy: false });
  let refusals = 3;
  fake.refuseRunnerDelete = () => refusals-- > 0;
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(repo.runners, []);
  equal(fake.writes.filter((w) => w === 'DELETE /repos/o/exec/actions/runners/61').length, 4);
  equal(clock.sleeps, 3);
  equal(clock.t <= 360_000, true);
  deepEqual(logs, [
    'o/exec: delete of runner(s) host-claude-1 still refused as running a job; retry 1 after 10s of 360s',
    'o/exec: delete of runner(s) host-claude-1 still refused as running a job; retry 2 after 20s of 360s',
    'o/exec: delete of runner(s) host-claude-1 still refused as running a job; retry 3 after 30s of 360s',
    'o/exec: runner registration host-claude-1 (id 61) deleted after 4 attempts (30s)',
  ]);
});

test('an idle runner GitHub refuses as running a job for the whole wait fails within it, naming its listed state and attempts', async () => {
  const { fake, repo, deps, clock } = setup();
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'offline', busy: false });
  fake.refuseRunnerDelete = () => true;
  const err = (await resetSandbox(deps, 'o/exec', 'public').catch((e: unknown) => e)) as Error;
  equal(err instanceof Error, true);
  const m = err.message;
  equal(clock.t <= 360_000, true, String(clock.t));
  equal(
    m.includes(
      `o/exec: runner registration host-claude-1 (id 61) could not be deleted: GitHub DELETE /repos/o/exec/actions/runners/61 returned 422: ${GITHUB_BUSY}; no in-progress job of this repository names it; last listed status offline, busy false; 37 delete attempt(s), first at 0s, last at 360s; cancel requested for runs none; force-cancel for none; waited 360s of 360s; the runner must finish its job`,
    ),
    true,
    m,
  );
  match(m, /then rerun the sandboxes step$/);
  equal((err.cause as { status?: number }).status, 422);
  equal(fake.writes.filter((w) => w === 'DELETE /repos/o/exec/actions/runners/61').length, 37);
});

test('the busy wait and the refusal wait share one bound', async () => {
  const { fake, repo, deps, clock } = setup();
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'online', busy: true });
  let polls = 0;
  const sleep = deps.sleep;
  deps.sleep = async (ms: number) => {
    await sleep(ms);
    // GitHub lists the runner idle after 100s but keeps refusing its delete.
    if (++polls === 10) for (const rn of repo.runners) rn.busy = false;
  };
  fake.refuseRunnerDelete = () => true;
  const err = (await resetSandbox(deps, 'o/exec', 'public').catch((e: unknown) => e)) as Error;
  equal(clock.t, 360_000);
  match(err.message, /last listed status online, busy false; 27 delete attempt\(s\), first at 100s, last at 360s/);
  match(err.message, /waited 360s of 360s/);
});

test('a runner delete refused with another 422 fails at once, without waiting or retrying', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.runners.push({ id: 61, name: 'host-claude-1', status: 'offline', busy: false });
  fake.failures.set('DELETE /repos/o/exec/actions/runners/61', 422);
  const err = (await resetSandbox(deps, 'o/exec', 'public').catch((e: unknown) => e)) as Error;
  equal(
    err.message,
    'o/exec: runner registration host-claude-1 (id 61) could not be deleted: GitHub DELETE /repos/o/exec/actions/runners/61 returned 422: refused by fake; no in-progress job of this repository names it; cancel requested for runs none; force-cancel for none; waited 0s of 360s; the runner must finish its job, or its job must be cancelled or the runner released on GitHub, before the sandboxes can be reset; then rerun the sandboxes step',
  );
  equal((err.cause as { status?: number }).status, 422);
  equal(clock.sleeps, 0);
  equal(fake.writes.filter((w) => w === 'DELETE /repos/o/exec/actions/runners/61').length, 1);
  deepEqual(logs, []);
});

test('completed runs are not cancelled and an idle runner is deleted without waiting', async () => {
  const { fake, repo, deps, clock } = setup();
  repo.runs.push({ id: 40, name: 'Nibfin', status: 'completed' });
  repo.runners.push({ id: 9, name: 'idle', status: 'offline', busy: false });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(fake.writes, ['DELETE /repos/o/exec/actions/runners/9']);
  equal(clock.sleeps, 0);
});

test('a run that finished before its cancel arrives (409) is accepted and logged', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.runs.push({ id: 42, name: 'Nibfin', status: 'queued' });
  fake.failures.set('POST /repos/o/exec/actions/runs/42/cancel', 409);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(logs, [
    'o/exec: cancel requested for workflow run 42 (Nibfin, queued); GitHub answered 409: refused by fake',
  ]);
});

/** A retrying client whose fetch answers each `METHOD path` from its own queue of statuses (then 201). */
function gitData(answers: Record<string, number[]>) {
  const calls: string[] = [];
  const lines: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const key = `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`;
    calls.push(key);
    const status = answers[key]?.shift() ?? 201;
    const body = status >= 400 ? { message: 'Server Error' } : { sha: key.includes('trees') ? 'tree1' : 'commit1' };
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example', undefined, {
    log: (l) => void lines.push(l),
    sleep: async () => {},
  });
  return { gh, calls, lines };
}

test('createTree and commitOnMain send their tree and commit POSTs again after one 502', async () => {
  const { gh, calls, lines } = gitData({
    'POST /repos/o/exec/git/trees': [502],
    'POST /repos/o/exec/git/commits': [502],
  });
  equal(await createTree(gh, 'o/exec', [{ path: 'a', mode: '100644', content: 'a' }]), 'tree1');
  equal(await commitOnMain(gh, 'o/exec', 'tree1', 'p', 'm'), 'commit1');
  deepEqual(calls, [
    'POST /repos/o/exec/git/trees',
    'POST /repos/o/exec/git/trees',
    'POST /repos/o/exec/git/commits',
    'POST /repos/o/exec/git/commits',
    'PATCH /repos/o/exec/git/refs/heads/main',
  ]);
  equal(lines.length, 2);
});

test("commitOnMain's ref PATCH that gets a 502 is not sent again", async () => {
  const { gh, calls } = gitData({ 'PATCH /repos/o/exec/git/refs/heads/main': [502, 502] });
  await rejects(
    commitOnMain(gh, 'o/exec', 'tree1', 'p', 'm'),
    /^Error: GitHub PATCH \/repos\/o\/exec\/git\/refs\/heads\/main returned 502: Server Error$/,
  );
  deepEqual(calls, ['POST /repos/o/exec/git/commits', 'PATCH /repos/o/exec/git/refs/heads/main']);
});

test('branchRules follows the pages until one has fewer than 100 rules', async () => {
  const fake = new FakeGitHub();
  const repo = cleanRepo('public', tree);
  repo.rulesets = [
    { id: 1, name: 'many', enforcement: 'active', rules: Array.from({ length: 150 }, (_, i) => ({ type: `r${i}` })) },
    { id: 2, name: 'off', enforcement: 'disabled', rules: [{ type: 'deletion' }] },
  ];
  fake.repos.set('o/exec', repo);
  const rules = await branchRules(createGitHub(() => 'tok', fake.fetch), 'o/exec');
  equal(rules.length, 150);
  deepEqual(rules[149], { type: 'r149', ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'o/exec' });
  deepEqual(
    fake.urls.filter((u) => u.includes('/rules/branches/main')).map((u) => new URL(u).search),
    ['?per_page=100&page=1', '?per_page=100&page=2'],
  );
});

test('branchRules returns none on the "Upgrade to GitHub Pro" 403 (R3.55) and throws on any other 403', async () => {
  const fake = new FakeGitHub();
  const repo = cleanRepo('private', tree);
  repo.rulesets = 'upgrade';
  fake.repos.set('o/peer', repo);
  deepEqual(await branchRules(createGitHub(() => 'tok', fake.fetch), 'o/peer'), []);
  const denied = createGitHub(
    () => 'tok',
    async () => new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), { status: 403 }),
  );
  await rejects(
    branchRules(denied, 'o/peer'),
    /^Error: GitHub GET \/repos\/o\/peer\/rules\/branches\/main returned 403: Resource not accessible by personal access token$/,
  );
  const odd = createGitHub(() => 'tok', async () => new Response('{}'));
  await rejects(branchRules(odd, 'o/peer'), /rules\/branches\/main: expected a list/);
});

test('requiredChecks lists each required context once with its ruleset; describeRulesets names each ruleset', () => {
  const rules = [
    { type: 'pull_request', ruleset_id: 1 },
    {
      type: 'required_status_checks',
      ruleset_id: 1,
      parameters: { required_status_checks: [{ context: 'test', integration_id: 15368 }, { context: 'lint' }] },
    },
    { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'lint' }] } },
  ];
  deepEqual(requiredChecks(rules), [
    { context: 'test', integration_id: 15368, ruleset_id: 1 },
    { context: 'lint', ruleset_id: 1 },
  ]);
  deepEqual(requiredChecks([{ type: 'deletion', ruleset_id: 1 }]), []);
  equal(
    describeRulesets(rules, [{ id: 1, name: 'init', enforcement: 'active' }]),
    'ruleset "init" (id 1, enforcement active): pull_request, required_status_checks; ruleset "name unread" (id 2, enforcement unread): required_status_checks',
  );
  equal(describeRulesets([], []), 'no ruleset covers main');
});

test('createTree sends sha null for a deletion entry only; files and symlinks keep their content', async () => {
  const bodies: unknown[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ sha: 'tree1' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };
  const gh = createGitHub(() => 'tok', fetchFn, 'https://api.example');
  equal(
    await createTree(
      gh,
      'o/exec',
      [
        { path: 'a', mode: '100644', content: 'A' },
        { path: 'l', mode: '120000', content: 'a' },
        { path: '.github/workflows/ci.yml', delete: true },
      ],
      'base',
    ),
    'tree1',
  );
  deepEqual(bodies, [
    {
      base_tree: 'base',
      tree: [
        { path: 'a', mode: '100644', type: 'blob', content: 'A' },
        { path: 'l', mode: '120000', type: 'blob', content: 'a' },
        { path: '.github/workflows/ci.yml', mode: '100644', type: 'blob', sha: null },
      ],
    },
  ]);
});
