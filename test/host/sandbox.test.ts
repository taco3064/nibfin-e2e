import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { GitHubError, GitHubNoResponse, createGitHub } from '../../src/host/github.ts';
import {
  branchRules,
  commitOnMain,
  createTree,
  describeRulesets,
  ISSUE_GONE_WAIT_MS,
  planHasNoRulesets,
  readTemplate,
  REFUSED_PAUSE_MS,
  RESET_PASSES,
  resetSandbox,
  SETTINGS_WAIT_MS,
  treeSha,
  VISIBILITY_WAIT_MS,
} from '../../src/host/sandbox.ts';
import { FakeGitHub, cleanRepo } from './fakes.ts';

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
    [repo.issues, repo.labels, repo.secrets, repo.variables, repo.keys, repo.rulesets],
    [[], [], [], [], [], []],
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
  const out = await resetSandbox(deps, 'o/exec', 'public');
  equal(out.length, 2);
  match(out[0] ?? '', /^o\/exec: allow_squash_merge is false, expected true; writes: pass 1 at 0s sent true, the answer showed absent; pass 2 at 30s /);
  match(out[0] ?? '', /the answer did not include it/);
  equal(out[1], 'o/exec: label scope exists');
});

test('a settings write whose first reads are stale is read again until it shows, with no second write', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.settings.allow_merge_commit = false;
  repo.settings.allow_squash_merge = false;
  fake.settingsLag.set('o/exec', 3);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(count(fake.writes, 'PATCH /repos/o/exec'), 1);
  equal(clock.sleeps, 3);
  deepEqual(logs, [
    'o/exec: settings allow_merge_commit, allow_squash_merge',
    'o/exec: settings allow_merge_commit, allow_squash_merge read back after waiting 9s',
  ]);
});

test('a settings PATCH that GitHub ignores is sent again, with only the settings that still differ', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.settings.allow_merge_commit = false;
  repo.settings.allow_squash_merge = false;
  fake.ignoredPatches.set('o/exec', 1);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(count(fake.writes, 'PATCH /repos/o/exec'), 2);
  equal(logs.some((l) => l.includes('still read back old values') && l.includes('(pass 2 of 3)')), true);
});

test('a setting that reads back correctly is not written again while another one is', async () => {
  const { fake, repo, deps } = setup();
  repo.settings.allow_merge_commit = false;
  repo.settings.allow_squash_merge = false;
  // The first PATCH applies only allow_merge_commit.
  const patched: Record<string, unknown>[] = [];
  const inner = fake.fetch;
  const wrapped: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'PATCH' && url.pathname === '/repos/o/exec') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      patched.push(body);
      if (patched.length === 1) {
        const rest = { ...body };
        delete rest.allow_squash_merge;
        return inner(input, { ...init, body: JSON.stringify(rest) });
      }
    }
    return inner(input, init);
  };
  deps.github = createGitHub(() => 'tok', wrapped);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(patched, [{ allow_merge_commit: true, allow_squash_merge: true }, { allow_squash_merge: true }]);
});

test('settings that never read back fail naming the writes, the answers, the reads with times and that GitHub ignored the write', async () => {
  const { fake, repo, deps } = setup();
  repo.settings.allow_squash_merge = false;
  fake.ignoredPatches.set('o/exec', undefined);
  const out = await resetSandbox(deps, 'o/exec', 'public');
  equal(out.length, 1);
  match(out[0] ?? '', /^o\/exec: allow_squash_merge is false, expected true; writes: pass 1 at 0s sent true, the answer showed false; pass 2 at /);
  match(out[0] ?? '', /pass 3 at 60s sent true, the answer showed false; later reads: 0s false, 3s false, /);
  match(out[0] ?? '', /GitHub ignored the write \(its answer kept the old value\)$/);
  equal(count(fake.writes, 'PATCH /repos/o/exec'), RESET_PASSES);
  equal(SETTINGS_WAIT_MS, 30_000);
});

test('settings whose answers show the new value but whose reads never do are reported as stale reads', async () => {
  const { fake, repo, deps } = setup();
  repo.settings.allow_squash_merge = false;
  fake.settingsLag.set('o/exec', undefined);
  const out = await resetSandbox(deps, 'o/exec', 'public');
  equal(out.length, 1);
  match(out[0] ?? '', /sent true, the answer showed true; /);
  match(out[0] ?? '', /the reads were stale \(the answer showed the new value, later reads did not\)$/);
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
        'check that E2E_OWNER_TOKEN has the scope repo (and workflow for files under .github/workflows) and admin access to this repository, then rerun the sandboxes step',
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

test('a leftover tag that does not delete is reported by the read-back', async () => {
  const { fake, repo, deps } = setup();
  repo.tags.push('r1-a-ci2');
  fake.failures.set('DELETE /repos/o/exec/git/refs/tags/r1-a-ci2', 204);
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), ['o/exec: tag r1-a-ci2 exists']);
});

test('unfinished workflow runs get one plain cancel and no wait; completed runs get none', async () => {
  const { fake, repo, deps, clock, logs } = setup();
  repo.runs.push({ id: 40, name: 'CI', status: 'completed' }, { id: 41, name: 'CI', status: 'in_progress' });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  deepEqual(fake.writes, ['POST /repos/o/exec/actions/runs/41/cancel']);
  equal(clock.sleeps, 0);
  deepEqual(logs, ['o/exec: cancel requested for workflow run 41 (CI, in_progress)']);
});

test('the reset calls only the repository APIs: no runner registration, App installation or Worker', async () => {
  const { fake, repo, deps } = setup();
  repo.runners.push({ id: 9, name: 'left-behind', status: 'offline' });
  repo.labels.push('scope');
  repo.issues.push({ number: 1, node_id: 'I1' });
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(repo.runners.length, 1);
  equal([...fake.reads, ...fake.writes].some((x) => x.includes('/actions/runners')), false);
  deepEqual(fake.urls.filter((u) => !/^https:\/\/api\.github\.com\/(repos\/o\/exec(\/|$|\?)|graphql$)/.test(u)), []);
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

test('describeRulesets names each ruleset', () => {
  const rules = [
    { type: 'pull_request', ruleset_id: 1 },
    {
      type: 'required_status_checks',
      ruleset_id: 1,
      parameters: { required_status_checks: [{ context: 'test', integration_id: 15368 }, { context: 'lint' }] },
    },
    { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'lint' }] } },
  ];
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

const SERVER_ERROR =
  'Something went wrong while executing your query on 2026-12-21T23:37:46Z. Please include `5C10:99459:442C889:C40831B:6B29B849` when reporting this issue.';

/**
 * Wraps the fake so each deleteIssue mutation is answered by `answer(n, route)`, n counting the
 * mutations from 1; `route` applies it on the fake. Node queries go to the fake unchanged
 * unless `afterNodeRead` is given.
 */
function mutationAnswers(
  fake: FakeGitHub,
  deps: ReturnType<typeof setup>['deps'],
  answer: (n: number, apply: () => Promise<Response>) => Promise<Response>,
  afterNodeRead?: (n: number) => void,
): { mutations: () => number } {
  const route = fake.fetch;
  let mutations = 0;
  let nodeReads = 0;
  fake.fetch = async (input, init) => {
    const body = String(init?.body ?? '');
    if (/"query":"\s*mutation\b/.test(body)) return answer(++mutations, () => route(input, init));
    const res = await route(input, init);
    if (body.includes('node(id:')) afterNodeRead?.(++nodeReads);
    return res;
  };
  deps.github = createGitHub(() => 'tok', (i, o) => fake.fetch(i, o));
  return { mutations: () => mutations };
}

const errorAnswer = (extra: object = {}) =>
  new Response(JSON.stringify({ data: { deleteIssue: null }, errors: [{ message: SERVER_ERROR, ...extra }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

test('a deleteIssue server error whose delete applied is confirmed gone and not sent twice', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  const sent = mutationAnswers(fake, deps, async (_n, apply) => (await apply(), errorAnswer()));
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(sent.mutations(), 1);
  equal(logs.some((l) => l.includes('Issue #1') && l.includes('I1') && l.includes('counts as deleted')), true);
});

test('a deleteIssue server error that did not apply is sent again in the next pass', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  const sent = mutationAnswers(fake, deps, (n, apply) => (n === 1 ? Promise.resolve(errorAnswer()) : apply()));
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(sent.mutations(), 2);
  equal(logs.some((l) => l.includes('pass 2 of 3')), true);
});

test('a deleteIssue server error on every pass fails naming the Issue, its node and GitHub\'s message', async () => {
  const { fake, repo, deps } = setup();
  repo.issues.push({ number: 7, node_id: 'I7' });
  const sent = mutationAnswers(fake, deps, async () => errorAnswer());
  await rejects(resetSandbox(deps, 'o/exec', 'public'), (err: Error) => {
    match(err.message, /o\/exec/);
    match(err.message, /Issue #7 \(node I7\)/);
    match(err.message, /3 of 3/);
    equal(err.message.includes(SERVER_ERROR), true);
    return true;
  });
  equal(sent.mutations(), 3);
});

for (const extra of [{ type: 'FORBIDDEN' }, {}]) {
  test(`a non-transient deleteIssue error (${JSON.stringify(extra)}) still fails at once`, async () => {
    const { fake, repo, deps } = setup();
    repo.issues.push({ number: 1, node_id: 'I1' });
    const sent = mutationAnswers(
      fake,
      deps,
      async () =>
        new Response(JSON.stringify({ errors: [{ message: 'Resource not accessible by integration', ...extra }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await rejects(resetSandbox(deps, 'o/exec', 'public'), /GitHub GraphQL: Resource not accessible by integration.*I1/);
    equal(sent.mutations(), 1);
  });
}

test('a deleteIssue that applies late, after the node read, counts as deleted though the listing no longer shows it', async () => {
  const { fake, repo, deps, logs } = setup();
  repo.issues.push({ number: 1, node_id: 'I1' });
  const sent = mutationAnswers(
    fake,
    deps,
    async () => errorAnswer(),
    // Read 1 is the in-loop read, read 2 the pass's last one; the delete lands after it.
    (n) => {
      if (n === 2) repo.issues.length = 0;
    },
  );
  deepEqual(await resetSandbox(deps, 'o/exec', 'public'), []);
  equal(sent.mutations(), 1);
  equal(logs.some((l) => l.includes('reads back gone') && l.includes('I1')), true);
});
