import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import { HOLD_PATH, HOLD_WORKFLOW, installHold, readHoldJob, removeHold } from '../../scenarios/lib/hold.ts';
import type { FakeRuleset } from '../host/fakes.ts';
import { EXEC, PEER, setup } from './kit.ts';

type Harness = ReturnType<typeof setup>;

/** The writes of a call that touch rulesets, Git data or contents, without the sandbox's other traffic. */
const writesOf = (writes: string[]) =>
  writes.filter((w) => w.includes('/rulesets') || w.includes('/contents/') || w.includes('/git/'));

/** The hold workflow's content in main's current tree, or undefined when the path is absent. */
function holdOnMain(h: Harness, repo = EXEC): string | undefined {
  const r = h.repo(repo);
  const tree = r.commits.get(r.branches.get('main') as string)?.tree as string;
  return h.fake.trees.get(tree)?.get(HOLD_PATH)?.content;
}

/** A client over the fake whose answer `override` may replace (undefined passes the request through). */
function clientWith(h: Harness, override: (url: string, init?: RequestInit) => Response | undefined): GitHub {
  return createGitHub(() => 'tok', (async (url: string | URL | Request, init?: RequestInit) =>
    override(String(url), init) ?? h.fake.fetch(url, init)) as typeof fetch);
}

/** A ruleset like the one `gh nibfin init` gives the default branch (Proposal R5.76). */
function initRuleset(id = 40): FakeRuleset {
  return {
    id,
    name: 'nibfin-default-branch',
    enforcement: 'active',
    target: 'branch',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [],
    rules: [
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          required_review_thread_resolution: true,
        },
      },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } },
      { type: 'non_fast_forward' },
      { type: 'deletion' },
    ],
  };
}

const GIT_WRITE = [`POST /repos/${EXEC}/git/trees`, `POST /repos/${EXEC}/git/commits`];
const REF = `PATCH /repos/${EXEC}/git/refs/heads/main`;
const RULESET = `PUT /repos/${EXEC}/rulesets/40`;

test('without a rule covering main the hold is added and removed by a direct ref update, touching no ruleset', async () => {
  for (const repo of [EXEC, PEER]) {
    const h = setup({ peerRulesets: 'upgrade' });
    await installHold(h.kit.github, repo);
    equal(holdOnMain(h, repo), HOLD_WORKFLOW, repo);
    await removeHold(h.kit.github, repo);
    equal(holdOnMain(h, repo), undefined, repo);
    const r = (x: string) => x.replace(EXEC, repo);
    deepEqual(writesOf(h.fake.writes), [...GIT_WRITE, REF, ...GIT_WRITE, REF].map(r), repo);
    ok(!h.fake.reads.some((x) => /\/rulesets\/\d+$/.test(x)), repo);
  }
});

test("init's covering ruleset is disabled only around the hold's ref update, then restored and read back, for add and remove", async () => {
  const h = setup();
  const original = initRuleset();
  h.repo(EXEC).rulesets = [structuredClone(original)];
  const window = [...GIT_WRITE, RULESET, REF, RULESET];
  await installHold(h.kit.github, EXEC);
  equal(holdOnMain(h), HOLD_WORKFLOW);
  deepEqual(writesOf(h.fake.writes), window);
  deepEqual(h.repo(EXEC).rulesets, [original]);
  await removeHold(h.kit.github, EXEC);
  equal(holdOnMain(h), undefined);
  deepEqual(writesOf(h.fake.writes), [...window, ...window]);
  deepEqual(h.repo(EXEC).rulesets, [original]);
  // The removal is a commit on top of the add, so GitHub keeps listing the deleted workflow.
  const main = h.repo(EXEC).branches.get('main') as string;
  equal(h.repo(EXEC).commits.get(main)?.parents.length, 1);
  ok(!h.fake.writes.some((x) => x.includes('/contents/')));
});

test('a refused hold ref update names the repo, file, ruleset and that main was not written, and restores the ruleset', async () => {
  for (const change of ['add', 'remove'] as const) {
    const h = setup();
    const original = initRuleset();
    if (change === 'remove') await installHold(h.kit.github, EXEC);
    h.repo(EXEC).rulesets = [structuredClone(original)];
    h.fake.failures.set(REF, 422);
    const err = String(
      await (change === 'add' ? installHold : removeHold)(h.kit.github, EXEC).catch((e: Error) => e.message),
    );
    match(
      err,
      new RegExp(
        `^o/exec: the hold workflow \\.github/workflows/e2e-hold\\.yml could not be ${change === 'add' ? 'added to' : 'removed from'} main; main was not written: it is still at c\\d+; `,
      ),
      change,
    );
    match(err, /returned 422: refused by fake; /, change);
    match(err, /ruleset "nibfin-default-branch" \(id 40, enforcement active\): pull_request, required_status_checks, non_fast_forward, deletion; the harness had disabled them/, change);
    deepEqual(h.repo(EXEC).rulesets, [original], change);
    equal(holdOnMain(h), change === 'add' ? undefined : HOLD_WORKFLOW, change);
  }
});

test('a failed restore after the hold write names the ruleset that may be left disabled and that main was written', async () => {
  const h = setup();
  h.repo(EXEC).rulesets = [initRuleset()];
  let puts = 0;
  const gh = clientWith(h, (url, init) =>
    init?.method === 'PUT' && url.endsWith('/rulesets/40') && ++puts === 2
      ? new Response(JSON.stringify({ message: 'restore refused' }), { status: 422 })
      : undefined,
  );
  const err = String(await installHold(gh, EXEC).catch((e: Error) => e.message));
  match(err, /^o\/exec: the hold workflow \.github\/workflows\/e2e-hold\.yml could not be added to main; main was written: it is at the hold commit c\d+; /);
  match(err, /restoring ruleset "nibfin-default-branch" \(id 40\) to enforcement active failed: .*; it may be left disabled/);
});

test('rules from a non-repository source refuse the hold write before any ruleset or ref write', async () => {
  const h = setup();
  const gh = clientWith(h, (url) =>
    url.includes('/rules/branches/main')
      ? new Response(
          JSON.stringify([{ type: 'pull_request', ruleset_source_type: 'Organization', ruleset_source: 'o', ruleset_id: 9 }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      : undefined,
  );
  await rejects(
    installHold(gh, EXEC),
    /^Error: o\/exec: the hold workflow \.github\/workflows\/e2e-hold\.yml could not be added to main; main was not written: .*main is covered by rules the harness cannot change: pull_request of ruleset 9 from Organization o; .* was not attempted$/,
  );
  ok(!h.fake.writes.some((x) => x.includes('/rulesets') || x === REF));
  equal(holdOnMain(h), undefined);
});

test('installing a hold already on main and removing an absent hold write nothing', async () => {
  const h = setup();
  h.repo(EXEC).rulesets = [initRuleset()];
  await removeHold(h.kit.github, EXEC);
  deepEqual(writesOf(h.fake.writes), []);
  await installHold(h.kit.github, EXEC);
  const after = h.fake.writes.length;
  await installHold(h.kit.github, EXEC);
  deepEqual(h.fake.writes.slice(after), []);
  await removeHold(h.kit.github, EXEC);
  const removed = h.fake.writes.length;
  await removeHold(h.kit.github, EXEC);
  deepEqual(h.fake.writes.slice(removed), []);
});

test('a hold remove after a lost ref-update response reads main back and writes nothing more', async () => {
  const h = setup();
  await installHold(h.kit.github, EXEC);
  h.fake.lost.set(REF, { applied: true, times: 1 });
  await rejects(removeHold(h.kit.github, EXEC), /main was written: it is at the hold commit/);
  equal(holdOnMain(h), undefined);
  const before = h.fake.writes.length;
  await removeHold(h.kit.github, EXEC);
  deepEqual(h.fake.writes.slice(before), []);
});

test("readHoldJob reads the hold's first job once, with its start and end times; no job throws", async () => {
  const paths: string[] = [];
  const answers: unknown[][] = [
    [
      {
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-11-28T08:35:20Z',
        completed_at: '2026-11-28T08:37:21Z',
        runner_name: 'host-claude-3',
      },
    ],
    [],
  ];
  const gh = {
    list: async (path: string, key: string) => (paths.push(`${path} ${key}`), answers.shift() ?? []),
  } as unknown as GitHub;
  deepEqual(await readHoldJob(gh, EXEC, { runId: 7, runnerName: 'host-claude-3' }), {
    status: 'completed',
    conclusion: 'success',
    startedAt: '2026-11-28T08:35:20Z',
    completedAt: '2026-11-28T08:37:21Z',
    runnerName: 'host-claude-3',
  });
  deepEqual(paths, [`/repos/${EXEC}/actions/runs/7/jobs jobs`]);
  await rejects(readHoldJob(gh, EXEC, { runId: 7, runnerName: 'x' }), /hold run 7 lists no job/);
});

test('a hold write without a main branch names the repo, the file and the add or remove', async () => {
  const h = setup();
  h.repo(EXEC).branches.delete('main');
  await rejects(
    installHold(h.kit.github, EXEC),
    /^Error: o\/exec: branch main does not exist, so the hold workflow \.github\/workflows\/e2e-hold\.yml cannot be added$/,
  );
  // The fake's Contents read still lists a file kept in `mainFiles`, so the remove gets past its first read.
  h.repo(EXEC).mainFiles.add(HOLD_PATH);
  await rejects(removeHold(h.kit.github, EXEC), /e2e-hold\.yml cannot be removed$/);
  deepEqual(writesOf(h.fake.writes), []);
});
