import { isDeepStrictEqual } from 'node:util';
import {
  FORCE_AFTER_MS,
  branchRules,
  cancelRun,
  createCommit,
  createTree,
  describeRulesets,
  fastForwardMain,
  mainHead,
  rulesets,
  unfinishedRuns,
} from '../../src/host/sandbox.ts';
import type { BranchRule, TreeDeletion, TreeEntry } from '../../src/host/sandbox.ts';
import type { GitHub } from '../../src/host/github.ts';
import { excerpt, redact } from './checks.ts';
import { readFile } from './github.ts';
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

/** A fixture file: text content, a symlink to `symlink`, or a baseline path the fixture removes. */
export type FixtureFile =
  | { path: string; content: string }
  | { path: string; symlink: string }
  | { path: string; delete: true };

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
  /** Why the harness's `podman rm --force` did not end the container, when it tried and the container stayed. */
  removal?: string;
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
  const removal = c.removal === undefined ? '' : `, podman rm --force failed: ${c.removal}`;
  return `${id}: ${issue}, ${run}, ${stage}, ${running}${removal}`;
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
 * Removes, with `podman rm --force`, each of `ids` whose workflow run GitHub reports as
 * `completed`: neither a cancel nor a force-cancel can end such a container, as GitHub has nothing
 * left to cancel. Only ids `runningJobContainers` listed for the repository's Job label are ever
 * passed in. A container whose inspect gives no projection (gone, or output that does not parse)
 * or whose run is unfinished or unreadable is kept for the wait unchanged. Whether a removal ended
 * a container is decided by listing the running Job containers again, not by the exit code, so a
 * container that exited on its own while it was removed ("no such container") counts as ended.
 * Each container ended is logged; each one still running gets its removal error in `failures`.
 * Returns the ids still to be waited for.
 */
async function endCompleted(kit: Kit, repo: string, ids: string[], failures: Map<string, string>): Promise<string[]> {
  const candidates: RemainingContainer[] = [];
  for (const id of ids) {
    const projection = await inspect(kit.exec, id);
    if (!projection) continue;
    const run = await readRun(kit, projection);
    if ('error' in run || run.status !== 'completed') continue;
    candidates.push({ id, projection, run });
  }
  if (!candidates.length) return ids;
  const results = new Map<string, { code: number; stderr: string }>();
  for (const c of candidates) results.set(c.id, await kit.exec(['podman', 'rm', '--force', c.id]));
  let still: string[];
  try {
    still = await runningJobContainers(kit.exec, repo);
  } catch (error) {
    const reason = `the read-back failed: ${error instanceof Error ? error.message : String(error)}`;
    for (const c of candidates) failures.set(c.id, reason);
    return ids;
  }
  const ended = new Set<string>();
  for (const c of candidates) {
    const r = results.get(c.id);
    if (still.includes(c.id)) {
      failures.set(
        c.id,
        !r || r.code === 0 ? 'exited 0 but the container is still running' : `exited ${r.code}: ${r.stderr.trim().slice(-2000)}`,
      );
      continue;
    }
    ended.add(c.id);
    failures.delete(c.id);
    kit.log(
      redact(
        `${repo}: ended Job container ${describeRemaining(c, kit.now())} with podman rm --force, its run being completed`,
        kit.secrets(),
      ),
    );
  }
  return ids.filter((id) => !ended.has(id));
}

/**
 * Ends the work the closed Issues left behind, then waits for it. Closing an Issue does not stop
 * a stage that is already running (Proposal R4.12, R4.13), so first every unfinished workflow run
 * of the repository gets a cancel (a 409, the run already finished, is accepted), whether or not a
 * Job container runs. Then, on a `podman events` stream opened before the list, it waits up to
 * `deadlineMs` for every running Job container of the repository to end; once `forceAfterMs` has
 * passed with containers left, the runs that ignored the plain cancel get one force-cancel. Right
 * after the list, and again before the force-cancel, a container whose run GitHub already reports
 * as completed is removed by the harness itself (see `endCompleted`). At the deadline it fails naming each remaining container's Issue, run, run name and status (the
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
    const failures = new Map<string, string>();
    let running = await runningJobContainers(kit.exec, repo);
    if (!running.length) return;
    running = await endCompleted(kit, repo, running, failures);
    if (!running.length) return;
    kit.log(`${repo}: waiting for ${running.length} Job container(s) to end`);
    const first = Math.min(forceAfterMs, deadlineMs);
    let left = await watch.diedBy(running, first, what);
    if (left.length && deadlineMs > first) {
      // A run cancelled above may now be completed while its container outlived it.
      left = await endCompleted(kit, repo, left, failures);
      if (!left.length) return;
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
      const removal = failures.get(id);
      remaining.push({ id, projection, run: await readRun(kit, projection), ...(removal === undefined ? {} : { removal }) });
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

function entries(files: FixtureFile[]): (TreeEntry | TreeDeletion)[] {
  return files.map((f) =>
    'delete' in f
      ? { path: f.path, delete: true }
      : 'symlink' in f
        ? { path: f.path, mode: '120000', content: f.symlink }
        : { path: f.path, mode: '100644', content: f.content },
  );
}

/** A repository ruleset as "Get a repository ruleset" returns it; `bypass_actors` only to a caller who may edit it. */
export interface RulesetDetail {
  id: number;
  name: string;
  target?: string;
  enforcement?: string;
  conditions?: unknown;
  rules?: unknown[];
  bypass_actors?: unknown[];
}

/** The fields a restore writes back and its read-back compares. */
export const RULESET_FIELDS = ['enforcement', 'target', 'conditions', 'rules', 'bypass_actors'] as const;

/** The update body that keeps every field of the ruleset as read, with `enforcement` set. */
export function rulesetBody(d: RulesetDetail, enforcement: string | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = { name: d.name };
  for (const k of RULESET_FIELDS) if (d[k] !== undefined) body[k] = d[k];
  if (enforcement !== undefined) body.enforcement = enforcement;
  return body;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const label = (d: { id: number; name?: string }) => `ruleset "${d.name ?? 'name unread'}" (id ${d.id})`;

/**
 * Puts each disabled ruleset back as it was read and reads it back. Returns one problem per
 * ruleset whose restore failed or that reads back different from the original.
 */
async function restoreRulesets(gh: GitHub, repo: string, originals: RulesetDetail[]): Promise<string[]> {
  const problems: string[] = [];
  for (const o of originals) {
    const path = `/repos/${repo}/rulesets/${o.id}`;
    try {
      await gh.rest('PUT', path, rulesetBody(o, o.enforcement));
      const { data: got } = await gh.rest<RulesetDetail>('GET', path);
      for (const k of RULESET_FIELDS) {
        if (!isDeepStrictEqual(got?.[k], o[k]))
          problems.push(
            `${label(o)} reads back ${k} ${JSON.stringify(got?.[k] ?? null)} after the restore, expected ${JSON.stringify(o[k] ?? null)}; it may be left disabled`,
          );
      }
    } catch (error) {
      problems.push(
        `restoring ${label(o)} to enforcement ${String(o.enforcement)} failed: ${errorText(error)}; it may be left disabled`,
      );
    }
  }
  return problems;
}

/**
 * Fast-forwards main to `sha`, a fixture commit already created on main's current head (the
 * fixture content, or the hold workflow's add or remove). With no rule covering main (no ruleset, or the
 * private peer whose plan has none, Proposal R3.55) the ref update is sent directly. Otherwise
 * every repository ruleset covering main, init's default-branch ruleset (R5.76) among them, is
 * set to `disabled` only for the one ref update, then put back as read and read back, whatever
 * the update did. Nothing else waits inside that window, and no bypass actor is added, so
 * Core's own merges stay held to the ruleset. The caller must hold no Nibfin stage that can
 * merge while it runs. Rules from a source other than the repository are refused before any write.
 */
export async function moveMainPastRulesets(gh: GitHub, repo: string, sha: string): Promise<void> {
  const what = `fast-forwarding main to the fixture commit ${sha}`;
  const rules: BranchRule[] = await branchRules(gh, repo);
  if (!rules.length) {
    try {
      await fastForwardMain(gh, repo, sha);
    } catch (error) {
      throw new Error(`${repo}: ${what} was refused: ${errorText(error)}; no ruleset covers main`, { cause: error });
    }
    return;
  }
  const foreign = rules.filter((r) => (r.ruleset_source_type ?? 'Repository') !== 'Repository');
  if (foreign.length)
    throw new Error(
      `${repo}: main is covered by rules the harness cannot change: ${foreign.map((r) => `${r.type} of ruleset ${r.ruleset_id} from ${String(r.ruleset_source_type)} ${String(r.ruleset_source ?? '')}`.trim()).join('; ')}; ${what} was not attempted`,
    );
  const originals: RulesetDetail[] = [];
  for (const id of [...new Set(rules.map((r) => r.ruleset_id))])
    originals.push((await gh.rest<RulesetDetail>('GET', `/repos/${repo}/rulesets/${id}`)).data);
  const covering = describeRulesets(rules, originals);

  const disabled: RulesetDetail[] = [];
  let failure: Error | undefined;
  let allDisabled = false;
  try {
    for (const o of originals) {
      // Listed before the PUT: a disable that gets no response may still have applied.
      disabled.push(o);
      await gh.rest('PUT', `/repos/${repo}/rulesets/${o.id}`, rulesetBody(o, 'disabled'));
    }
    allDisabled = true;
    await fastForwardMain(gh, repo, sha);
  } catch (error) {
    failure = new Error(
      allDisabled
        ? `${repo}: ${what} was refused: ${errorText(error)}; covering main: ${covering}; the harness had disabled them for this write`
        : `${repo}: disabling ${label(disabled.at(-1) as RulesetDetail)} for ${what} failed: ${errorText(error)}; main was not written; covering main: ${covering}`,
      { cause: error },
    );
  }
  const problems = await restoreRulesets(gh, repo, disabled);
  if (problems.length)
    throw new Error(
      `${repo}: after ${what}, ${problems.join('; ')}${failure ? `; the write itself also failed: ${failure.message}` : ''}`,
      { cause: failure },
    );
  if (failure) throw failure;
}

/** Makes main's tree the baseline plus exactly `files`; returns main's tree and commit as read back. */
async function writeContent(kit: Kit, repo: string, files: FixtureFile[]): Promise<{ tree: string; commit: string }> {
  const base = baselineOf(kit, repo);
  const head = await mainHead(kit.github, repo);
  if (!head) throw new Error(`${repo}: branch main does not exist`);
  const tree = files.length ? await createTree(kit.github, repo, entries(files), base.tree) : base.tree;
  if (head.tree !== tree) {
    // The commit object exists before any ruleset is touched, so only the ref update is inside the window.
    const commit = await createCommit(
      kit.github,
      repo,
      tree,
      head.commit,
      `nibfin-e2e fixture: ${files.map((f) => f.path).join(', ') || 'baseline'}`,
    );
    await moveMainPastRulesets(kit.github, repo, commit);
  }
  const after = await mainHead(kit.github, repo);
  if (after?.tree !== tree)
    throw new Error(`${repo}: main's tree reads back ${String(after?.tree)}, expected the fixture tree ${tree}`);
  return { tree, commit: after.commit };
}

/**
 * Only the content phase of prepareFixture: makes main the baseline plus exactly `files` and
 * returns main's tree and commit as read back. It is for a scenario that already ran
 * prepareFixture in the same run and keeps that state (closed Issues, idle Runners, cleared
 * settings), and only changes the content between its own cases. While it writes, the caller
 * must hold no Nibfin stage that can merge: a ruleset covering main is disabled for the one
 * ref update (see `moveMainPastRulesets`), and its Jobs still in flight must open no pull request.
 */
export async function writeFixtureContent(
  kit: Kit,
  repo: string,
  files: FixtureFile[],
): Promise<{ tree: string; commit: string }> {
  return writeContent(kit, repo, files);
}

/** A file to change or add on main by `writeMainFiles`. */
export interface MainFile {
  path: string;
  content: string;
}

/** A file to remove from main by `writeMainFiles`; removing a file main does not have is no change. */
export interface MainDeletion {
  path: string;
  delete: true;
}

const isDeletion = (f: MainFile | MainDeletion): f is MainDeletion => 'delete' in f && f.delete === true;

/**
 * Changes, adds or removes `files` on main by one commit on main's current head, leaving every
 * other path as it is. It reads main first and writes nothing when main already has the wanted
 * state (each file present with the wanted content, each deletion absent), so a repeat after a
 * lost response writes at most once. The tree and commit objects are created before main is
 * moved; main is then fast-forwarded through `moveMainPastRulesets`, so a ruleset covering main
 * (init's, Proposal R5.76) is disabled only for that one ref update and is restored and read
 * back. The Contents API is not used because such a ruleset refuses it. Every failure says
 * whether main was written, and the wanted state is read back after the write. The caller must
 * hold no Nibfin stage that can merge while it runs.
 */
export async function writeMainFiles(
  gh: GitHub,
  repo: string,
  files: (MainFile | MainDeletion)[],
  message: string,
): Promise<void> {
  const notWritten = (paths: string, error: unknown) =>
    new Error(`${repo}: ${paths} could not be written to main; main was not written: ${errorText(error)}`, {
      cause: error,
    });
  const changed: (MainFile | MainDeletion)[] = [];
  try {
    for (const f of files) {
      const now = await readFile(gh, repo, f.path);
      if (isDeletion(f) ? now !== undefined : now?.text !== f.content) changed.push(f);
    }
  } catch (error) {
    throw notWritten(files.map((f) => f.path).join(', '), error);
  }
  if (!changed.length) return;
  const paths = changed.map((f) => f.path).join(', ');
  let head: { tree: string; commit: string };
  let commit: string;
  try {
    const read = await mainHead(gh, repo);
    if (!read) throw new Error('branch main does not exist');
    head = read;
    const entries: (TreeEntry | TreeDeletion)[] = changed.map((f) =>
      isDeletion(f) ? { path: f.path, delete: true } : { path: f.path, mode: '100644', content: f.content },
    );
    const tree = await createTree(gh, repo, entries, head.tree);
    commit = await createCommit(gh, repo, tree, head.commit, message);
  } catch (error) {
    throw notWritten(paths, error);
  }
  try {
    await moveMainPastRulesets(gh, repo, commit);
  } catch (error) {
    let written: string;
    try {
      const now = await mainHead(gh, repo);
      written =
        now?.commit === commit
          ? `main was written: it is at the commit ${commit}`
          : now?.commit === head.commit
            ? `main was not written: it is still at ${head.commit}`
            : `main is at ${String(now?.commit)}, neither the commit ${commit} nor the head ${head.commit} it started from`;
    } catch (readError) {
      written = `whether main was written is unknown: reading main afterwards failed: ${errorText(readError)}`;
    }
    throw new Error(`${repo}: ${paths} could not be written to main; ${written}; ${errorText(error)}`, {
      cause: error,
    });
  }
  const wasWritten = `main was written: it is at the commit ${commit}`;
  for (const f of changed) {
    let after: Awaited<ReturnType<typeof readFile>>;
    try {
      after = await readFile(gh, repo, f.path);
    } catch (error) {
      throw new Error(`${repo}: ${wasWritten}, but reading ${f.path} back failed: ${errorText(error)}`, {
        cause: error,
      });
    }
    if (isDeletion(f) ? after !== undefined : after?.text !== f.content)
      throw new Error(
        isDeletion(f)
          ? `${repo}: after removing ${f.path} from main, it reads back present; ${wasWritten}`
          : `${repo}: after writing ${f.path} to main, it reads back ${after ? 'with other content' : 'absent'}; ${wasWritten}`,
      );
  }
}

/**
 * Puts the sandbox into a state that depends only on the arguments, in four phases that
 * each must succeed before the next: quiesce (no open Issue, the repository's unfinished workflow runs
 * cancelled, no running Job container,
 * then a wait of up to DEADLINE.quiesce for every Runner the `nibfin` step added to be online and idle,
 * and every Runner's `.env` on the expected provider), clear settings (library variables and `e2e-` rulesets),
 * content (main = baseline + `files`, written past any ruleset covering main, such as init's,
 * which stays as init configured it; see `moveMainPastRulesets`), then the fixture ruleset. Every fixture runs it first.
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
  // 2. Clear settings: only the library variables and `e2e-` rulesets; any other ruleset, such
  // as init's, stays and the content write passes it for the one ref update.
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
