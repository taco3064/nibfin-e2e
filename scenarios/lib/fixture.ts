import {
  FORCE_AFTER_MS,
  cancelRun,
  commitOnMain,
  createTree,
  mainHead,
  rulesets,
  unfinishedRuns,
} from '../../src/host/sandbox.ts';
import type { TreeEntry } from '../../src/host/sandbox.ts';
import { excerpt, redact } from './checks.ts';
import { inspect, runningJobContainers, watchJobContainers } from './containers.ts';
import type { Projection } from './containers.ts';
import { baselineOf } from './kit.ts';
import type { Kit } from './kit.ts';
import { requireProvider } from './runner-env.ts';
import type { SandboxProvider } from './runner-env.ts';
import { waitForIdleRunners, withRunnerHistory } from './runners.ts';
import { DEADLINE } from './waits.ts';

export { waitForIdleRunners } from './runners.ts';

/** Repository variables the library manages; variables `init` owns are never touched. */
export const LIBRARY_VARIABLES = ['NIBFIN_MODEL', 'NIBFIN_CONTAINER_LIMITS', 'NIBFIN_MEMORY'] as const;
export type LibraryVariable = (typeof LIBRARY_VARIABLES)[number];

/** A fixture file: text content, or a symlink to `symlink`. */
export type FixtureFile = { path: string; content: string } | { path: string; symlink: string };

export interface FixtureRuleset {
  /** Must start with `e2e-`. */
  name: string;
  body: Record<string, unknown>;
}

export interface FixtureState {
  files: FixtureFile[];
  variables?: Partial<Record<LibraryVariable, string>>;
  ruleset?: FixtureRuleset;
  /**
   * The provider every local Runner's `.env` must set before the fixture is written: `scripted`
   * (the default, Proposal R8.27), or `claude` for a real-AI scenario whose Runners already run Claude.
   */
  provider?: SandboxProvider;
}

/** A ruleset on the default branch requiring one approving review, with no bypass actor. */
export function approvalRuleset(name = 'e2e-approval'): FixtureRuleset {
  return {
    name,
    body: {
      name,
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      rules: [
        {
          type: 'pull_request',
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
          },
        },
      ],
    },
  };
}

interface Issue {
  number: number;
  pull_request?: unknown;
}

/** Closes every open Issue as not planned, so Nibfin starts no further stage for it. */
async function closeOpenIssues(kit: Kit, repo: string): Promise<number[]> {
  const open = (await kit.github.list<Issue>(`/repos/${repo}/issues?state=open`)).filter(
    (i) => i.pull_request === undefined,
  );
  for (const i of open) await close(kit, repo, i.number);
  return open.map((i) => i.number);
}

/** What the timeout message says of one Job container still running at the quiesce deadline. */
export interface RemainingContainer {
  id: string;
  /** The inspect projection; undefined when the container was already gone at inspect time. */
  projection: Projection | undefined;
  /** The workflow run's name and status as GitHub reports them, or why they could not be read. */
  run: { name: string; status: string } | { error: string };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A duration as `<h> h <m> min <s> s`, leaving out leading zero units. */
function duration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h) return `${h} h ${pad(m)} min ${pad(sec)} s`;
  if (m) return `${m} min ${pad(sec)} s`;
  return `${sec} s`;
}

/** One container's part of the quiesce timeout: id, Issue, run, the run's name and status, and running time. */
export function describeRemaining(c: RemainingContainer, nowMs: number): string {
  const id = c.id.slice(0, 12);
  const p = c.projection;
  if (!p) return `${id}: already gone when inspected`;
  const issue = p.issue ? `Issue #${p.issue}` : 'Issue unread';
  const run = p.runId && p.runRepo ? `run ${p.runId} of ${p.runRepo}` : 'run unread';
  const stage = 'error' in c.run ? `run name and status unread: ${c.run.error}` : `"${c.run.name}" (${c.run.status})`;
  const started = p.startedAt ? Date.parse(p.startedAt) : Number.NaN;
  const running = Number.isFinite(started) ? `running ${duration(nowMs - started)}` : 'running time unread';
  return `${id}: ${issue}, ${run}, ${stage}, ${running}`;
}

/** The full quiesce timeout message; the prefix is the one the quiesce wait always used. */
export function quiesceTimeout(
  repo: string,
  deadlineMs: number,
  remaining: RemainingContainer[],
  cancelled: number[],
  forced: number[],
  nowMs: number,
): string {
  const ids = (list: number[]) => (list.length ? list.join(', ') : 'none');
  return [
    `timed out after ${Math.round(deadlineMs / 1000)} s waiting for the earlier Job containers of ${repo} to end (${remaining.length} container(s)): ${remaining.map((c) => describeRemaining(c, nowMs)).join('; ')}`,
    `cancel requested for runs ${ids(cancelled)}`,
    `force-cancel for ${ids(forced)}`,
  ].join('; ');
}

/** Reads the name and status of the workflow run a container names; ids that cannot form an API path are not read. */
async function readRun(kit: Kit, p: Projection | undefined): Promise<RemainingContainer['run']> {
  if (!p?.runId || !p.runRepo) return { error: 'the container names no run' };
  if (!/^\d+$/.test(p.runId) || !/^[\w.-]+\/[\w.-]+$/.test(p.runRepo))
    return { error: 'the container names no valid run id and repository' };
  try {
    const { data } = await kit.github.rest<{ name?: unknown; status?: unknown }>(
      'GET',
      `/repos/${p.runRepo}/actions/runs/${p.runId}`,
    );
    return { name: String(data?.name ?? ''), status: String(data?.status ?? '') };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Ends the work the closed Issues left behind, then waits for it. Closing an Issue does not stop
 * a stage that is already running (Proposal R4.12, R4.13), so first every unfinished workflow run
 * of the repository gets a cancel (a 409, the run already finished, is accepted), whether or not a
 * Job container runs. Then, on a `podman events` stream opened before the list, it waits up to
 * `deadlineMs` for every running Job container of the repository to end; once `forceAfterMs` has
 * passed with containers left, the runs that ignored the plain cancel get one force-cancel. At
 * the deadline it fails naming each remaining container's Issue, run, run name and status (the
 * stage), and running time, and the runs it cancelled.
 */
export async function quiesceContainers(
  kit: Kit,
  repo: string,
  deadlineMs: number = DEADLINE.quiesce,
  forceAfterMs: number = FORCE_AFTER_MS,
): Promise<void> {
  const cancelled: number[] = [];
  const forced: number[] = [];
  for (const run of await unfinishedRuns(kit.github, repo)) {
    await cancelRun(kit, repo, run, false);
    cancelled.push(run.id);
  }
  const what = `the earlier Job containers of ${repo} to end`;
  const watch = watchJobContainers(kit, repo);
  try {
    const running = await runningJobContainers(kit.exec, repo);
    if (!running.length) return;
    kit.log(`${repo}: waiting for ${running.length} Job container(s) to end`);
    const first = Math.min(forceAfterMs, deadlineMs);
    let left = await watch.diedBy(running, first, what);
    if (left.length && deadlineMs > first) {
      // Force-cancel once, only runs that ignored a plain cancel (GitHub reserves it for those).
      for (const run of await unfinishedRuns(kit.github, repo)) {
        if (!cancelled.includes(run.id)) continue;
        await cancelRun(kit, repo, run, true);
        forced.push(run.id);
      }
      left = await watch.diedBy(left, deadlineMs - first, what);
    }
    if (!left.length) return;
    const remaining: RemainingContainer[] = [];
    for (const id of left) {
      const projection = await inspect(kit.exec, id);
      remaining.push({ id, projection, run: await readRun(kit, projection) });
    }
    throw new Error(redact(quiesceTimeout(repo, deadlineMs, remaining, cancelled, forced, kit.now()), kit.secrets()));
  } finally {
    watch.stop();
  }
}

interface Variable {
  name: string;
  value: string;
}

async function setVariables(kit: Kit, repo: string, wanted: Partial<Record<LibraryVariable, string>>): Promise<void> {
  const r = `/repos/${repo}/actions/variables`;
  const read = async () => new Map((await kit.github.list<Variable>(r, 'variables')).map((v) => [v.name, v.value]));
  const have = await read();
  for (const name of LIBRARY_VARIABLES) {
    const value = wanted[name];
    if (value === undefined) {
      if (have.has(name)) await kit.github.rest('DELETE', `${r}/${name}`);
    } else if (!have.has(name)) await kit.github.rest('POST', r, { name, value });
    else if (have.get(name) !== value) await kit.github.rest('PATCH', `${r}/${name}`, { name, value });
  }
  const after = await read();
  const wrong = LIBRARY_VARIABLES.filter((n) => after.get(n) !== wanted[n]);
  if (wrong.length)
    throw new Error(
      `${repo}: variables read back wrong: ${wrong.map((n) => `${n} is ${JSON.stringify(after.get(n) ?? null)}, expected ${JSON.stringify(wanted[n] ?? null)}`).join('; ')}`,
    );
}

async function clearE2eRulesets(kit: Kit, repo: string): Promise<void> {
  for (const rs of await rulesets(kit.github, repo))
    if (rs.name.startsWith('e2e-')) await kit.github.rest('DELETE', `/repos/${repo}/rulesets/${rs.id}`);
  const left = (await rulesets(kit.github, repo)).filter((rs) => rs.name.startsWith('e2e-'));
  if (left.length)
    throw new Error(`${repo}: rulesets ${left.map((r) => r.name).join(', ')} are still present after deleting them`);
}

function entries(files: FixtureFile[]): TreeEntry[] {
  return files.map((f) =>
    'symlink' in f
      ? { path: f.path, mode: '120000', content: f.symlink }
      : { path: f.path, mode: '100644', content: f.content },
  );
}

/** Makes main's tree the baseline plus exactly `files`; returns main's tree and commit as read back. */
async function writeContent(kit: Kit, repo: string, files: FixtureFile[]): Promise<{ tree: string; commit: string }> {
  const base = baselineOf(kit, repo);
  const head = await mainHead(kit.github, repo);
  if (!head) throw new Error(`${repo}: branch main does not exist`);
  const tree = files.length ? await createTree(kit.github, repo, entries(files), base.tree) : base.tree;
  if (head.tree !== tree)
    await commitOnMain(
      kit.github,
      repo,
      tree,
      head.commit,
      `nibfin-e2e fixture: ${files.map((f) => f.path).join(', ') || 'baseline'}`,
    );
  const after = await mainHead(kit.github, repo);
  if (after?.tree !== tree)
    throw new Error(`${repo}: main's tree reads back ${String(after?.tree)}, expected the fixture tree ${tree}`);
  return { tree, commit: after.commit };
}

/**
 * Only the content phase of prepareFixture: makes main the baseline plus exactly `files` and
 * returns main's tree and commit as read back. It is for a scenario that already ran
 * prepareFixture in the same run and keeps that state (closed Issues, idle Runners, cleared
 * settings), and only changes the content between its own cases.
 */
export async function writeFixtureContent(
  kit: Kit,
  repo: string,
  files: FixtureFile[],
): Promise<{ tree: string; commit: string }> {
  return writeContent(kit, repo, files);
}

/**
 * Puts the sandbox into a state that depends only on the arguments, in four phases that
 * each must succeed before the next: quiesce (no open Issue, the repository's unfinished workflow runs
 * cancelled, no running Job container,
 * then a wait of up to DEADLINE.quiesce for every Runner the `nibfin` step added to be online and idle,
 * and every Runner's `.env` on the expected provider), clear settings (library variables and `e2e-` rulesets),
 * content (main = baseline + `files`), then the fixture ruleset. Every fixture runs it first.
 * It returns main's tree and commit as read back after the content write.
 */
export async function prepareFixture(kit: Kit, repo: string, state: FixtureState): Promise<{ tree: string; commit: string }> {
  if (state.ruleset) {
    if (repo === kit.sandbox.peer)
      throw new Error(
        `${repo}: the private peer sandbox has no rulesets on its plan (Proposal R3.55); a fixture cannot add one`,
      );
    if (!state.ruleset.name.startsWith('e2e-'))
      throw new Error(`fixture ruleset ${state.ruleset.name}: the name must start with e2e-`);
  }
  // 1. Quiesce. The Runners register only on the execution sandbox, whatever `repo` is.
  await closeOpenIssues(kit, repo);
  await quiesceContainers(kit, repo);
  // A failure here names an earlier scenario's recorded loss of an Owner Runner, or a failed
  // restore, as run state (see `withRunnerHistory`).
  await withRunnerHistory(kit.github, async () => {
    await waitForIdleRunners(kit);
    await requireProvider(kit, state.provider ?? 'scripted');
  });
  // 2. Clear settings: nothing may refuse or change the content write.
  await setVariables(kit, repo, state.variables ?? {});
  await clearE2eRulesets(kit, repo);
  // 3. Content.
  const content = await writeContent(kit, repo, state.files);
  // 4. Fixture ruleset, only after the content read-back.
  if (state.ruleset) {
    await kit.github.rest('POST', `/repos/${repo}/rulesets`, state.ruleset.body);
    const got = (await rulesets(kit.github, repo)).filter((rs) => rs.name === state.ruleset?.name);
    if (got.length !== 1)
      throw new Error(`${repo}: ruleset ${state.ruleset.name} reads back ${got.length} time(s), expected once`);
  }
  return content;
}

/**
 * Removes every library variable (LIBRARY_VARIABLES) from a sandbox repository and reads the
 * variables back; the repository's other variables, such as those `init` owns, are kept. It throws,
 * naming the repository and each library variable still present with its value, if any remains.
 */
export async function clearLibraryVariables(kit: Kit, repo: string): Promise<void> {
  await setVariables(kit, repo, {});
}

/** Deletes the `e2e-` rulesets of a repository (tidiness; the next prepareFixture does it too). */
export async function deleteE2eRulesets(kit: Kit, repo: string): Promise<void> {
  await clearE2eRulesets(kit, repo);
}

/** Opens a fixture Issue with `scope`, assigned to the sandbox owner, and returns its number. */
export async function openFixture(kit: Kit, repo: string, title: string, body: string): Promise<number> {
  const owner = repo.split('/')[0] as string;
  const { data } = await kit.github.rest<{ number: number }>('POST', `/repos/${repo}/issues`, {
    title,
    body,
    labels: ['scope'],
    assignees: [owner],
  });
  kit.log(`${repo}: opened fixture #${data.number} (${title})`);
  return data.number;
}

export interface Comment {
  body: string;
  user?: { login: string };
}

export const comments = (kit: Kit, repo: string, n: number) =>
  kit.github.list<Comment>(`/repos/${repo}/issues/${n}/comments`);

export async function labels(kit: Kit, repo: string, n: number): Promise<string[]> {
  return (await kit.github.list<{ name: string }>(`/repos/${repo}/issues/${n}/labels`)).map((l) => l.name);
}

export async function close(kit: Kit, repo: string, n: number): Promise<void> {
  await kit.github.rest('PATCH', `/repos/${repo}/issues/${n}`, { state: 'closed', state_reason: 'not_planned' });
}

export async function addLabel(kit: Kit, repo: string, n: number, label: string): Promise<void> {
  await kit.github.rest('POST', `/repos/${repo}/issues/${n}/labels`, { labels: [label] });
}

/** The Issue's labels and latest comment, for a failure message, with secret values removed (GitHub does not mask comments). */
export async function issueState(kit: Kit, repo: string, n: number): Promise<string> {
  try {
    const l = await labels(kit, repo, n);
    const body = (await comments(kit, repo, n)).at(-1)?.body.trim();
    const last = body === undefined ? 'none' : excerpt(body, 1500, kit.secrets());
    return `${repo}#${n} labels [${l.join(', ')}]; latest comment: ${last}`;
  } catch (error) {
    return redact(
      `${repo}#${n}: reading its state failed: ${error instanceof Error ? error.message : String(error)}`,
      kit.secrets(),
    );
  }
}
