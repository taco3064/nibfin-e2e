import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { Visibility } from './config.ts';
import { GitHubError, GitHubNoResponse, type GitHub } from './github.ts';

export interface TemplateFile {
  /** Path relative to the template root, with `/` separators. */
  path: string;
  content: Buffer;
}

/** Reads every file under the template directory, sorted by path. */
export function readTemplate(dir: string): TemplateFile[] {
  const out: TemplateFile[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push({ path: relative(dir, p).split(sep).join('/'), content: readFileSync(p) });
      else throw new Error(`sandbox template: ${p} is not a regular file`);
    }
  };
  walk(dir);
  if (!out.length) throw new Error(`sandbox template ${dir} is empty`);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function gitObject(type: string, body: Buffer): Buffer {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]))
    .digest();
}

/** The git tree sha of the files as regular (100644) blobs, computed locally so a clean sandbox needs no write. */
export function treeSha(files: TemplateFile[]): string {
  type Dir = Map<string, Buffer | Dir>;
  const root: Dir = new Map();
  for (const f of files) {
    const parts = f.path.split('/');
    let d = root;
    for (const part of parts.slice(0, -1)) {
      let next = d.get(part);
      if (!(next instanceof Map)) d.set(part, (next = new Map()));
      d = next;
    }
    d.set(parts[parts.length - 1] as string, f.content);
  }
  const hash = (d: Dir): Buffer => {
    const entries = [...d].map(([name, v]) => ({ name, v, key: v instanceof Map ? name + '/' : name }));
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
    const body = entries.map(({ name, v }) =>
      v instanceof Map
        ? Buffer.concat([Buffer.from(`40000 ${name}\0`), hash(v)])
        : Buffer.concat([Buffer.from(`100644 ${name}\0`), gitObject('blob', v)]),
    );
    return gitObject('tree', Buffer.concat(body));
  };
  return hash(root).toString('hex');
}

const ref = (branch: string) => branch.split('/').map(encodeURIComponent).join('/');

/** Repository settings the reset converges; other settings (for example Issue creation) are left as they are. */
export function knownSettings(visibility: Visibility): Record<string, string | boolean> {
  return {
    visibility,
    default_branch: 'main',
    allow_merge_commit: true,
    allow_squash_merge: true,
    allow_rebase_merge: true,
    delete_branch_on_merge: false,
    pull_request_creation_policy: 'collaborators_only',
  };
}

export interface Ruleset {
  id: number;
  name: string;
  /** `active`, `evaluate` or `disabled`, as GitHub lists it. */
  enforcement?: string;
}

/** Whether a 403 message from the rules API means the plan has no rulesets (Proposal R3.55). */
export const planHasNoRulesets = (message: string): boolean => /Upgrade to GitHub Pro/i.test(message);

/** Rulesets of the repository; a private repository on a plan without rulesets has none (Proposal R3.55). */
export async function rulesets(gh: GitHub, repo: string): Promise<Ruleset[]> {
  const r = await gh.rest<Ruleset[] | { message?: string }>(
    'GET',
    `/repos/${repo}/rulesets?per_page=100`,
    undefined,
    [403],
  );
  if (r.status === 403) {
    const message = (r.data as { message?: string }).message ?? '';
    if (planHasNoRulesets(message)) return [];
    throw new Error(`GitHub GET /repos/${repo}/rulesets returned 403: ${message}`);
  }
  return r.data as Ruleset[];
}

/** One rule that applies to a branch, as GitHub's "Get rules for a branch" returns it. */
export interface BranchRule {
  type: string;
  ruleset_id: number;
  /** `Repository` for a repository ruleset; an organization ruleset names another source. */
  ruleset_source_type?: string;
  ruleset_source?: string;
  parameters?: Record<string, unknown>;
}

/**
 * Every active rule that applies to the branch. GitHub evaluates the ruleset conditions
 * (`~DEFAULT_BRANCH`, patterns) itself and leaves out rulesets whose enforcement is
 * `evaluate` or `disabled`. A private repository on a plan without rulesets has none
 * (Proposal R3.55); any other 403 throws. It pages by hand, because `gh.list` cannot accept a 403.
 */
export async function branchRules(gh: GitHub, repo: string, branch = 'main'): Promise<BranchRule[]> {
  const base = `/repos/${repo}/rules/branches/${ref(branch)}`;
  const out: BranchRule[] = [];
  for (let page = 1; ; page++) {
    const r = await gh.rest<BranchRule[] | { message?: string }>(
      'GET',
      `${base}?per_page=100&page=${page}`,
      undefined,
      [403],
    );
    if (r.status === 403) {
      const message = String((r.data as { message?: unknown } | undefined)?.message ?? '');
      if (planHasNoRulesets(message)) return [];
      throw new Error(`GitHub GET ${base} returned 403: ${message}`);
    }
    if (!Array.isArray(r.data)) throw new Error(`GitHub GET ${base}: expected a list`);
    out.push(...r.data);
    if (r.data.length < 100) return out;
  }
}

/** A status check a ruleset requires before merging. */
export interface RequiredCheck {
  context: string;
  integration_id?: number;
  ruleset_id: number;
}

/** The status checks the `required_status_checks` rules name, each context and integration once. */
export function requiredChecks(rules: BranchRule[]): RequiredCheck[] {
  const out: RequiredCheck[] = [];
  for (const rule of rules) {
    if (rule.type !== 'required_status_checks') continue;
    const list = rule.parameters?.required_status_checks;
    if (!Array.isArray(list)) continue;
    for (const c of list as ({ context?: unknown; integration_id?: unknown } | null)[]) {
      if (typeof c?.context !== 'string') continue;
      const context = c.context;
      const integration = typeof c.integration_id === 'number' ? c.integration_id : undefined;
      if (out.some((o) => o.context === context && o.integration_id === integration)) continue;
      out.push(
        integration === undefined
          ? { context, ruleset_id: rule.ruleset_id }
          : { context, integration_id: integration, ruleset_id: rule.ruleset_id },
      );
    }
  }
  return out;
}

/**
 * Each ruleset the rules name, as `ruleset "<name>" (id <id>, enforcement <e>): <rule types>`,
 * with the name and enforcement taken from `known` (a listing or the rulesets' details).
 */
export function describeRulesets(
  rules: BranchRule[],
  known: { id: number; name?: string; enforcement?: string }[],
): string {
  const ids = [...new Set(rules.map((r) => r.ruleset_id))];
  if (!ids.length) return 'no ruleset covers main';
  return ids
    .map((id) => {
      const k = known.find((x) => x.id === id);
      const types = [...new Set(rules.filter((r) => r.ruleset_id === id).map((r) => r.type))].join(', ');
      return `ruleset "${k?.name ?? 'name unread'}" (id ${id}, enforcement ${k?.enforcement ?? 'unread'}): ${types}`;
    })
    .join('; ');
}

/**
 * Classic branch protection of the branch, or undefined when it has none: GitHub answers
 * 404 for an unprotected branch (Proposal R4.39), and 403 "Upgrade to GitHub Pro" on a
 * private repository whose plan has no branch protection.
 */
export async function branchProtection(
  gh: GitHub,
  repo: string,
  branch = 'main',
): Promise<Record<string, unknown> | undefined> {
  const path = `/repos/${repo}/branches/${ref(branch)}/protection`;
  const r = await gh.rest<Record<string, unknown>>('GET', path, undefined, [403, 404]);
  if (r.status === 404) return undefined;
  if (r.status === 403) {
    const message = String((r.data as { message?: unknown } | undefined)?.message ?? '');
    if (/Upgrade to GitHub Pro/i.test(message)) return undefined;
    throw new Error(`GitHub GET ${path} returned 403: ${message}`);
  }
  return r.data;
}

interface Runner {
  id: number;
  name: string;
  status: string;
  busy: boolean;
}

interface State {
  settings: Record<string, unknown>;
  pulls: { number: number }[];
  branches: string[];
  issues: { number: number; node_id: string }[];
  labels: string[];
  secrets: string[];
  variables: string[];
  keys: { id: number; title: string }[];
  runners: Runner[];
  rulesets: Ruleset[];
  /** main has classic branch protection. */
  protection: boolean;
  tags: string[];
  mainCommit?: string;
  mainTree?: string;
}

async function listRunners(gh: GitHub, repo: string): Promise<Runner[]> {
  const runners = await gh.list<Runner>(`/repos/${repo}/actions/runners`, 'runners');
  return runners.map(({ id, name, status, busy }) => ({ id, name, status, busy: busy === true }));
}

async function read(gh: GitHub, repo: string): Promise<State> {
  const r = `/repos/${repo}`;
  const { data: settings } = await gh.rest<Record<string, unknown>>('GET', r);
  const main = await mainHead(gh, repo);
  const issues = await gh.list<{ number: number; node_id: string; pull_request?: unknown }>(`${r}/issues?state=all`);
  return {
    settings,
    pulls: await gh.list<{ number: number }>(`${r}/pulls?state=open`),
    branches: (await gh.list<{ name: string }>(`${r}/branches`)).map((b) => b.name),
    issues: issues.filter((i) => i.pull_request === undefined),
    labels: (await gh.list<{ name: string }>(`${r}/labels`)).map((l) => l.name),
    secrets: (await gh.list<{ name: string }>(`${r}/actions/secrets`, 'secrets')).map((s) => s.name),
    variables: (await gh.list<{ name: string }>(`${r}/actions/variables`, 'variables')).map((v) => v.name),
    keys: await gh.list<{ id: number; title: string }>(`${r}/keys`),
    runners: await listRunners(gh, repo),
    rulesets: await rulesets(gh, repo),
    protection: (await branchProtection(gh, repo)) !== undefined,
    mainCommit: main?.commit,
    mainTree: main?.tree,
    // matching-refs returns every match in one answer (it is not paginated).
    tags: (await gh.rest<{ ref: string }[]>('GET', `${r}/git/matching-refs/tags`)).data.map((t) =>
      t.ref.replace(/^refs\/tags\//, ''),
    ),
  };
}

function settingsDiff(state: State, visibility: Visibility): Record<string, string | boolean> {
  const diff: Record<string, string | boolean> = {};
  for (const [k, v] of Object.entries(knownSettings(visibility))) if (state.settings[k] !== v) diff[k] = v;
  return diff;
}

/**
 * What the reset knows of the Issues it deleted: the node ids whose node read confirmed them
 * gone, and the deleted Issues whose node still resolved when the wait ended.
 */
export interface IssueCheck {
  confirmed: ReadonlySet<string>;
  resolving: { number: number; node_id: string }[];
  /** Milliseconds the confirmation waited. */
  waited: number;
}

/**
 * Everything that differs from the known state; an empty list means clean. With `issues`, a
 * listed Issue whose deletion the reset confirmed by its node is not counted, since the
 * Issue listing can still show it for a while; a deleted Issue whose node still resolves is
 * reported with what was read and how long the reset waited.
 */
export function differences(
  repo: string,
  state: State,
  visibility: Visibility,
  tree: string,
  issues?: IssueCheck,
): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(settingsDiff(state, visibility))) {
    out.push(`${repo}: ${k} is ${JSON.stringify(state.settings[k])}, expected ${JSON.stringify(v)}`);
  }
  if (state.mainTree === undefined) out.push(`${repo}: branch main does not exist`);
  else if (state.mainTree !== tree)
    out.push(`${repo}: main's tree is ${state.mainTree}, expected the template tree ${tree}`);
  for (const p of state.pulls) out.push(`${repo}: pull request #${p.number} is open`);
  for (const b of state.branches) if (b !== 'main') out.push(`${repo}: branch ${b} exists`);
  const resolving = new Set(issues?.resolving.map((i) => i.node_id));
  for (const i of state.issues) {
    if (issues?.confirmed.has(i.node_id) || resolving.has(i.node_id)) continue;
    out.push(`${repo}: Issue #${i.number} exists`);
  }
  for (const i of issues?.resolving ?? []) {
    const listed = state.issues.some((x) => x.node_id === i.node_id);
    out.push(
      `${repo}: Issue #${i.number} (node ${i.node_id}) was deleted by the reset (deleteIssue reported success), but node(id:) still returned it after ${Math.round((issues?.waited ?? 0) / 1000)}s of ${ISSUE_GONE_WAIT_MS / 1000}s, and the Issue listing ${listed ? 'did' : 'did not'} return it`,
    );
  }
  for (const l of state.labels) out.push(`${repo}: label ${l} exists`);
  for (const s of state.secrets) out.push(`${repo}: Actions secret ${s} exists`);
  for (const v of state.variables) out.push(`${repo}: Actions variable ${v} exists`);
  for (const k of state.keys) out.push(`${repo}: deploy key ${k.title} exists`);
  for (const r of state.runners) out.push(`${repo}: runner registration ${r.name} (${r.status}) exists`);
  for (const r of state.rulesets) out.push(`${repo}: ruleset ${r.name} exists`);
  if (state.protection) out.push(`${repo}: branch main has branch protection`);
  for (const t of state.tags) out.push(`${repo}: tag ${t} exists`);
  return out;
}

/** One file of a tree written through the Git Data API: a regular file, or a symlink whose content is its target. */
export interface TreeEntry {
  path: string;
  mode: '100644' | '120000';
  content: string;
}

/** A path to remove from the base tree. */
export interface TreeDeletion {
  path: string;
  delete: true;
}

/**
 * Creates a tree from the entries, on top of `baseTree` when given, and returns its sha. A
 * deletion entry is sent with `sha: null`, which the Git trees API reads as "delete this path".
 * The tree POST creates a Git object only, so a client with `retry` sends it again after a
 * transient server error (see `isRepeatable`).
 */
export async function createTree(
  gh: GitHub,
  repo: string,
  entries: (TreeEntry | TreeDeletion)[],
  baseTree?: string,
): Promise<string> {
  const tree = entries.map((e) =>
    'delete' in e
      ? { path: e.path, mode: '100644', type: 'blob', sha: null }
      : { path: e.path, mode: e.mode, type: 'blob', content: e.content },
  );
  const body = baseTree === undefined ? { tree } : { base_tree: baseTree, tree };
  const { data } = await gh.rest<{ sha: string }>('POST', `/repos/${repo}/git/trees`, body);
  return data.sha;
}

/**
 * Creates a commit of the tree on `parent` and returns its sha. It moves no ref, so a client
 * with `retry` sends it again after a transient server error.
 */
export async function createCommit(
  gh: GitHub,
  repo: string,
  tree: string,
  parent: string,
  message: string,
): Promise<string> {
  const { data: commit } = await gh.rest<{ sha: string }>('POST', `/repos/${repo}/git/commits`, {
    message,
    tree,
    parents: [parent],
  });
  return commit.sha;
}

/** Fast-forwards main to the commit (`force: false`, so a moved main is refused); sent once and never resent. */
export async function fastForwardMain(gh: GitHub, repo: string, sha: string): Promise<void> {
  await gh.rest('PATCH', `/repos/${repo}/git/refs/heads/main`, { sha, force: false });
}

/** Commits the tree on `parent` (createCommit) and fast-forwards main to it (fastForwardMain). */
export async function commitOnMain(
  gh: GitHub,
  repo: string,
  tree: string,
  parent: string,
  message: string,
): Promise<string> {
  const sha = await createCommit(gh, repo, tree, parent, message);
  await fastForwardMain(gh, repo, sha);
  return sha;
}

/** main's head commit and its tree, or undefined when main does not exist. */
export async function mainHead(gh: GitHub, repo: string): Promise<{ commit: string; tree: string } | undefined> {
  const main = await gh.rest<{ commit: { sha: string; commit: { tree: { sha: string } } } }>(
    'GET',
    `/repos/${repo}/branches/main`,
    undefined,
    [404],
  );
  return main.status === 404 ? undefined : { commit: main.data.commit.sha, tree: main.data.commit.commit.tree.sha };
}

export interface SandboxDeps {
  github: GitHub;
  template: TemplateFile[];
  log(message: string): void;
  /** Milliseconds now; defaults to `Date.now`. Tests replace it with a fake clock. */
  now?: () => number;
  /** Waits the given milliseconds; defaults to a real timer. Tests replace it with a fake clock. */
  sleep?: (ms: number) => Promise<void>;
}

/** The deps' sleep, or a real timer when none is given. */
const sleeper = (deps: SandboxDeps) =>
  deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Workflow run statuses GitHub lists that have not completed. */
const UNFINISHED = ['queued', 'in_progress', 'waiting', 'pending', 'requested'] as const;
/** How long the reset waits in all for busy runner registrations to be released and refused deletes to be accepted. */
const WAIT_MS = 360_000;
/** How often the reset reads the runner registrations again while it waits. */
const POLL_MS = 10_000;
/** After this long with a registration still busy, runs that had a plain cancel get one force-cancel. */
export const FORCE_AFTER_MS = 60_000;

/** A workflow run as the harness keeps it: its id, its name (which names the Nibfin stage) and its status. */
export interface Run {
  id: number;
  name: string;
  status: string;
}

/** The sandbox's workflow runs that have not completed, one list call per status, by id. */
export async function unfinishedRuns(gh: GitHub, repo: string): Promise<Run[]> {
  const runs = new Map<number, Run>();
  for (const status of UNFINISHED) {
    for (const run of await gh.list<Run>(`/repos/${repo}/actions/runs?status=${status}`, 'workflow_runs')) {
      if (!runs.has(run.id)) runs.set(run.id, { id: run.id, name: run.name, status: run.status });
    }
  }
  return [...runs.values()];
}

/** Sends a cancel (or force-cancel) for the run and logs it; a 409 (already finished) is accepted. */
export async function cancelRun(
  deps: Pick<SandboxDeps, 'github' | 'log'>,
  repo: string,
  run: Run,
  force: boolean,
): Promise<void> {
  const kind = force ? 'force-cancel' : 'cancel';
  const r = await deps.github.rest<{ message?: string }>(
    'POST',
    `/repos/${repo}/actions/runs/${run.id}/${kind}`,
    undefined,
    [409],
  );
  const answer = r.status === 409 ? `; GitHub answered 409: ${String(r.data?.message ?? '')}` : '';
  deps.log(`${repo}: ${kind} requested for workflow run ${run.id} (${run.name}, ${run.status})${answer}`);
}

/** The in-progress job of the sandbox that GitHub reports on the runner, if any. */
async function holder(gh: GitHub, repo: string, runner: Runner): Promise<string> {
  for (const run of await unfinishedRuns(gh, repo)) {
    if (run.status !== 'in_progress') continue;
    const jobs = await gh.list<{ name: string; status: string; runner_name: string | null; html_url: string }>(
      `/repos/${repo}/actions/runs/${run.id}/jobs`,
      'jobs',
    );
    const job = jobs.find((j) => j.status === 'in_progress' && j.runner_name === runner.name);
    if (job) return `held by job "${job.name}" (${job.html_url}) of workflow run ${run.id} (${run.name})`;
  }
  return 'no in-progress job of this repository names it';
}

const ids = (list: number[]) => (list.length ? list.join(', ') : 'none');

/** GitHub's 422 wording for a registration it still counts as running a job; such a refusal is waited on. */
const RUNNING_A_JOB = /is currently running a job/;

/** One registration's delete attempts: GitHub's last refusal, its last listed state and when the attempts were sent. */
interface Refusal {
  runner: Runner;
  error: GitHubError;
  /** The refusal is GitHub's "running a job" answer, which the reset waits on; any other 422 fails it at once. */
  running: boolean;
  attempts: number;
  first: number;
  last: number;
}

/**
 * Cancels the sandbox's unfinished workflow runs, waits for no runner registration to be
 * busy, then deletes every registration. A delete GitHub refuses as "currently running a
 * job" is retried every POLL_MS, since GitHub can still count a job on a registration it
 * lists idle. The busy wait and the refusal wait share one WAIT_MS bound, measured from
 * the start of the first wait; runs that had a plain cancel get one force-cancel once
 * FORCE_AFTER_MS of it has passed. Any other 422 fails the reset at once. A registration
 * GitHub still refuses fails the reset with the runner, the job holding it, its last listed
 * state, its delete attempts, the real time waited and the next step.
 */
async function releaseRunners(deps: SandboxDeps, repo: string, initial: Runner[]): Promise<void> {
  const { github: gh, log } = deps;
  const now = deps.now ?? Date.now;
  const sleep = sleeper(deps);
  const cancelled: number[] = [];
  const forced: number[] = [];
  for (const run of await unfinishedRuns(gh, repo)) {
    await cancelRun(deps, repo, run, false);
    cancelled.push(run.id);
  }

  let runners = initial;
  // When the first wait began; every wait is bounded by WAIT_MS from here.
  let start: number | undefined;
  let forceSent = false;
  const elapsed = () => (start === undefined ? 0 : now() - start);
  // Sleeps one poll step, never past the shared bound, then reads the registrations again.
  // `holding` tells, after the re-read, whether a registration is still busy or refused.
  const poll = async (holding: () => boolean) => {
    await sleep(Math.min(POLL_MS, WAIT_MS - elapsed()));
    runners = await listRunners(gh, repo);
    // Force-cancel once, only runs that ignored a plain cancel (GitHub reserves it for
    // those), and only while a registration is still held.
    if (!forceSent && holding() && elapsed() >= FORCE_AFTER_MS) {
      forceSent = true;
      for (const run of await unfinishedRuns(gh, repo)) {
        if (!cancelled.includes(run.id)) continue;
        await cancelRun(deps, repo, run, true);
        forced.push(run.id);
      }
    }
  };

  if (runners.some((rn) => rn.busy)) {
    start = now();
    const waitedFor = runners.filter((rn) => rn.busy).map((rn) => rn.name);
    while (runners.some((rn) => rn.busy) && elapsed() < WAIT_MS) await poll(() => runners.some((rn) => rn.busy));
    const busy = runners.filter((rn) => rn.busy).map((rn) => rn.name);
    log(
      `${repo}: waited ${Math.round(elapsed() / 1000)}s for runner(s) ${waitedFor.join(', ')} to be released; ${busy.length ? `still busy: ${busy.join(', ')}` : 'released'}`,
    );
  }

  // Seconds from the start of the first wait; an attempt before any wait is at 0s.
  const at = (t: number) => (start === undefined ? 0 : Math.max(0, Math.round((t - start) / 1000)));
  const refusals = new Map<number, Refusal>();
  const hardRefusal = () => [...refusals.values()].some((f) => !f.running);
  // Sends one DELETE for the registration and records the attempt.
  const attempt = async (rn: Runner) => {
    const path = `/repos/${repo}/actions/runners/${rn.id}`;
    const t = now();
    const r = await gh.rest<{ message?: string }>('DELETE', path, undefined, [422]);
    const prior = refusals.get(rn.id);
    if (r.status !== 422) {
      if (prior)
        log(`${repo}: runner registration ${rn.name} (id ${rn.id}) deleted after ${prior.attempts + 1} attempts (${at(t)}s)`);
      refusals.delete(rn.id);
      return;
    }
    const message = String(r.data?.message ?? '');
    refusals.set(rn.id, {
      runner: rn,
      error: new GitHubError('DELETE', path, 422, message),
      running: RUNNING_A_JOB.test(message),
      attempts: (prior?.attempts ?? 0) + 1,
      first: prior?.first ?? t,
      last: t,
    });
  };

  for (const rn of runners) await attempt(rn);

  if (refusals.size && !hardRefusal()) start ??= now();
  let round = 0;
  while (refusals.size && !hardRefusal() && elapsed() < WAIT_MS) {
    // A refusal is still pending here: refusals are cleared only after the re-read below.
    await poll(() => refusals.size > 0);
    for (const f of [...refusals.values()]) {
      const listed = runners.find((rn) => rn.id === f.runner.id);
      if (listed) {
        f.runner = listed;
        continue;
      }
      refusals.delete(f.runner.id);
      log(`${repo}: runner registration ${f.runner.name} (id ${f.runner.id}) is no longer listed`);
    }
    if (!refusals.size) break;
    round++;
    const names = [...refusals.values()].map((f) => f.runner.name).join(', ');
    log(
      `${repo}: delete of runner(s) ${names} still refused as running a job; retry ${round} after ${Math.round(elapsed() / 1000)}s of ${WAIT_MS / 1000}s`,
    );
    for (const f of [...refusals.values()]) {
      await attempt(f.runner);
      if (hardRefusal()) break;
    }
  }
  if (!refusals.size) return;

  const refused = [...refusals.values()];
  const parts: string[] = [];
  for (const f of refused) {
    const { runner, error } = f;
    const observed = f.running
      ? `; last listed status ${runner.status}, busy ${runner.busy}; ${f.attempts} delete attempt(s), first at ${at(f.first)}s, last at ${at(f.last)}s`
      : '';
    parts.push(
      `${repo}: runner registration ${runner.name} (id ${runner.id}) could not be deleted: ${error.message}; ${await holder(gh, repo, runner)}${observed}`,
    );
  }
  parts.push(`cancel requested for runs ${ids(cancelled)}; force-cancel for ${ids(forced)}`);
  parts.push(`waited ${Math.round(elapsed() / 1000)}s of ${WAIT_MS / 1000}s`);
  parts.push(
    'the runner must finish its job, or its job must be cancelled or the runner released on GitHub, before the sandboxes can be reset; then rerun the sandboxes step',
  );
  throw new Error(parts.join('; '), { cause: refused[0]?.error });
}

/** Read-and-converge passes a reset makes before a write or read that keeps getting no response fails it. */
export const RESET_PASSES = 3;
/** How long a pass waits in all, after it changes the visibility, for GitHub to report the new value. */
export const VISIBILITY_WAIT_MS = 60_000;
/** How often the pass reads the visibility again while it waits. */
const VISIBILITY_POLL_MS = 3_000;
/** The pause before the pass that follows a 403 after a visibility change, so the passes do not all fall in one settling window. */
export const REFUSED_PAUSE_MS = 5_000;

/** How long a pass waits in all, after its Issue deletes, for each deleted Issue's node to read back gone. */
export const ISSUE_GONE_WAIT_MS = 60_000;
/** How often the pass reads the deleted Issues' nodes again while it waits. */
const ISSUE_GONE_POLL_MS = 3_000;

/**
 * The Issues one reset deleted, kept across its passes: `deleted` holds every Issue whose
 * deleteIssue returned success (node id → number), `confirmed` those whose node read back gone.
 */
interface DeletedIssues {
  deleted: Map<string, number>;
  confirmed: Set<string>;
}

/** A visibility change a pass sent: the value the sandbox had and the value it was set to. */
interface VisibilityChange {
  from: string;
  to: Visibility;
  /** The pass that sent it. */
  pass: number;
}

/**
 * Converges a sandbox to the known state, writing only what differs, then reads every
 * item back. Returns the remaining differences; an empty list means clean.
 * Collaborators are never touched.
 *
 * A call that gets no response (`GitHubNoResponse`: a lost connection or a timed-out
 * write) leaves its outcome on GitHub unknown, so it is never sent again blindly: the
 * reset reads the sandbox again and converges from what that read reports, so an item a
 * lost write already changed gets no second write. After RESET_PASSES passes that each
 * ended with no response, the last one fails the reset.
 *
 * GitHub can refuse writes with a 403 for a short time after the visibility changes, even
 * once it reports the new value. So after a pass of this reset has changed the visibility,
 * a 403 is handled the same way: a short pause, then a fresh read and another pass, within
 * the same RESET_PASSES. A 403 still there on the last pass fails the reset naming the
 * visibility change, GitHub's refusal and the passes made. Every other error, and a 403 in
 * a reset that changed no visibility, fails it at once.
 */
export async function resetSandbox(deps: SandboxDeps, repo: string, visibility: Visibility): Promise<string[]> {
  const tree = treeSha(deps.template);
  // The visibility change this reset sent, kept for every later pass: their fresh read
  // already shows the new value, but their 403s still follow the change.
  let changed: VisibilityChange | undefined;
  // Passes that ended with a 403 after the change.
  let refused = 0;
  // Kept across passes, so a later pass whose listing still shows a deleted Issue neither
  // deletes it again nor counts it once its node read back gone.
  const issues: DeletedIssues = { deleted: new Map(), confirmed: new Set() };
  for (let pass = 1; ; pass++) {
    try {
      const s = await read(deps.github, repo);
      return await convergePass(deps, repo, visibility, tree, s, pass, (c) => void (changed ??= c), issues);
    } catch (err) {
      if (changed && err instanceof GitHubError && err.status === 403) {
        refused++;
        const change = `visibility from ${changed.from} to ${changed.to}`;
        if (pass >= RESET_PASSES) {
          const since = pass - changed.pass + 1;
          const which = refused === since ? `each of the ${since} passes` : `${refused} of the ${since} passes`;
          throw new Error(
            `${repo}: the reset changed ${change} in pass ${changed.pass}, and ${err.message} in ${which} since then (${pass} of ${RESET_PASSES} passes made); ` +
              'the visibility read back as changed before these calls, so a 403 that keeps coming points to the token\'s permissions or an account policy rather than the change still settling; ' +
              'check the sandbox token\'s permissions on this repository, then rerun the sandboxes step',
            { cause: err },
          );
        }
        deps.log(
          `${repo}: ${err.message} after changing ${change}; reading the sandbox again and converging from what it reports (pass ${pass + 1} of ${RESET_PASSES})`,
        );
        await sleeper(deps)(REFUSED_PAUSE_MS);
        continue;
      }
      if (!(err instanceof GitHubNoResponse)) throw err;
      if (pass >= RESET_PASSES)
        throw new GitHubNoResponse(
          `${repo}: the reset got no response in each of ${RESET_PASSES} passes; last: ${err.message}`,
          { cause: err },
        );
      deps.log(
        `${repo}: ${err.message}; reading the sandbox again and converging from what it reports (pass ${pass + 1} of ${RESET_PASSES})`,
      );
    }
  }
}

/**
 * One pass of the reset: converges from the state `s` just read, then reads every item back.
 * When it changes the visibility, it tells `onVisibility` and waits for GitHub to report the
 * new value before it sends any other write. An Issue whose delete already succeeded in this
 * reset is not deleted again; before the read-back, every deleted Issue not yet confirmed is
 * read by its node until it is gone or ISSUE_GONE_WAIT_MS has passed.
 */
async function convergePass(
  deps: SandboxDeps,
  repo: string,
  visibility: Visibility,
  tree: string,
  s: State,
  pass: number,
  onVisibility: (change: VisibilityChange) => void,
  issues: DeletedIssues,
): Promise<string[]> {
  const { github: gh, log } = deps;
  const r = `/repos/${repo}`;
  if (s.mainCommit === undefined)
    throw new Error(`${repo}: branch main does not exist; the sandbox must have a main branch`);

  const settings = settingsDiff(s, visibility);
  if (Object.keys(settings).length) {
    log(`${repo}: settings ${Object.keys(settings).join(', ')}`);
    await gh.rest('PATCH', r, settings);
    if ('visibility' in settings) {
      const change = { from: String(s.settings.visibility), to: visibility, pass };
      onVisibility(change);
      await visibilitySettled(deps, repo, change);
    }
  }
  // Both policies go before the commit on main, so neither can refuse it.
  for (const rs of s.rulesets) await gh.rest('DELETE', `${r}/rulesets/${rs.id}`);
  if (s.protection) await gh.rest('DELETE', `${r}/branches/main/protection`);
  for (const p of s.pulls) await gh.rest('PATCH', `${r}/pulls/${p.number}`, { state: 'closed' });
  for (const b of s.branches) if (b !== 'main') await gh.rest('DELETE', `${r}/git/refs/heads/${ref(b)}`);
  for (const i of s.issues) {
    if (issues.deleted.has(i.node_id)) continue;
    await gh.graphql('mutation($id: ID!) { deleteIssue(input: {issueId: $id}) { clientMutationId } }', {
      id: i.node_id,
    });
    issues.deleted.set(i.node_id, i.number);
  }
  for (const l of s.labels) await gh.rest('DELETE', `${r}/labels/${encodeURIComponent(l)}`);
  for (const name of s.secrets) await gh.rest('DELETE', `${r}/actions/secrets/${encodeURIComponent(name)}`);
  for (const name of s.variables) await gh.rest('DELETE', `${r}/actions/variables/${encodeURIComponent(name)}`);
  for (const k of s.keys) await gh.rest('DELETE', `${r}/keys/${k.id}`);
  await releaseRunners(deps, repo, s.runners);
  for (const t of s.tags) await gh.rest('DELETE', `${r}/git/refs/tags/${ref(t)}`);

  if (s.mainTree !== tree) {
    log(`${repo}: main's tree differs from the template; adding a commit`);
    const entries = deps.template.map((f): TreeEntry => {
      const content = f.content.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(f.content))
        throw new Error(`sandbox template: ${f.path} is not UTF-8 text`);
      return { path: f.path, mode: '100644', content };
    });
    const created = await createTree(gh, repo, entries);
    if (created !== tree) throw new Error(`${repo}: GitHub built tree ${created}, expected ${tree}`);
    await commitOnMain(gh, repo, tree, s.mainCommit, 'Reset the sandbox to the nibfin-e2e template');
  }

  const check = await issuesGone(deps, repo, issues);
  return differences(repo, await read(gh, repo), visibility, tree, check);
}

const ISSUE_NODE = 'query($id: ID!) { node(id: $id) { id } }';

/**
 * Reads the Issue's node by its id: `gone` when GitHub answers `node: null` with no error
 * other than NOT_FOUND, `resolves` when it returns the node. Any other answer throws naming
 * the node id and GitHub's messages. It goes through `rest`, not `graphql`, because GitHub
 * can answer a deleted node with a NOT_FOUND error, which `graphql` would throw.
 */
async function issueNode(gh: GitHub, nodeId: string): Promise<'gone' | 'resolves'> {
  const { data } = await gh.rest<{ data?: { node?: unknown } | null; errors?: { type?: string; message?: string }[] }>(
    'POST',
    '/graphql',
    { query: ISSUE_NODE, variables: { id: nodeId } },
    [],
    // A read: sending it again has no effect.
    { repeatable: true },
  );
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  const node = data?.data?.node;
  if (errors.every((e) => e?.type === 'NOT_FOUND')) {
    if (node === null) return 'gone';
    if (node !== undefined && typeof node === 'object' && !errors.length) return 'resolves';
  }
  const messages = errors.map((e) => `${String(e?.type ?? 'no type')}: ${String(e?.message ?? '')}`).join('; ');
  throw new Error(
    `GitHub POST /graphql node(id: "${nodeId}") returned an unexpected answer: ${messages || `no errors, node ${JSON.stringify(node)}`}`,
  );
}

/**
 * Reads the node of each Issue this reset deleted and has not yet confirmed gone, every
 * ISSUE_GONE_POLL_MS for up to ISSUE_GONE_WAIT_MS, until all are gone. Each Issue that reads
 * gone joins `confirmed`; those still resolving when the wait ends are returned. With nothing
 * to confirm, it reads nothing and does not wait.
 */
async function issuesGone(deps: SandboxDeps, repo: string, issues: DeletedIssues): Promise<IssueCheck> {
  const now = deps.now ?? Date.now;
  const sleep = sleeper(deps);
  const start = now();
  // Only a read that follows a poll sleep counts as a wait; the first read's own round trip does not.
  let slept = false;
  for (;;) {
    for (const id of issues.deleted.keys()) {
      if (!issues.confirmed.has(id) && (await issueNode(deps.github, id)) === 'gone') issues.confirmed.add(id);
    }
    const resolving = [...issues.deleted]
      .filter(([id]) => !issues.confirmed.has(id))
      .map(([node_id, number]) => ({ number, node_id }));
    const waited = now() - start;
    if (!resolving.length) {
      if (slept) deps.log(`${repo}: deleted Issues read back gone by their nodes after waiting ${Math.round(waited / 1000)}s`);
      return { confirmed: issues.confirmed, resolving, waited };
    }
    if (waited >= ISSUE_GONE_WAIT_MS) return { confirmed: issues.confirmed, resolving, waited };
    await sleep(Math.min(ISSUE_GONE_POLL_MS, ISSUE_GONE_WAIT_MS - waited));
    slept = true;
  }
}

/** Names of the runner registrations GitHub reports online. */
export async function onlineRunners(gh: GitHub, repo: string): Promise<string[]> {
  const runners = await gh.list<{ name: string; status: string }>(`/repos/${repo}/actions/runners`, 'runners');
  return runners.filter((r) => r.status === 'online').map((r) => r.name);
}

/**
 * Reads the visibility back after a reset pass changed it, every VISIBILITY_POLL_MS for up
 * to VISIBILITY_WAIT_MS, until GitHub reports the new value. If it never does, the reset
 * fails at once: the wait is spent, and another pass would only send the change again.
 */
async function visibilitySettled(deps: SandboxDeps, repo: string, change: VisibilityChange): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = sleeper(deps);
  const start = now();
  // Only a read that follows a poll sleep counts as a wait; the first read's own round trip does not.
  let slept = false;
  for (;;) {
    const { data } = await deps.github.rest<{ visibility?: string }>('GET', `/repos/${repo}`);
    const waited = now() - start;
    const seconds = Math.round(waited / 1000);
    if (data.visibility === change.to) {
      if (slept)
        deps.log(`${repo}: visibility read back ${change.to} after waiting ${seconds}s for the change from ${change.from}`);
      return;
    }
    if (waited >= VISIBILITY_WAIT_MS)
      throw new Error(
        `${repo}: the reset changed visibility from ${change.from} to ${change.to} in pass ${change.pass} of ${RESET_PASSES}, but GitHub still reports ${String(data.visibility)} after ${seconds}s of ${VISIBILITY_WAIT_MS / 1000}s; ` +
          'no write after the change was sent; rerun the sandboxes step, and if this repeats, check the repository\'s visibility on GitHub',
      );
    await sleep(Math.min(VISIBILITY_POLL_MS, VISIBILITY_WAIT_MS - waited));
    slept = true;
  }
}

/** Sets the visibility and reads it back. */
export async function setVisibility(gh: GitHub, repo: string, visibility: Visibility): Promise<void> {
  await gh.rest('PATCH', `/repos/${repo}`, { visibility });
  const { data } = await gh.rest<{ visibility?: string }>('GET', `/repos/${repo}`);
  if (data.visibility !== visibility)
    throw new Error(`${repo}: visibility reads back ${String(data.visibility)}, expected ${visibility}`);
}
