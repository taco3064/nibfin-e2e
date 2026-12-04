import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { mainHead } from '../../src/host/sandbox.ts';
import { addedRefs, readFile, repoRefs } from './github.ts';
import type { RepoRefs } from './github.ts';

/**
 * The workflow files an earlier Nibfin's `init` wrote. The Repository holds no Nibfin file now
 * (Proposal R5.4), and `init` opens a pull request that deletes those still on the default branch (R5.37).
 */
export const OLD_WORKFLOWS = [
  '.github/workflows/nibfin-issue.yml',
  '.github/workflows/nibfin-shared-runner.yml',
  '.github/workflows/nibfin-job.yml',
  '.github/workflows/nibfin-runner-request.yml',
];

/** The old workflow files main has. */
export async function oldWorkflowsOnMain(gh: GitHub, repo: string): Promise<string[]> {
  const found: string[] = [];
  for (const path of OLD_WORKFLOWS) if (await readFile(gh, repo, path)) found.push(path);
  return found;
}

/** What one `init` run changed in the repository's content. */
export interface InitWrites {
  result: ExecResult;
  /** The open pull requests `before` had not. */
  pulls: number[];
  /** Every change as text: new pull requests, new branches, a moved main. Empty when there is none. */
  changes: string[];
}

/**
 * Runs `init` and compares the repository with what it was: the open pull requests and branches
 * with `before`, and main's head with the one read right before the run.
 */
export async function initWrites(
  gh: GitHub,
  repo: string,
  before: RepoRefs,
  init: () => Promise<ExecResult>,
): Promise<InitWrites> {
  const head = (await mainHead(gh, repo))?.commit;
  const result = await init();
  const now = (await mainHead(gh, repo))?.commit;
  const added = addedRefs(before, await repoRefs(gh, repo));
  return {
    result,
    pulls: added.pulls,
    changes: [
      ...added.pulls.map((n) => `opened pull request #${n}`),
      ...added.branches.map((b) => `created the branch ${b}`),
      ...(now === head ? [] : [`moved main from ${String(head)} to ${String(now)}`]),
    ],
  };
}
