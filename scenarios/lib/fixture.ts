import { isDeepStrictEqual } from 'node:util';
import {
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
import { readFile, removeAdded } from './github.ts';
import type { RepoRefs } from './github.ts';
import { inspect, runningJobContainers, watchJobContainers } from './containers.ts';
import type { Projection } from './containers.ts';
import { baselineOf } from './kit.ts';
import type { Kit } from './kit.ts';
import { requireProvider } from './runner-env.ts';
import type { SandboxProvider } from './runner-env.ts';
import { waitForIdleRunners, withRunnerHistory } from './runners.ts';
import { DEADLINE, remoteWait } from './waits.ts';

export { waitForIdleRunners } from './runners.ts';

/**
 * Repository variables the library manages; any other variable is never touched. Nibfin reads none
 * of them: NIBFIN_MODEL is set only to show that a Repository variable chooses no model (Proposal
 * R6.28). The model and the container limits belong to nibfin-host's settings (`runner-env.ts`).
 */
export const LIBRARY_VARIABLES = ['NIBFIN_MODEL'] as const;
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
   * The provider every Runner slot must be on before the fixture is written: `scripted`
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
  /** Why the harness's `podman stop` failed, when it tried to stop the container. */
  stop?: string;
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

/** One container's part of the quiesce timeout: id, Issue, Nibfin job, stage and running time. */
export function describeRemaining(c: RemainingContainer, nowMs: number): string {
  const id = c.id.slice(0, 12);
  const p = c.projection;
  const stop = c.stop === undefined ? '' : `, podman stop failed: ${c.stop}`;
  if (!p) return `${id}: already gone when inspected${stop}`;
  const issue = p.issue ? `Issue #${p.issue}` : 'Issue unread';
  const job = p.job ? `job ${p.job}` : 'job unread';
  const stage = p.stage ? `stage ${p.stage}` : 'stage unread';
  const started = p.startedAt ? Date.parse(p.startedAt) : Number.NaN;
  const running = Number.isFinite(started) ? `running ${duration(nowMs - started)}` : 'running time unread';
  return `${id}: ${issue}, ${job}, ${stage}, ${running}${stop}`;
}

/** The full quiesce timeout message; the prefix is the one the quiesce wait always used. */
export function quiesceTimeout(
  repo: string,
  deadlineMs: number,
  remaining: RemainingContainer[],
  cancelled: number[],
  nowMs: number,
): string {
  return [
    `timed out after ${Math.round(deadlineMs / 1000)} s waiting for the earlier Job containers of ${repo} to end (${remaining.length} container(s)): ${remaining.map((c) => describeRemaining(c, nowMs)).join('; ')}`,
    `cancel requested for runs ${cancelled.length ? cancelled.join(', ') : 'none'}`,
  ].join('; ');
}

/**
 * Stops, with `podman stop`, each of `ids` that runs an agent stage (its container carries a
 * provider label). nibfin-host then reports the exit, acknowledges the job to the Worker and
 * removes the container itself; removing the container under it could leave the job held instead.
 * `route` and `finish` end by themselves within moments, and a container that is gone or cannot be
 * inspected is left alone. Each container stopped is logged. Returns why a stop failed, by id.
 */
async function stopAgentStages(kit: Kit, repo: string, ids: string[]): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  for (const id of ids) {
    const projection = await inspect(kit.exec, id);
    if (!projection?.provider) continue;
    const r = await kit.exec(['podman', 'stop', id]);
    if (r.code !== 0) failures.set(id, `exited ${r.code}: ${r.stderr.trim().slice(-2000)}`);
    else
      kit.log(
        redact(`${repo}: stopped Job container ${describeRemaining({ id, projection }, kit.now())} with podman stop`, kit.secrets()),
      );
  }
  return failures;
}

/**
 * Ends the work the closed Issues left behind, then waits for it. Closing an Issue does not stop
 * a stage that is already running (Proposal R4.12). First every unfinished workflow run of the
 * repository, which is the sandbox's own CI and CD, gets one cancel (a 409, the run already
 * finished, is accepted). Then, on a `podman events` stream opened before the list, the running
 * agent stages are stopped (`stopAgentStages`; no workflow run stands behind them to cancel) and
 * it waits up to `deadlineMs` for every listed Job container to end. At the deadline it fails
 * naming each remaining container's Issue, job, stage, running time and failed stop.
 */
export async function quiesceContainers(kit: Kit, repo: string, deadlineMs: number = DEADLINE.quiesce): Promise<void> {
  const cancelled: number[] = [];
  for (const run of await unfinishedRuns(kit.github, repo)) {
    await cancelRun(kit, repo, run);
    cancelled.push(run.id);
  }
  const watch = watchJobContainers(kit, repo);
  try {
    const running = await runningJobContainers(kit.exec, repo);
    if (!running.length) return;
    const failures = await stopAgentStages(kit, repo, running);
    kit.log(`${repo}: waiting for ${running.length} Job container(s) to end`);
    const left = await watch.diedBy(running, deadlineMs, `the earlier Job containers of ${repo} to end`);
    if (!left.length) return;
    const remaining: RemainingContainer[] = [];
    for (const id of left) remaining.push({ id, projection: await inspect(kit.exec, id), stop: failures.get(id) });
    throw new Error(redact(quiesceTimeout(repo, deadlineMs, remaining, cancelled, kit.now()), kit.secrets()));
  } finally {
    watch.stop();
  }
}

/** Closes every open Issue of the repository, so no further stage starts, and ends the work already running (`quiesceContainers`). */
export async function quiesceSandbox(kit: Kit, repo: string, deadlineMs?: number): Promise<void> {
  await quiesceSandboxClosing(kit, repo, deadlineMs);
}

/** `quiesceSandbox`, returning the numbers of the Issues its close targeted, for a caller that confirms them afterwards (`settleOpenIssues`). */
export async function quiesceSandboxClosing(kit: Kit, repo: string, deadlineMs?: number): Promise<number[]> {
  const closed = await closeOpenIssues(kit, repo);
  await quiesceContainers(kit, repo, deadlineMs);
  return closed;
}

/** One Issue as `GET /repos/{repo}/issues/{n}` reads it. */
export interface IssueRead {
  number: number;
  state: string;
  state_reason?: string | null;
  user?: { login?: string } | null;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
}

/** An Issue still open when `settleOpenIssues` gave up: its last read and whether the quiesce's own close targeted it. */
export interface StillOpenIssue {
  read: IssueRead;
  targetedByQuiesce: boolean;
}

/** One Issue's state, reason, author and times, for a log line or a failure message. */
export function describeIssueRead(r: IssueRead, targetedByQuiesce: boolean): string {
  const times = [`created_at ${r.created_at ?? 'unread'}`, `updated_at ${r.updated_at ?? 'unread'}`];
  if (r.closed_at) times.push(`closed_at ${r.closed_at}`);
  return `#${r.number} (state ${r.state}, state_reason ${r.state_reason ?? 'none'}, author ${r.user?.login ?? 'unread'}, ${times.join(', ')}, ${targetedByQuiesce ? 'closed by the quiesce' : "not in the quiesce's listing"})`;
}

/**
 * Confirms each Issue the open listing still shows by reading it on its own. An Issue that reads
 * `closed` is a stale listing entry. One that reads `open` is closed again and read back until it
 * reads `closed` or `deadlineMs` passes. Returns the Issues still open at the deadline, with their
 * last read; an empty list means none is really open. A failed read or close, or an abort, ends it
 * with its own error.
 */
export async function settleOpenIssues(
  kit: Kit,
  repo: string,
  closedByQuiesce: number[],
  deadlineMs: number = DEADLINE.issueSettle,
): Promise<StillOpenIssue[]> {
  const listed = (await kit.github.list<Issue>(`/repos/${repo}/issues?state=open`)).filter(
    (i) => i.pull_request === undefined,
  );
  if (!listed.length) return [];
  const say = (text: string) => kit.log(redact(text, kit.secrets()));
  const targeted = (n: number) => closedByQuiesce.includes(n);
  const read = async (n: number) => (await kit.github.rest<IssueRead>('GET', `/repos/${repo}/issues/${n}`)).data;
  const pending = new Map<number, IssueRead>();
  for (const { number } of listed) {
    const r = await read(number);
    if (r.state === 'closed')
      say(
        `${repo}: stale listing entry ${describeIssueRead(r, targeted(number))}: the listing showed it open, but it reads closed`,
      );
    else pending.set(number, r);
  }
  if (!pending.size) return [];
  try {
    await remoteWait(
      kit,
      `the Issues ${[...pending.keys()].map((n) => `#${n}`).join(', ')} of ${repo} to read closed after being closed again`,
      deadlineMs,
      SETTLE_INTERVAL_MS,
      async () => {
        for (const n of [...pending.keys()]) {
          await close(kit, repo, n);
          const r = await read(n);
          if (r.state === 'closed') {
            pending.delete(n);
            say(`${repo}: re-closed ${describeIssueRead(r, targeted(n))}`);
          } else pending.set(n, r);
        }
        return pending.size ? undefined : true;
      },
    );
    return [];
  } catch (error) {
    if (kit.signal?.aborted || !(error instanceof Error) || !error.message.startsWith('timed out after')) throw error;
    return [...pending].map(([n, r]) => ({ read: r, targetedByQuiesce: targeted(n) }));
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
 * fixture content). With no rule covering main (no ruleset, or the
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

/** How often main is re-read while it settles on the fixture commit after the fast-forward. */
const SETTLE_INTERVAL_MS = 2000;

interface CommitRead {
  parents?: { sha: string }[];
  commit?: { message?: string; author?: { name?: string; date?: string | null } | null };
  author?: { login?: string } | null;
}
interface CompareRead {
  status?: string;
  ahead_by?: number;
  behind_by?: number;
}

/**
 * The error for a main that did not settle on the fixture commit: names main's head as last read,
 * that head's parents, message and author, whether it contains the fixture commit and which case
 * this is. A failing extra read is named in the message; the mismatch is always reported.
 */
async function unsettledMain(
  kit: Kit,
  repo: string,
  fixture: { commit: string; tree: string; parent: string },
  last: { commit: string; tree: string } | undefined,
  reads: number,
  startedAt: number,
): Promise<Error> {
  const gh = kit.github;
  const failed: unknown[] = [];
  const readErrors: string[] = [];
  const read = async <T>(what: string, path: string): Promise<T | undefined> => {
    try {
      return (await gh.rest<T>('GET', path)).data;
    } catch (error) {
      failed.push(error);
      readErrors.push(`reading ${what} failed: ${errorText(error)}`);
      return undefined;
    }
  };
  const seconds = Math.round((kit.now() - startedAt) / 100) / 10;
  const mismatch = `${repo}: main did not settle on the fixture commit ${fixture.commit} (tree ${fixture.tree}) after ${reads} reads over ${seconds} s`;
  if (!last) {
    return new Error(
      `${mismatch}; main does not exist as last read; this is a foreign write or a deleted branch; find who removed main in the sandbox before rerunning`,
    );
  }
  const c = await read<CommitRead>(`main's head ${last.commit}`, `/repos/${repo}/commits/${last.commit}`);
  const cmp = await read<CompareRead>(
    `the comparison of ${fixture.commit} with ${last.commit}`,
    `/repos/${repo}/compare/${fixture.commit}...${last.commit}?per_page=1`,
  );
  const who = c?.commit?.author?.name ?? 'unknown author';
  const login = c?.author?.login ? ` [${c.author.login}]` : '';
  const head = c
    ? `parents ${(c.parents ?? []).map((p) => p.sha).join(', ') || 'none'}, "${excerpt(String(c.commit?.message ?? '').split('\n')[0] ?? '', 120, kit.secrets())}" by ${who}${login} at ${String(c.commit?.author?.date ?? 'unknown date')}`
    : 'its parents, message and author could not be read';
  const ancestor =
    cmp?.status === undefined
      ? 'whether the fixture commit is an ancestor of it is unknown'
      : cmp.status === 'ahead' || cmp.status === 'identical'
        ? 'the fixture commit is an ancestor of main\'s head'
        : 'the fixture commit is not an ancestor of main\'s head';
  const compare = cmp?.status === undefined ? '' : ` (compare: ${cmp.status}, ahead_by ${String(cmp.ahead_by)}, behind_by ${String(cmp.behind_by)})`;
  let kind: string;
  if (last.commit === fixture.parent)
    kind =
      "main is still behind, at the fixture commit's parent: the branch read lagged or the ref update did not apply; rerun, and if it repeats check the ref update against GitHub's status";
  else if (cmp?.status === 'ahead')
    kind =
      'main moved past the fixture commit: a later write on top of it; find which process wrote to the sandbox during the fixture write, the caller must hold no stage that can merge';
  else if (cmp?.status === undefined)
    kind = 'the case is undetermined because the comparison could not be read; find the writer of main\'s head before rerunning';
  else
    kind =
      'main is on a commit that does not contain the fixture commit: a foreign write; find the writer of that commit (author above) and stop it before rerunning';
  const extra = readErrors.length ? `; ${readErrors.join('; ')}` : '';
  return new Error(
    redact(
      `${mismatch}; main's head as last read is ${last.commit} (tree ${last.tree}), ${head}; ${ancestor}${compare}; ${kind}${extra}`,
      kit.secrets(),
    ),
    { cause: failed[0] },
  );
}

/** Makes main's tree the baseline plus exactly `files`; returns main's tree and commit as read back. */
async function writeContent(kit: Kit, repo: string, files: FixtureFile[]): Promise<{ tree: string; commit: string }> {
  const base = baselineOf(kit, repo);
  const head = await mainHead(kit.github, repo);
  if (!head) throw new Error(`${repo}: branch main does not exist`);
  const tree = files.length ? await createTree(kit.github, repo, entries(files), base.tree) : base.tree;
  let after: { tree: string; commit: string } | undefined;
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
    // The ref update succeeded; GitHub's branch read may still show the old head for a moment.
    const startedAt = kit.now();
    let last: { commit: string; tree: string } | undefined;
    let reads = 0;
    const read = async () => {
      reads++;
      let got: Awaited<ReturnType<typeof mainHead>>;
      try {
        got = await mainHead(kit.github, repo);
      } catch (error) {
        throw new Error(
          `${repo}: reading main after fast-forwarding it to the fixture commit ${commit} failed: ${errorText(error)}`,
          { cause: error },
        );
      }
      last = got;
      return got?.commit === commit ? got : undefined;
    };
    try {
      // The first read comes before any abort check, so a write that settles at once is accepted
      // even after the scenario's budget ran out (cleanup writes rely on this); only re-reads honour the abort.
      const first = await read();
      let firstUsed = false;
      after =
        first ??
        (await remoteWait(
          kit,
          `main of ${repo} to be at the fixture commit ${commit}`,
          DEADLINE.mainSettle,
          SETTLE_INTERVAL_MS,
          async () => {
            // remoteWait's first call is the read already made above; only the later ones read again.
            if (!firstUsed) {
              firstUsed = true;
              return undefined;
            }
            return read();
          },
        ));
    } catch (error) {
      if (kit.signal?.aborted || !(error instanceof Error) || !error.message.startsWith('timed out after')) throw error;
      throw await unsettledMain(kit, repo, { commit, tree, parent: head.commit }, last, reads, startedAt);
    }
  } else after = await mainHead(kit.github, repo);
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

/**
 * Undoes what `init` runs left in a repository since `before`: closes the pull requests and
 * deletes the branches added (`removeAdded`), and puts main's tree back to the baseline
 * (`writeFixtureContent`, whose conditions on the caller apply). Each part runs even when the
 * other fails, and each reads its result back. Returns what is left; an empty list means clean.
 */
export async function removeInitWrites(kit: Kit, repo: string, before: RepoRefs): Promise<string[]> {
  const left: string[] = [];
  try {
    left.push(...(await removeAdded(kit.github, repo, before)));
  } catch (error) {
    left.push(`${repo}: removing the added pull requests and branches failed: ${errorText(error)}`);
  }
  try {
    await writeFixtureContent(kit, repo, []);
  } catch (error) {
    left.push(`${repo}: putting main back to the baseline failed: ${errorText(error)}`);
  }
  return left;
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
 * cancelled, its agent stages stopped, no running Job container, then a wait of up to
 * DEADLINE.quiesce for every Runner slot the `nibfin` step added to be idle on a connected
 * nibfin-host with no running or held job, and every slot on the expected provider), clear
 * settings (library variables and `e2e-` rulesets),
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
  // 1. Quiesce. The one nibfin-host serves both sandboxes, whatever `repo` is.
  await quiesceSandbox(kit, repo);
  // A failure here names an earlier scenario's recorded loss of an Owner slot, or a failed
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
 * variables back; the repository's other variables are kept. It throws,
 * naming the repository and each library variable still present with its value, if any remains.
 */
export async function clearLibraryVariables(kit: Kit, repo: string): Promise<void> {
  await setVariables(kit, repo, {});
}

/** Deletes the `e2e-` rulesets of a repository (tidiness; the next prepareFixture does it too). */
export async function deleteE2eRulesets(kit: Kit, repo: string): Promise<void> {
  await clearE2eRulesets(kit, repo);
}

/** Opens a fixture Issue with `scope`, assigned only to `assignee` (the sandbox owner unless given), and returns its number. */
export async function openFixture(
  kit: Pick<Kit, 'github' | 'log'>,
  repo: string,
  title: string,
  body: string,
  assignee: string = repo.split('/')[0] as string,
): Promise<number> {
  const { data } = await kit.github.rest<{ number: number }>('POST', `/repos/${repo}/issues`, {
    title,
    body,
    labels: ['scope'],
    assignees: [assignee],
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

export async function close(kit: Pick<Kit, 'github'>, repo: string, n: number): Promise<void> {
  await kit.github.rest('PATCH', `/repos/${repo}/issues/${n}`, { state: 'closed', state_reason: 'not_planned' });
}

/** Opens a closed Issue again; repeating it changes nothing. */
export async function reopen(kit: Pick<Kit, 'github'>, repo: string, n: number): Promise<void> {
  await kit.github.rest('PATCH', `/repos/${repo}/issues/${n}`, { state: 'open', state_reason: 'reopened' });
}

export async function addLabel(kit: Pick<Kit, 'github'>, repo: string, n: number, label: string): Promise<void> {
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
