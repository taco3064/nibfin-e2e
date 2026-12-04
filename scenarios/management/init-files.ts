import type { GitHub } from '../../src/host/github.ts';
import { mainHead } from '../../src/host/sandbox.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, tail } from '../lib/check.ts';
import { quiesceSandbox, removeInitWrites, writeMainFiles } from '../lib/fixture.ts';
import { addedRefs, nibfinFacts, repoRefs } from '../lib/github.ts';
import { hostText, readHostStatus } from '../lib/host-status.ts';
import { OLD_WORKFLOWS, initWrites, oldWorkflowsOnMain } from '../lib/init.ts';
import type { Kit, KitFor } from '../lib/kit.ts';

/** A small valid workflow nothing starts: only a manual dispatch, or only a caller for the reusable one. */
export const oldWorkflow = (path: string): string =>
  `name: Old ${path.slice(path.lastIndexOf('/') + 1, -'.yml'.length)}
on: ${path.endsWith('/nibfin-job.yml') ? 'workflow_call' : 'workflow_dispatch'}
jobs:
  old:
    runs-on: ubuntu-latest
    steps:
      - run: echo nibfin-e2e fixture
`;

/** What the judgment of `init`'s cleanup pull request reads of one pull request. */
export interface PullRead {
  number: number;
  base: string;
  commits: number;
  files: { filename: string; status: string }[];
}

/**
 * How the new pull requests differ from the one that Proposal R5.37 asks for: exactly one, on
 * main, whose single commit deletes exactly `paths` and changes nothing else.
 */
export function cleanupPullProblems(pulls: PullRead[], paths: string[]): string[] {
  const problems: string[] = [];
  if (pulls.length !== 1)
    problems.push(
      `init opened ${pulls.length ? `${pulls.length} pull requests (${pulls.map((p) => `#${p.number}`).join(', ')})` : 'no pull request'}, expected exactly one that deletes the old workflow files`,
    );
  for (const p of pulls) {
    const where = `pull request #${p.number}`;
    if (p.base !== 'main') problems.push(`${where} is based on ${p.base}, expected main`);
    if (p.commits !== 1) problems.push(`${where} has ${p.commits} commits, expected one`);
    const missing = paths.filter((f) => !p.files.some((x) => x.filename === f));
    if (missing.length) problems.push(`${where} does not delete ${missing.join(', ')}`);
    for (const f of p.files) {
      if (!paths.includes(f.filename)) problems.push(`${where} also changes ${f.filename} (${f.status})`);
      else if (f.status !== 'removed') problems.push(`${where} has ${f.filename} as ${f.status}, expected removed`);
    }
  }
  return problems;
}

async function readPull(gh: GitHub, repo: string, number: number): Promise<PullRead> {
  const r = `/repos/${repo}/pulls/${number}`;
  const { data } = await gh.rest<{ base: { ref: string } }>('GET', r);
  return {
    number,
    base: data.base.ref,
    commits: (await gh.list(`${r}/commits`)).length,
    files: (await gh.list<{ filename: string; status: string }>(`${r}/files`)).map(({ filename, status }) => ({
      filename,
      status,
    })),
  };
}

export function initFiles(kitFor: KitFor): Scenario {
  return {
    id: 'init-files',
    rules: ['R5.4', 'R5.7', 'R5.37'],
    platforms: ['linux'],
    requires: ['nibfin'],
    run: (ctx) => run(ctx, kitFor(ctx)),
  };
}

async function run(ctx: RunContext, kit: Kit) {
  const c = new Check();
  const gh = kit.github;
  const { execution, peer } = ctx.sandbox;
  const image = `ghcr.io/taco3064/nibfin@${nibfinFacts(ctx).imageDigest}`;

  await c.part('R5.7', async () => {
    const status = await readHostStatus(kit.ghNibfin);
    const now = status.nibfinHost?.image;
    c.that(now === image, 'R5.7', `nibfin-host runs the image ${now ?? 'none'}, expected ${image}; ${hostText(status)}`);
  });

  // No Nibfin stage may open a pull request or move main while init is judged.
  for (const repo of [execution, peer]) await quiesceSandbox(kit, repo);
  const snapshots = { execution: await repoRefs(gh, execution), peer: await repoRefs(gh, peer) };

  /**
   * Runs one step on a sandbox and then removes what it left there, whatever it found or threw,
   * so the next `init` is judged on its own. When something is left, the scenario ends here, naming
   * it together with every problem recorded so far.
   */
  const step = async (which: 'execution' | 'peer', rule: string, what: string, fn: () => Promise<void>) => {
    const repo = ctx.sandbox[which];
    await c.part(rule, fn);
    const left = await removeInitWrites(kit, repo, snapshots[which]);
    if (!left.length) return;
    const recorded = c.problems.length ? `; recorded before: ${c.problems.join('; ')}` : '';
    throw new Error(`cleaning up ${repo} after ${what} did not stick: ${left.join('; ')}${recorded}`);
  };

  for (const which of ['execution', 'peer'] as const) {
    const repo = ctx.sandbox[which];
    const args = which === 'peer' ? ['init', '-R', repo, '--yes'] : ['init', '--yes'];
    const command = `gh nibfin ${args.join(' ')}`;
    await step(which, 'R5.4', command, async () => {
      const old = await oldWorkflowsOnMain(gh, repo);
      c.that(!old.length, 'R5.4', `${repo}: main has the Nibfin files ${old.join(', ')}`);
      const { result, changes } = await initWrites(gh, repo, snapshots[which], () => kit.ghNibfin(args));
      c.that(result.code === 0, 'R5.4', `${command} on ${repo} exited ${result.code}: ${tail(result)}`);
      for (const change of changes)
        c.fail('R5.4', `${command} on ${repo} ${change}; init must add no file to the Repository: ${tail(result)}`);
    });
  }

  await step('execution', 'R5.37', 'the init with old workflow files on main', async () => {
    await writeMainFiles(
      gh,
      execution,
      OLD_WORKFLOWS.map((path) => ({ path, content: oldWorkflow(path) })),
      'nibfin-e2e fixture: old Nibfin workflow files',
    );
    const seeded = (await mainHead(gh, execution))?.commit;
    const result = await kit.ghNibfin(['init', '--yes']);
    const where = `gh nibfin init --yes on ${execution} with the old workflow files on main`;
    const output = `init's output: ${tail(result)}`;
    c.that(result.code === 0, 'R5.37', `${where} exited ${result.code}: ${tail(result)}`);
    const pulls: PullRead[] = [];
    for (const n of addedRefs(snapshots.execution, await repoRefs(gh, execution)).pulls)
      pulls.push(await readPull(gh, execution, n));
    for (const problem of cleanupPullProblems(pulls, OLD_WORKFLOWS))
      c.fail('R5.37', `${where}: ${problem}${pulls.length ? '' : `; ${output}`}`);
    const now = (await mainHead(gh, execution))?.commit;
    c.that(
      now === seeded,
      'R5.37',
      `${where} moved main from ${String(seeded)} to ${String(now)}; init must only propose the deletion by a pull request`,
    );
  });

  return c.outcome(
    `nibfin-host runs ${image}; init added no commit, branch or pull request to ${execution} and ${peer}; with the old workflow files on ${execution} main, it opened one pull request that deletes exactly those files`,
  );
}
