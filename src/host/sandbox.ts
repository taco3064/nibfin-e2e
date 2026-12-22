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

interface State {
  settings: Record<string, unknown>;
  pulls: { number: number }[];
  branches: string[];
  issues: { number: number; node_id: string }[];
  labels: string[];
  secrets: string[];
  variables: string[];
  keys: { id: number; title: string }[];
  rulesets: Ruleset[];
  /** main has classic branch protection. */
  protection: boolean;
  tags: string[];
  mainCommit?: string;
  mainTree?: string;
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
 * reported with what was read and how long the reset waited. With `trail`, a setting the reset
 * wrote adds what each write answered and each later read showed, and whether GitHub ignored
 * the write or the reads were stale.
 */
export function differences(
  repo: string,
  state: State,
  visibility: Visibility,
  tree: string,
  issues?: IssueCheck,
  trail?: SettingsTrail,
): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(settingsDiff(state, visibility))) {
    const history = trail ? settingHistory(trail, k, v) : '';
    out.push(`${repo}: ${k} is ${JSON.stringify(state.settings[k])}, expected ${JSON.stringify(v)}${history}`);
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
  for (const r of state.rulesets) out.push(`${repo}: ruleset ${r.name} exists`);
  if (state.protection) out.push(`${repo}: branch main has branch protection`);
  for (const t of state.tags) out.push(`${repo}: tag ${t} exists`);
  return out;
}

/** One settings PATCH a reset sent. */
interface SettingsWrite {
  pass: number;
  /** Milliseconds on the reset's clock. */
  at: number;
  sent: Record<string, string | boolean>;
  /** The answer's value for each sent key; undefined when the answer lacks it. */
  answered: Record<string, unknown>;
}

/**
 * What one reset wrote to the repository settings and read back since, kept across its passes
 * so a failure can say whether GitHub ignored a write or a read returned stale values.
 */
export interface SettingsTrail {
  writes: SettingsWrite[];
  /** Every read of the repository after the first write, with the values of every key sent so far. */
  reads: { at: number; values: Record<string, unknown> }[];
}

function recordRead(trail: SettingsTrail, at: number, settings: Record<string, unknown>): void {
  if (!trail.writes.length) return;
  const values: Record<string, unknown> = {};
  for (const w of trail.writes) for (const k of Object.keys(w.sent)) values[k] = settings[k];
  trail.reads.push({ at, values });
}

function settingHistory(trail: SettingsTrail, key: string, want: string | boolean): string {
  const writes = trail.writes.filter((w) => key in w.sent);
  if (!writes.length) return '';
  const t0 = (writes[0] as SettingsWrite).at;
  const secs = (at: number) => `${Math.round((at - t0) / 1000)}s`;
  const shows = (v: unknown) => (v === undefined ? 'absent' : JSON.stringify(v));
  const sentText = writes
    .map(
      (w) =>
        `pass ${w.pass} at ${secs(w.at)} sent ${JSON.stringify(w.sent[key])}, the answer showed ${shows(w.answered[key])}`,
    )
    .join('; ');
  const readText = trail.reads
    .filter((r) => key in r.values)
    .map((r) => `${secs(r.at)} ${shows(r.values[key])}`)
    .join(', ');
  const kinds = new Set(
    writes.map((w) => (w.answered[key] === undefined ? 'absent' : w.answered[key] === want ? 'new' : 'old')),
  );
  const verdict =
    kinds.size > 1
      ? 'the answers differ between writes (some kept the old value, some showed the new one or left it out), so the cause is not one of the two'
      : kinds.has('old')
        ? 'GitHub ignored the write (its answer kept the old value)'
        : kinds.has('new')
          ? 'the reads were stale (the answer showed the new value, later reads did not)'
          : 'the answer did not include it, so an ignored write and stale reads cannot be told apart';
  return `; writes: ${sentText}; later reads: ${readText || 'none'}; ${verdict}`;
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
/** A workflow run as the harness keeps it: its id, its name and its status. */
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

/** Sends a cancel for the run and logs it; a 409 (already finished) is accepted. */
export async function cancelRun(deps: Pick<SandboxDeps, 'github' | 'log'>, repo: string, run: Run): Promise<void> {
  const r = await deps.github.rest<{ message?: string }>(
    'POST',
    `/repos/${repo}/actions/runs/${run.id}/cancel`,
    undefined,
    [409],
  );
  const answer = r.status === 409 ? `; GitHub answered 409: ${String(r.data?.message ?? '')}` : '';
  deps.log(`${repo}: cancel requested for workflow run ${run.id} (${run.name}, ${run.status})${answer}`);
}

/** Read-and-converge passes a reset makes before a write or read that keeps getting no response fails it. */
export const RESET_PASSES = 3;
/** How long a pass waits in all, after it changes the visibility, for GitHub to report the new value. */
export const VISIBILITY_WAIT_MS = 60_000;
/** How often the pass reads the visibility again while it waits. */
const VISIBILITY_POLL_MS = 3_000;
/** How long a pass waits in all, after it writes repository settings, for them to read back. */
export const SETTINGS_WAIT_MS = 30_000;
/** How often the pass reads the settings again while it waits. */
const SETTINGS_POLL_MS = 3_000;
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
  /**
   * Issues whose deleteIssue answer carried a GitHub server-side error and whose node still
   * resolved at the last read (node id → number, GitHub's message, first pass of the streak).
   * Kept across passes so a later pass can read, or send the delete to, an Issue the sandbox's
   * listing no longer shows. It lives for one reset and is never persisted.
   */
  serverErrors: Map<string, { number: number; message: string; firstPass: number }>;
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
 * Collaborators are never touched, and neither are the repository's registration with the Nibfin
 * Worker and its App installation: the reset calls only GitHub's repository APIs.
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
 * visibility change, GitHub's refusal and the passes made.
 *
 * A deleteIssue answer that carries a GitHub server-side error is not final: the Issue's node is
 * read back, and one that still resolves is sent the delete again in the next pass, within the
 * same RESET_PASSES, whether or not the listing still shows it. An Issue that got the error on
 * the last pass and still resolves fails the reset with GitHub's message. Every other error, and a 403 in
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
  const issues: DeletedIssues = { deleted: new Map(), confirmed: new Set(), serverErrors: new Map() };
  // The settings writes and the reads after them, for the failure message.
  const trail: SettingsTrail = { writes: [], reads: [] };
  const now = deps.now ?? Date.now;
  for (let pass = 1; ; pass++) {
    try {
      const s = await read(deps.github, repo);
      recordRead(trail, now(), s.settings);
      const done = await convergePass(deps, repo, visibility, tree, s, pass, (c) => void (changed ??= c), issues, trail);
      if (done.issuesFailed.length && pass >= RESET_PASSES)
        throw new Error(
          done.issuesFailed
            .map(
              (f) =>
                `${repo}: GitHub answered deleteIssue for Issue #${f.number} (node ${f.node_id}) with a server error in each of the last ${pass - f.firstPass + 1} of ${RESET_PASSES} passes, and its node still resolves; last answer: ${f.message}; rerun the sandboxes step, and if it repeats, check GitHub's status`,
            )
            .join('\n'),
        );
      if ((done.settingsDiffer || done.issuesFailed.length) && pass < RESET_PASSES) {
        deps.log(
          done.settingsDiffer
            ? `${repo}: settings ${done.settingsDiffer.join(', ')} still read back old values; reading the sandbox again and converging (pass ${pass + 1} of ${RESET_PASSES})`
            : `${repo}: deleteIssue for ${done.issuesFailed.map((f) => `Issue #${f.number}`).join(', ')} got a GitHub server error and the node still resolves; reading the sandbox again and sending it again (pass ${pass + 1} of ${RESET_PASSES})`,
        );
        continue;
      }
      return done.differences;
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
              'check that E2E_OWNER_TOKEN has the scope repo (and workflow for files under .github/workflows) and admin access to this repository, then rerun the sandboxes step',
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
 * read by its node until it is gone or ISSUE_GONE_WAIT_MS has passed. An Issue whose delete got
 * a server-side error is tracked in `issues.serverErrors` and returned as `issuesFailed` while
 * its node still resolves at the end of the pass.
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
  trail: SettingsTrail,
): Promise<{
  differences: string[];
  settingsDiffer?: string[];
  issuesFailed: { number: number; node_id: string; message: string; firstPass: number }[];
}> {
  const { github: gh, log } = deps;
  const r = `/repos/${repo}`;
  if (s.mainCommit === undefined)
    throw new Error(`${repo}: branch main does not exist; the sandbox must have a main branch`);

  const settings = settingsDiff(s, visibility);
  if (Object.keys(settings).length) {
    log(`${repo}: settings ${Object.keys(settings).join(', ')}`);
    const at = (deps.now ?? Date.now)();
    const { data: answer } = await gh.rest<Record<string, unknown> | undefined>('PATCH', r, settings);
    const answered: Record<string, unknown> = {};
    for (const k of Object.keys(settings)) answered[k] = answer?.[k];
    trail.writes.push({ pass, at, sent: settings, answered });
    if ('visibility' in settings) {
      const change = { from: String(s.settings.visibility), to: visibility, pass };
      onVisibility(change);
      await visibilitySettled(deps, repo, change);
    }
    await settingsSettled(deps, repo, settings, trail);
  }
  // Both policies go before the commit on main, so neither can refuse it.
  for (const rs of s.rulesets) await gh.rest('DELETE', `${r}/rulesets/${rs.id}`);
  if (s.protection) await gh.rest('DELETE', `${r}/branches/main/protection`);
  for (const p of s.pulls) await gh.rest('PATCH', `${r}/pulls/${p.number}`, { state: 'closed' });
  for (const b of s.branches) if (b !== 'main') await gh.rest('DELETE', `${r}/git/refs/heads/${ref(b)}`);
  // Issues that got a server error in an earlier pass: one whose node reads gone now counts as
  // deleted, even when the listing no longer shows it.
  await settleServerErrors(gh, log, repo, issues);
  const handled = new Map<string, number>(s.issues.map((i) => [i.node_id, i.number]));
  for (const [id, e] of issues.serverErrors) if (!handled.has(id)) handled.set(id, e.number);
  for (const [node_id, number] of handled) {
    if (issues.deleted.has(node_id)) continue;
    const answer = await deleteIssue(gh, node_id);
    if ('ok' in answer) {
      issues.deleted.set(node_id, number);
      issues.serverErrors.delete(node_id);
      continue;
    }
    if ((await issueNode(gh, node_id)) === 'gone') {
      log(
        `${repo}: GitHub answered deleteIssue for Issue #${number} (node ${node_id}) with a server error (${answer.serverError}), but its node reads back gone, so it counts as deleted`,
      );
      issues.deleted.set(node_id, number);
      issues.confirmed.add(node_id);
      issues.serverErrors.delete(node_id);
    } else {
      log(
        `${repo}: GitHub answered deleteIssue for Issue #${number} (node ${node_id}) with a server error (${answer.serverError}) and its node still resolves; the rest of the pass goes on and the delete is sent again in the next pass`,
      );
      issues.serverErrors.set(node_id, {
        number,
        message: answer.serverError,
        firstPass: issues.serverErrors.get(node_id)?.firstPass ?? pass,
      });
    }
  }
  for (const l of s.labels) await gh.rest('DELETE', `${r}/labels/${encodeURIComponent(l)}`);
  for (const name of s.secrets) await gh.rest('DELETE', `${r}/actions/secrets/${encodeURIComponent(name)}`);
  for (const name of s.variables) await gh.rest('DELETE', `${r}/actions/variables/${encodeURIComponent(name)}`);
  for (const k of s.keys) await gh.rest('DELETE', `${r}/keys/${k.id}`);
  // The sandbox's own CI and CD; Nibfin's jobs run on nibfin-host and have no workflow run.
  for (const run of await unfinishedRuns(gh, repo)) await cancelRun(deps, repo, run);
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

  // A delete that GitHub answered with a server error may apply during the rest of the pass.
  await settleServerErrors(gh, log, repo, issues);
  const issuesFailed = [...issues.serverErrors].map(([node_id, e]) => ({ node_id, ...e }));
  const check = await issuesGone(deps, repo, issues);
  const final = await read(gh, repo);
  recordRead(trail, (deps.now ?? Date.now)(), final.settings);
  const left = Object.keys(settingsDiff(final, visibility));
  return {
    differences: differences(repo, final, visibility, tree, check, trail),
    settingsDiffer: left.length ? left : undefined,
    issuesFailed,
  };
}

const DELETE_ISSUE = 'mutation($id: ID!) { deleteIssue(input: {issueId: $id}) { clientMutationId } }';
/** GraphQL error types GitHub answers for the caller's own request, never as a temporary server problem. */
const CLIENT_ERROR_TYPES = new Set(['NOT_FOUND', 'FORBIDDEN', 'UNPROCESSABLE', 'INSUFFICIENT_SCOPES']);

/**
 * Sends deleteIssue once for the Issue's node. It goes through `rest`, not `graphql`, because
 * `graphql` drops the error type. An answer without errors is `ok`. When every error is a
 * server-side one (GitHub's "Something went wrong while executing your query", or a type
 * outside CLIENT_ERROR_TYPES) the answer is `serverError`, holding GitHub's messages whole.
 * Any other GraphQL error throws at once. HTTP errors and lost responses throw from `rest`.
 */
async function deleteIssue(gh: GitHub, nodeId: string): Promise<{ ok: true } | { serverError: string }> {
  const { data } = await gh.rest<{ errors?: { type?: string; message?: string }[] } | undefined>(
    'POST',
    '/graphql',
    { query: DELETE_ISSUE, variables: { id: nodeId } },
    [],
  );
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  if (!errors.length) return { ok: true };
  const messages = errors.map((e) => String(e?.message ?? '')).join('; ');
  const serverSide = errors.every((e) =>
    e?.type === undefined
      ? String(e?.message ?? '').startsWith('Something went wrong while executing your query')
      : !CLIENT_ERROR_TYPES.has(e.type),
  );
  if (serverSide) return { serverError: messages };
  throw new Error(`GitHub GraphQL: ${messages} (deleteIssue, node ${nodeId})`);
}

/**
 * Reads the node of every Issue that got a server error on deleteIssue. One that reads gone
 * counts as deleted and confirmed; one that still resolves stays tracked.
 */
async function settleServerErrors(
  gh: GitHub,
  log: (line: string) => void,
  repo: string,
  issues: DeletedIssues,
): Promise<void> {
  for (const [id, e] of [...issues.serverErrors]) {
    if ((await issueNode(gh, id)) !== 'gone') continue;
    log(
      `${repo}: Issue #${e.number} (node ${id}), whose deleteIssue got a GitHub server error, reads back gone, so it counts as deleted`,
    );
    issues.deleted.set(id, e.number);
    issues.confirmed.add(id);
    issues.serverErrors.delete(id);
  }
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

/**
 * Reads the repository back after a settings write, every SETTINGS_POLL_MS for up to
 * SETTINGS_WAIT_MS, until each written setting reads its written value. It does not fail when
 * the wait ends: the pass goes on, and its read-back and the next pass deal with what remains.
 */
async function settingsSettled(
  deps: SandboxDeps,
  repo: string,
  sent: Record<string, string | boolean>,
  trail: SettingsTrail,
): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = sleeper(deps);
  const start = now();
  // Only a read that follows a poll sleep counts as a wait; the first read's own round trip does not.
  let slept = false;
  for (;;) {
    const { data } = await deps.github.rest<Record<string, unknown>>('GET', `/repos/${repo}`);
    const at = now();
    recordRead(trail, at, data);
    const waited = at - start;
    if (Object.entries(sent).every(([k, v]) => data[k] === v)) {
      if (slept) deps.log(`${repo}: settings ${Object.keys(sent).join(', ')} read back after waiting ${Math.round(waited / 1000)}s`);
      return;
    }
    if (waited >= SETTINGS_WAIT_MS) return;
    await sleep(Math.min(SETTINGS_POLL_MS, SETTINGS_WAIT_MS - waited));
    slept = true;
  }
}
