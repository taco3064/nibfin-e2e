import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import { createCommit, createTree, mainHead } from '../../src/host/sandbox.ts';
import { moveMainPastRulesets } from './fixture.ts';
import { readFile } from './github.ts';
import { sleep, waitFor } from './wait.ts';

export const HOLD_PATH = '.github/workflows/e2e-hold.yml';

/**
 * A plain workflow that keeps one self-hosted Runner busy without an agent. Inputs reach
 * the script only through `env`; a run that starts after `notAfter` (epoch seconds) exits
 * at once, so a run a crashed leg left queued cannot hold a later host's Runner.
 */
export const HOLD_WORKFLOW = `name: e2e hold
on:
  workflow_dispatch:
    inputs:
      seconds:
        required: true
      notAfter:
        required: true
permissions: {}
jobs:
  hold:
    runs-on: self-hosted
    timeout-minutes: 10
    steps:
      - name: Hold the Runner
        env:
          S: \${{ inputs.seconds }}
          NOT_AFTER: \${{ inputs.notAfter }}
        run: |
          case "$S" in ''|*[!0-9]*) echo "seconds must be digits"; exit 1;; esac
          case "$NOT_AFTER" in ''|*[!0-9]*) echo "notAfter must be digits"; exit 1;; esac
          if [ "$(date +%s)" -gt "$NOT_AFTER" ]; then echo "past notAfter; not holding"; exit 0; fi
          sleep "$S"
`;

export interface Hold {
  runId: number;
  /** The Runner that took the job. */
  runnerName: string;
}

interface Job {
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  runner_name: string | null;
}

/** The hold's job as one read saw it. */
export interface HoldJob {
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  runnerName: string | null;
}

async function jobs(gh: GitHub, repo: string, runId: number): Promise<Job[]> {
  return gh.list<Job>(`/repos/${repo}/actions/runs/${runId}/jobs`, 'jobs');
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Adds or removes the hold workflow on main by one commit. It reads main first and writes
 * nothing when main already has the wanted state, so a repeat after a lost response writes at
 * most once. The tree and commit objects are created on main's current head before main is
 * moved; main is then fast-forwarded through `moveMainPastRulesets`, which sends the ref update
 * directly when no rule covers main (the private peer has no rulesets, Proposal R5.78) and
 * otherwise disables each covering repository ruleset (init's, R5.76) only for that update and
 * restores and reads it back. The Contents API is not used because such a ruleset refuses it.
 * The caller must hold no Nibfin stage that can merge while it runs.
 */
async function writeHold(gh: GitHub, repo: string, change: 'add' | 'remove'): Promise<void> {
  const present = (f: { text: string } | undefined) => (change === 'add' ? f?.text === HOLD_WORKFLOW : f === undefined);
  if (present(await readFile(gh, repo, HOLD_PATH))) return;
  const head = await mainHead(gh, repo);
  if (!head)
    throw new Error(
      `${repo}: branch main does not exist, so the hold workflow ${HOLD_PATH} cannot be ${change === 'add' ? 'added' : 'removed'}`,
    );
  const entry =
    change === 'add'
      ? { path: HOLD_PATH, mode: '100644' as const, content: HOLD_WORKFLOW }
      : { path: HOLD_PATH, delete: true as const };
  const tree = await createTree(gh, repo, [entry], head.tree);
  const commit = await createCommit(
    gh,
    repo,
    tree,
    head.commit,
    `nibfin-e2e: ${change} the hold fixture workflow`,
  );
  try {
    await moveMainPastRulesets(gh, repo, commit);
  } catch (error) {
    let written: string;
    try {
      const now = await mainHead(gh, repo);
      written =
        now?.commit === commit
          ? `main was written: it is at the hold commit ${commit}`
          : now?.commit === head.commit
            ? `main was not written: it is still at ${head.commit}`
            : `main is at ${String(now?.commit)}, neither the hold commit ${commit} nor the head ${head.commit} it started from`;
    } catch (readError) {
      written = `whether main was written is unknown: reading main afterwards failed: ${errorText(readError)}`;
    }
    throw new Error(
      `${repo}: the hold workflow ${HOLD_PATH} could not be ${change === 'add' ? 'added to' : 'removed from'} main; ${written}; ${errorText(error)}`,
      { cause: error },
    );
  }
  const after = await readFile(gh, repo, HOLD_PATH);
  if (!present(after))
    throw new Error(
      change === 'add'
        ? `${repo}: after adding the hold workflow, ${HOLD_PATH} on main reads back ${after ? 'with other content' : 'absent'}`
        : `${repo}: after removing the hold workflow, ${HOLD_PATH} is still on main`,
    );
}

/** Commits the hold workflow to main (idempotent), past any ruleset covering main. */
export async function installHold(gh: GitHub, repo: string): Promise<void> {
  await writeHold(gh, repo, 'add');
}

/** Dispatches a hold and waits until its job runs on a Runner. */
export async function startHold(gh: GitHub, repo: string, seconds: number): Promise<Hold> {
  await installHold(gh, repo);
  const notAfter = String(Math.floor(Date.now() / 1000) + 300);
  const since = new Date(Date.now() - 5000).toISOString();
  const body = { ref: 'main', inputs: { seconds: String(seconds), notAfter }, return_run_details: true };
  // A just-committed workflow can take a moment before GitHub accepts a dispatch for it.
  const url = `/repos/${repo}/actions/workflows/e2e-hold.yml/dispatches`;
  const dispatch = async () => {
    try {
      return await gh.rest<{ workflow_run_id?: number } | undefined>('POST', url, body);
    } catch (error) {
      // Without support for run details GitHub refuses the flag; dispatch plainly and find the run below.
      if (!(error instanceof GitHubError) || error.status !== 422 || !/return_run_details/.test(error.message))
        throw error;
      return gh.rest<undefined>('POST', url, { ref: body.ref, inputs: body.inputs });
    }
  };
  const dispatched = await waitFor(dispatch, () => true, {
    what: 'the hold dispatch to be accepted',
    deadlineMs: 90_000,
    intervalMs: 10_000,
  });
  let runId = dispatched.data?.workflow_run_id;
  if (typeof runId !== 'number') {
    const run = await waitFor(
      async () => {
        const runs = await gh.rest<{ workflow_runs: { id: number; created_at: string }[] }>(
          'GET',
          `/repos/${repo}/actions/workflows/e2e-hold.yml/runs?event=workflow_dispatch&per_page=20`,
        );
        return runs.data.workflow_runs.filter((r) => r.created_at >= since).sort((a, b) => a.id - b.id)[0];
      },
      (r) => r !== undefined,
      { what: 'the dispatched hold run to be listed', deadlineMs: 120_000, intervalMs: 5000 },
    );
    runId = (run as { id: number }).id;
  }
  const id = runId;
  const [job] = await waitFor(
    () => jobs(gh, repo, id),
    (js) => js[0]?.status === 'in_progress' && !!js[0].runner_name,
    { what: `hold run ${id} to start on a Runner`, deadlineMs: 5 * 60_000, intervalMs: 5000 },
  );
  return { runId: id, runnerName: (job as Job).runner_name as string };
}

/** Waits for the hold's job to end and returns its conclusion. */
export async function finishHold(gh: GitHub, repo: string, hold: Hold): Promise<string> {
  const [job] = await waitFor(
    () => jobs(gh, repo, hold.runId),
    (js) => js[0]?.status === 'completed',
    {
      what: `hold run ${hold.runId} to complete`,
      deadlineMs: 10 * 60_000,
      intervalMs: 10_000,
    },
  );
  return String((job as Job).conclusion);
}

/** Reads the hold's job once; throws when the run lists no job. */
export async function readHoldJob(gh: GitHub, repo: string, hold: Hold): Promise<HoldJob> {
  const [job] = await jobs(gh, repo, hold.runId);
  if (!job) throw new Error(`hold run ${hold.runId} lists no job`);
  return {
    status: job.status,
    conclusion: job.conclusion,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    runnerName: job.runner_name ?? null,
  };
}

/** Removes the hold workflow from main by a commit (nothing when it is absent), past any ruleset covering main. */
export async function removeHold(gh: GitHub, repo: string): Promise<void> {
  await writeHold(gh, repo, 'remove');
}

export { sleep };
