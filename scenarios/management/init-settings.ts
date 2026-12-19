import { isDeepStrictEqual } from 'node:util';
import type { GitHub } from '../../src/host/github.ts';
import { branchProtection, branchRules, describeRulesets, rulesets } from '../../src/host/sandbox.ts';
import type { BranchRule } from '../../src/host/sandbox.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, redact as redactOutput, tail, withNote } from '../lib/check.ts';
import {
  LIBRARY_VARIABLES,
  RULESET_FIELDS,
  describeIssueRead,
  quiesceSandboxClosing,
  removeInitWrites,
  rulesetBody,
  settleOpenIssues,
  writeFixtureContent,
} from '../lib/fixture.ts';
import { redact } from '../lib/checks.ts';
import { SETTINGS_FILE } from '../lib/files.ts';
import { DEADLINE, SETTINGS_READ_MS, remoteReads } from '../lib/waits.ts';
import type { Read } from '../lib/waits.ts';
import type { RulesetDetail } from '../lib/fixture.ts';
import { nibfinFacts, repoRefs, whoami } from '../lib/github.ts';
import type { RepoRefs } from '../lib/github.ts';
import { cloudflareLine, errorLine, hostText, listsRepo, readHostStatus, readRegistration, sameUrl, workerAt, workerOfOwner } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { initWrites, oldWorkflowsOnMain } from '../lib/init.ts';
import type { InitWrites } from '../lib/init.ts';
import type { Kit, KitFor } from '../lib/kit.ts';

export const FLOW_LABELS = ['request', 'scope', 'shaped', 'delivered', 'pause', 'pending'];

const labels = async (gh: GitHub, repo: string) =>
  (await gh.list<{ name: string }>(`/repos/${repo}/labels`)).map((l) => l.name);

async function volumes(ctx: RunContext): Promise<string[]> {
  const r = await ctx.exec(['podman', 'volume', 'ls', '--format', '{{.Name}}']);
  if (r.code !== 0) throw new Error(`podman volume ls exited ${r.code}: ${tail(r, 200)}`);
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

/** The names of the Actions Secrets (GitHub returns no values) and the Actions variables by name. */
export interface ActionsConfig {
  secrets: string[];
  variables: Map<string, string>;
}

export async function actionsConfig(gh: GitHub, repo: string): Promise<ActionsConfig> {
  const r = `/repos/${repo}/actions`;
  const secrets = (await gh.list<{ name: string }>(`${r}/secrets`, 'secrets')).map((s) => s.name);
  const variables = await gh.list<{ name: string; value: string }>(`${r}/variables`, 'variables');
  return { secrets, variables: new Map(variables.map((v) => [v.name, v.value])) };
}

/** The Secrets and variables that differ between two reads, by name only. */
export function actionsConfigChanges(before: ActionsConfig, after: ActionsConfig): string[] {
  const names = (a: string[], b: string[]) => a.filter((n) => !b.includes(n));
  const had = [...before.variables.keys()];
  const has = [...after.variables.keys()];
  return [
    ...names(after.secrets, before.secrets).map((n) => `added the Secret ${n}`),
    ...names(before.secrets, after.secrets).map((n) => `removed the Secret ${n}`),
    ...names(has, had).map((n) => `added the variable ${n}`),
    ...names(had, has).map((n) => `removed the variable ${n}`),
    ...has.filter((n) => had.includes(n) && before.variables.get(n) !== after.variables.get(n)).map((n) => `changed the variable ${n}`),
  ];
}

/**
 * This host's own settings, which `init` must leave alone (Proposal R5.36): nibfin-host's name, Worker,
 * image and slot totals as one line. The hosts the Worker has are `registeredHosts`. A host that is missing or could not be read throws, so two
 * unreadable reads never count as unchanged.
 */
export function hostSettings(status: HostStatus): string {
  const h = status.nibfinHost;
  if (h?.installed !== true) throw new Error(hostText(status));
  const slots = h.slots.map((x) => `${x.provider} ${x.total}`).sort();
  return `name ${h.name ?? 'none'}, Worker ${h.worker ?? 'none'}, image ${h.image ?? 'none'}, slots ${slots.join(', ') || 'none'}`;
}

/**
 * The names of the hosts registered with the Worker this host's nibfin-host uses, sorted; `init`
 * installs no Runner, so it must leave them alone (Proposal R5.36). Whether a host is online is left
 * out, because it changes by itself. A list that could not be read, or that lacks this host, throws,
 * so two unreadable reads never count as unchanged.
 */
export function registeredHosts(status: HostStatus): string[] {
  const h = status.nibfinHost;
  if (h?.installed !== true) throw new Error(hostText(status));
  const worker = workerAt(status, h.worker);
  if (!worker) {
    const listed = status.workers.map((w) => w.url).join(', ') || 'none';
    const why = status.error ? `; ${errorLine(status.error)}` : '';
    throw new Error(`gh nibfin status --json does not list the Worker ${h.worker ?? '(none named)'} of this host's nibfin-host (Workers listed: ${listed})${why}`);
  }
  if (worker.statusError || !worker.hosts)
    throw new Error(
      `the hosts registered with ${worker.url} could not be read from gh nibfin status --json: ${worker.statusError ? errorLine(worker.statusError) : 'it reports neither hosts nor an error'}`,
    );
  const names = worker.hosts.map((x) => x.name).sort();
  if (h.name === undefined || !names.includes(h.name))
    throw new Error(
      `this host's nibfin-host ${h.name ?? '(without a name)'} is not among the hosts gh nibfin status --json lists for ${worker.url}: ${names.join(', ') || 'none'}`,
    );
  return names;
}

/**
 * Judges one `init`, which gets no Cloudflare credential: it must succeed and mention no
 * Cloudflare (Proposal R5.36). `command` names the run in a failure.
 */
export function checkNoCloudflare(c: Check, command: string, result: ExecResult): void {
  c.that(
    result.code === 0,
    'R5.36',
    `${command} exited ${result.code}; init needs no Cloudflare login: ${tail(result)}`,
  );
  const cloud = cloudflareLine(`${result.stdout}\n${result.stderr}`);
  if (cloud !== undefined)
    c.fail('R5.36', `${command} mentions Cloudflare in the line "${cloud}"; init does not log in to Cloudflare: ${tail(result)}`);
}

/**
 * The note that R5.36's install link was not exercised, when the App covers both sandboxes, so that
 * no `init` here can meet an uncovered Repository. The gate cannot uninstall the App, so this is a
 * note and does not fail the scenario. A sandbox that is not covered, or a status that cannot be
 * read, is state of the run and is recorded as such.
 */
async function installLinkNote(c: Check, kit: Kit, login: string): Promise<string | undefined> {
  const repos = [kit.sandbox.execution, kit.sandbox.peer];
  try {
    const status = await readHostStatus(kit.ghNibfin);
    const worker = workerOfOwner(status, login);
    const why = [status.error, worker?.reposError].filter((e) => e !== undefined).map(errorLine);
    const uncovered = repos.filter((repo) => !worker || !listsRepo(worker, repo));
    if (!uncovered.length)
      return redact(
        "R5.36's install link (init prints the App's install link when the App does not cover the repository) was not exercised: " +
          `the staging App is installed on ${repos.join(' and ')}, and the gate cannot uninstall it`,
        kit.secrets(),
      );
    c.fail(
      'run state',
      `${uncovered.join(' and ')} not covered by the owner's installation, which provisioning's init required: ` +
        `gh nibfin status --json lists for ${login} the repositories ${worker?.repos.join(', ') || 'none'}${why.length ? ` (${why.join(', ')})` : ''}`,
    );
  } catch (error) {
    if (kit.signal.aborted) throw error;
    c.fail('run state', `whether the owner's installation covers the sandboxes, which provisioning's init required, could not be read: ${message(error)}`);
  }
  return undefined;
}

/**
 * Judges where `init` registered the sandboxes: with the Worker of the current gh login (Proposal
 * R5.22), as the view of each Repository reports (R5.35, R5.49), and both with the one Worker this
 * host's nibfin-host uses (R5.56).
 */
export async function checkRegistrations(c: Check, kit: Kit, login: string): Promise<void> {
  const repos = [kit.sandbox.execution, kit.sandbox.peer];
  let host: string | undefined;
  await c.part('R5.22', async () => {
    const status = await readHostStatus(kit.ghNibfin);
    host = status.nibfinHost?.worker;
    const worker = workerOfOwner(status, login);
    if (!worker) {
      const seen = status.workers.map((w) => `${w.url} of ${w.owner ?? 'an unknown owner'}`).join(', ') || 'none';
      const why = status.error ? `; ${errorLine(status.error)}` : '';
      c.fail('R5.22', `status lists no Nibfin Worker of the gh login ${login} (Workers listed: ${seen})${why}`);
    } else if (worker.reposError) {
      c.unjudged('R5.22', `the repositories registered with ${worker.url} could not be read: ${errorLine(worker.reposError)}`);
    } else {
      for (const repo of repos)
        c.that(
          listsRepo(worker, repo),
          'R5.22',
          `${repo} is not among the repositories of ${worker.url}, the Worker of the gh login ${login}: ${worker.repos.join(', ') || 'none'}`,
        );
    }
  });
  for (const repo of repos)
    await c.part('R5.35', async () => {
      const { registered, worker, error } = await readRegistration(kit.ghNibfin, repo);
      const read = `status -R ${repo}`;
      if (error || registered === undefined) {
        c.unjudged('R5.35', `${read} could not tell whether it is registered: ${error ? errorLine(error) : 'it reports neither registered nor an error'}`);
        return;
      }
      if (!c.that(registered, 'R5.35', `${read} reports it as not registered after init`)) return;
      c.that(
        worker !== undefined && sameUrl(worker, host),
        'R5.56',
        `${repo} is registered with the Worker ${worker ?? '(none named)'}, but this host's nibfin-host uses ${host ?? '(none read)'}; every Repository of the account shares one Worker`,
        host === undefined,
      );
    });
}

/**
 * The Secrets and variables `init` must not set, and the default-branch ruleset it must, on one
 * repository (Proposal R5.35). The sandbox reset removed every Secret and variable before `init`, and
 * only the fixture library sets variables after it. The public repository gets a ruleset covering
 * main (R5.76); the private one, whose plan has no rulesets, gets neither a ruleset nor classic
 * protection (R5.78).
 */
export async function prerequisites(c: Check, gh: GitHub, repo: string, visibility: 'public' | 'private'): Promise<void> {
  await c.part('R5.35', async () => {
    const { secrets, variables } = await actionsConfig(gh, repo);
    c.that(!secrets.length, 'R5.35', `${repo} has the Actions Secrets ${secrets.join(', ')} after init, which sets none`);
    const others = [...variables.keys()].filter((n) => !(LIBRARY_VARIABLES as readonly string[]).includes(n));
    c.that(!others.length, 'R5.35', `${repo} has the Actions variables ${others.join(', ')} after init, which sets none`);
  });
  await c.part('R5.35', async () => {
    const rules = await branchRules(gh, repo);
    if (visibility === 'public') {
      // Coverage alone: what the ruleset holds is judged under R5.76.
      c.that(
        rules.length > 0,
        'R5.35',
        `${repo}: no ruleset covers main after the provisioning init; init's prerequisites include the default-branch ruleset (R5.76)`,
      );
    } else {
      const listed = await rulesets(gh, repo);
      const protection = await branchProtection(gh, repo);
      c.that(
        !rules.length && !listed.length && protection === undefined,
        'R5.35',
        `${repo}, whose plan has no rulesets, has ${describeRulesets(rules, listed)}, rulesets listed [${listed.map((x) => x.name).join(', ')}] and branch protection ${protection === undefined ? 'none' : show(protection)} on main after the provisioning init; init adds neither there (R5.78)`,
      );
    }
  });
}

/** The policy the drift step seeds on the execution sandbox; the `e2e-` prefix lets the fixture cleanup clear it too. */
const SEED = 'e2e-init-settings';

/**
 * The delivery mode of a sandbox (Proposal R3.58), which decides whether init requires the CI job
 * (R5.76): `traditional` when `.nibfin/settings.json` on main sets `waitForCi` to true (R7.16), otherwise
 * `default`. Each step states the mode it set up; it is never read from init's output.
 */
export type Mode = 'default' | 'traditional';
/** The setting on main that selects the traditional delivery mode (Proposal R7.16). */
const WAIT_FOR_CI = { path: SETTINGS_FILE, content: '{"waitForCi": true}\n' };

/** The job of the sandbox CI workflow (`sandbox-template/.github/workflows/ci.yml`), the CI job init should require in the traditional mode (Proposal R5.76). */
export const CI_JOB = 'test';
/** The sandbox CI workflow the no-CI-job step removes from main and the restore puts back. */
const CI_WORKFLOW = '.github/workflows/ci.yml';

/**
 * Added to a failure of the `waitForCi` step that only concerns the CI job: init may legitimately have
 * found none (Proposal R5.77), and the reason can be this scenario's own step rather than the product.
 */
export const CI_HISTORY_NOTE =
  'note: init finds the CI jobs from the CI workflow\'s pull-request runs, and init-settings\' no-CI-job step deletes .github/workflows/ci.yml from main and adds it back in every run; if GitHub does not keep that workflow\'s pull-request runs across the delete and re-add, init legitimately finds no CI job on the next run (Proposal R5.77), so this failure comes from the harness and not from a product defect';

const MERGE_KEYS = ['allow_rebase_merge', 'allow_squash_merge', 'allow_merge_commit'] as const;
type MergeSettings = Partial<Record<(typeof MERGE_KEYS)[number], boolean>>;
const REBASE_ONLY = { allow_rebase_merge: true, allow_squash_merge: false, allow_merge_commit: false } as const;
const mergeSettings = async (gh: GitHub, repo: string) => (await gh.rest<MergeSettings>('GET', `/repos/${repo}`)).data;

/** What `init` judges on the repository: the settings of Proposal R4.14, R5.35 and R5.67. */
export interface InitSettingsRead extends MergeSettings {
  delete_branch_on_merge?: boolean;
  pull_request_creation_policy?: string;
}

/** What the drift step seeds: the settings drifted from init's. The seeding writes these and reads them back. */
const SEEDED_SETTINGS = {
  delete_branch_on_merge: true,
  pull_request_creation_policy: 'all',
  allow_squash_merge: true,
  allow_merge_commit: true,
} as const;
/** What init sets (Proposal R4.14, R5.35, R5.67), which the restore writes and reads back. */
const INIT_SETTINGS = {
  delete_branch_on_merge: false,
  pull_request_creation_policy: 'collaborators_only',
  ...REBASE_ONLY,
} as const;

/** The settings of `want` that `s` does not show, each with the value read and the value expected. */
const differing = (s: InitSettingsRead, want: InitSettingsRead): string[] =>
  (Object.keys(want) as (keyof InitSettingsRead)[])
    .filter((k) => s[k] !== want[k])
    .map((k) => `${k} is ${String(s[k])}, expected ${String(want[k])}`);

/** The problems of `s` against rebase merge only (Proposal R5.67), one text per merge method that is wrong. */
export function rebaseOnlyProblems(s: MergeSettings, repo: string, when: string): string[] {
  return MERGE_KEYS.filter((k) => s[k] !== REBASE_ONLY[k]).map(
    (k) => `${repo}: ${k} is ${String(s[k])} ${when}, expected ${REBASE_ONLY[k]} (rebase merge only)`,
  );
}

/** `init` allows only rebase merge (Proposal R5.67). */
async function rebaseOnly(c: Check, gh: GitHub, repo: string, when: string): Promise<void> {
  await c.part('R5.67', async () => {
    for (const problem of rebaseOnlyProblems(await mergeSettings(gh, repo), repo, when)) c.fail('R5.67', problem);
  });
}

/** Whether the repository reads as init leaves it: collaborators-only pull requests, branches kept, rebase merge only. */
export const initSettingsHold = (s: InitSettingsRead): boolean => !differing(s, INIT_SETTINGS).length;

const settingValues = (s: InitSettingsRead): string =>
  [
    `pull_request_creation_policy ${String(s.pull_request_creation_policy)}`,
    `delete_branch_on_merge ${String(s.delete_branch_on_merge)}`,
    ...MERGE_KEYS.map((k) => `${k} ${String(s[k])}`),
  ].join(', ');

/** Each read with its time, its offset from the moment `since`, which `event` names, and its setting values. */
const eachRead = (reads: Read<InitSettingsRead>[], since: number, event: string): string =>
  reads
    .map((r) => {
      const at = Number.isFinite(r.at) ? new Date(r.at).toISOString() : String(r.at);
      return `${at} (${((r.at - since) / 1000).toFixed(1)} s after ${event}): ${settingValues(r.value)}`;
    })
    .join('; ');

/** Every read of a read-back after init with its time and values, for a failure to name (Proposal R1.14). */
export function describeSettingReads(reads: Read<InitSettingsRead>[], exitedAt: number): string {
  return `reads after init: [${eachRead(reads, exitedAt, 'init exited')}]`;
}

/** What GitHub answered to a settings write, and when the answer arrived (the caller's clock, ms). */
export interface SettingsAnswer {
  status: number;
  settings: InitSettingsRead;
  at: number;
}

const describeAnswer = (a: { status: number; settings: InitSettingsRead }): string =>
  `${a.status}: ${settingValues(a.settings)}`;

/** The three setting steps init plans (Proposal R4.14, R5.35, R5.67), with the loose terms that name each on one line. */
export const SETTING_STEPS = {
  'PR creation': (line: string) =>
    /collaborators_only|\bpull requests\b/i.test(line) && !/\brequire\b|ruleset|stale|conversation|force push|deletion/i.test(line),
  'head-branch deletion': (line: string) => /delete head branch|delete_branch/i.test(line),
  'merge methods': (line: string) => /merge method/i.test(line) && /\brebase\b/i.test(line),
} as const;
export type SettingStep = keyof typeof SETTING_STEPS;

/** What one line of init's output says about a setting step it names. */
export type StepLine = 'already set' | 'planned write' | 'progress' | 'read-back only';

/**
 * Reads one line that names a setting step: an `already …` detail means the Worker found it already set, a
 * `from …` detail means it planned a write, a `started:`/`done:`/`failed:` progress line means init reported a
 * write, and only a `[confirmed]`/`[not confirmed]` read-back line means init planned no write for it.
 */
export function readStepLine(line: string): StepLine | undefined {
  if (/\balready\b/i.test(line)) return 'already set';
  if (/\bfrom\s+\S/i.test(line)) return 'planned write';
  if (/^\s*(?:started|done|failed):/i.test(line)) return 'progress';
  if (/\[(?:not )?confirmed\]/i.test(line)) return 'read-back only';
  return undefined;
}

const STEP_MEANING: Record<StepLine, string> = {
  'already set': 'the Worker found it already set and skipped the write',
  'planned write': 'the Worker planned a write',
  progress: 'init planned and reported a write',
  'read-back only': 'init planned no write, it only read the value back',
};

/** The redacted lines of init's stdout and stderr that name `step`, each with its reading. */
export function stepLines(result: Pick<ExecResult, 'stdout' | 'stderr'>, step: SettingStep): { line: string; reading?: StepLine }[] {
  return `${result.stdout}\n${result.stderr}`
    .split(/\r?\n/)
    .map((l) => redactOutput(l.trim()))
    .filter((l) => l && SETTING_STEPS[step](l))
    .map((line) => ({ line, reading: readStepLine(line) }));
}

/** What init's own output said for each of its setting steps, for a failure to name. */
export function describeInitSteps(result: Pick<ExecResult, 'stdout' | 'stderr'>): string {
  let missing = false;
  const steps = (Object.keys(SETTING_STEPS) as SettingStep[]).map((step) => {
    const found = stepLines(result, step);
    if (!found.length) {
      missing = true;
      return `init's output for ${step}: init's output names no such step`;
    }
    const lines = found.map((f) => `"${f.line}"${f.reading ? ` (${STEP_MEANING[f.reading]})` : ''}`);
    return `init's output for ${step}: ${lines.join('; ')}`;
  });
  return (missing ? [...steps, `init's output was: ${tail(result) || 'empty'}`] : steps).join('; ');
}

/** One rule of a repository ruleset, as "Get a repository ruleset" returns it. */
export interface Rule {
  type: string;
  parameters?: Record<string, unknown>;
}

const rulesOf = (d: RulesetDetail): Rule[] => (d.rules ?? []) as Rule[];

/** One mismatch with the rule it breaks; `ci` marks one that only concerns the CI job's required check. */
export interface Finding {
  rule: 'R5.68' | 'R5.76' | 'R5.77';
  text: string;
  ci?: true;
}

/** The rule types R5.76 asks for on the default branch. */
const R576_TYPES = ['pull_request', 'required_status_checks', 'non_fast_forward', 'deletion'] as const;
type R576Type = (typeof R576_TYPES)[number];
const MERGE_METHODS = ['merge', 'squash', 'rebase'];

const show = (v: unknown) => JSON.stringify(v) ?? 'undefined';
const without = (o: Record<string, unknown> | undefined, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !keys.includes(k)));

/** The entries of a `required_status_checks` rule, in the order GitHub returns them. */
function checkEntries(r: Rule | undefined): Record<string, unknown>[] {
  const list = r?.parameters?.required_status_checks;
  return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
}
const contextsOf = (r: Rule | undefined) =>
  checkEntries(r)
    .map((e) => e.context)
    .filter((x): x is string => typeof x === 'string');

/**
 * What one R5.76 rule type lacks: `rule` is the ruleset's rule of that type, if any. `ci` is the
 * CI job names init should require in the traditional mode, or `'none'` when main has no CI job
 * (Proposal R5.77). `created` marks a ruleset or rule init made itself: it must have 0 approvals
 * and, in the default mode, require no status check.
 */
function ruleGaps(type: R576Type, rule: Rule | undefined, ci: string[] | 'none', created: boolean, mode: Mode): Finding[] {
  const out: Finding[] = [];
  const p = rule?.parameters ?? {};
  if (type === 'pull_request') {
    if (!rule) return [{ rule: 'R5.76', text: 'no pull_request rule (a pull request required before merging)' }];
    if (p.dismiss_stale_reviews_on_push !== true)
      out.push({ rule: 'R5.76', text: `pull_request dismiss_stale_reviews_on_push is ${show(p.dismiss_stale_reviews_on_push)}, expected true` });
    if (p.required_review_thread_resolution !== true)
      out.push({
        rule: 'R5.76',
        text: `pull_request required_review_thread_resolution is ${show(p.required_review_thread_resolution)}, expected true (all conversations resolved)`,
      });
    if (created && p.required_approving_review_count !== 0)
      out.push({
        rule: 'R5.76',
        text: `pull_request required_approving_review_count is ${show(p.required_approving_review_count)}, expected 0`,
      });
    const m = p.allowed_merge_methods;
    if (m !== undefined && !(Array.isArray(m) && MERGE_METHODS.every((x) => (m as unknown[]).includes(x))))
      out.push({
        rule: 'R5.76',
        text: `pull_request allowed_merge_methods is ${show(m)}, expected not limited (merge, squash and rebase)`,
      });
    return out;
  }
  if (type === 'required_status_checks') {
    if (mode === 'default') {
      // R5.76 asks for the CI job only in the traditional mode. Checks the Repository configured
      // itself may stay (R3.25), so only what init made is judged, and `strict` is not.
      const named = contextsOf(rule);
      if (created && named.length)
        out.push({
          rule: 'R5.76',
          text: `init requires a status check in the default delivery mode: required_status_checks requires [${named.join(', ')}]`,
        });
      return out;
    }
    if (ci === 'none') {
      const named = contextsOf(rule);
      if (named.length)
        out.push({
          rule: 'R5.77',
          text: `required_status_checks requires [${named.join(', ')}], expected no required status check when init finds no CI job`,
        });
      return out;
    }
    if (!rule)
      return [
        { rule: 'R5.76', text: `no required_status_checks rule, expected one requiring the CI job ${ci.join(', ')}`, ci: true },
      ];
    const named = contextsOf(rule);
    const missing = ci.filter((n) => !named.includes(n));
    if (missing.length)
      out.push({
        rule: 'R5.76',
        text: `required_status_checks requires [${named.join(', ')}], missing the CI job ${missing.join(', ')}`,
        ci: true,
      });
    if (p.strict_required_status_checks_policy !== false)
      out.push({
        rule: 'R5.76',
        text: `required_status_checks strict_required_status_checks_policy is ${show(p.strict_required_status_checks_policy)}, expected false (branches need not be up to date)`,
      });
    return out;
  }
  if (!rule)
    return [
      {
        rule: 'R5.76',
        text: type === 'non_fast_forward' ? 'no non_fast_forward rule (force pushes not blocked)' : 'no deletion rule (deletion not restricted)',
      },
    ];
  return out;
}

/**
 * What the rules of one ruleset lack against Proposal R5.76: a pull request before merging with
 * stale approvals dismissed on push and all conversations resolved, merge methods not limited,
 * and the force-push and deletion rules. In the traditional mode it also asks for the CI job as
 * required status check without the up-to-date requirement (with `ci` `'none'`: no required
 * status check, R5.77); in the default mode for no CI-job check. `created` also asks for
 * 0 approvals and, in the default mode, for no required status check at all. Several rules of one
 * type count as one: the first is judged.
 */
export function rulesetGaps(rules: Rule[], ci: string[] | 'none', created: boolean, mode: Mode): Finding[] {
  return R576_TYPES.flatMap((t) => ruleGaps(t, rules.find((r) => r.type === t), ci, created, mode));
}

/**
 * The execution sandbox's default-branch ruleset after the provisioning init, which ran in the
 * default delivery mode: `covering` is the detail of every ruleset covering main. Exactly one
 * active ruleset must cover main, with every R5.76 rule, 0 approvals and no required status check.
 */
export function provisioningRulesetJudgment(covering: RulesetDetail[]): Finding[] {
  if (covering.length !== 1) return [{ rule: 'R5.76', text: `${covering.length} rulesets cover main, expected exactly one` }];
  const d = covering[0] as RulesetDetail;
  const enforcement: Finding[] =
    d.enforcement === 'active' ? [] : [{ rule: 'R5.76', text: `its enforcement is ${show(d.enforcement)}, expected active` }];
  return [...enforcement, ...rulesetGaps(rulesOf(d), [], true, 'default')];
}

/**
 * The ruleset items the provisioning init's output must name: all of them except the status check,
 * which init does not add in the default delivery mode (Proposal R5.76).
 */
export function provisioningRulesetItems(): RulesetItem[] {
  return RULESET_ITEMS.filter((i) => i !== 'status check');
}

const entryKey = (e: Record<string, unknown>) => show(e);

/**
 * How `after` differs from what init must make of the ruleset `before` (Proposal R5.76, R5.68):
 * every earlier rule is kept with its parameters, except that a pull_request rule gets
 * stale-approval dismissal and conversation resolution; each R5.76 rule type it lacked is added;
 * nothing else is. A required_status_checks rule keeps its own entries. In the traditional mode
 * it also loses the up-to-date requirement (tagged R5.68) and gains the missing `ci` contexts. In
 * the default mode it gains no entry, its `strict` setting is not judged, and a ruleset without
 * such a rule gains none.
 */
export function completionProblems(before: Rule[], after: Rule[], ci: string[], mode: Mode): Finding[] {
  const wanted = mode === 'traditional' ? ci : [];
  const out: Finding[] = [];
  const counts = new Map<string, number>();
  for (const a of after) counts.set(a.type, (counts.get(a.type) ?? 0) + 1);
  for (const [t, n] of counts)
    if (n > 1) out.push({ rule: 'R5.76', text: `rule ${t} appears ${n} times after init, expected once` });
  for (const b of before) {
    const a = after.find((r) => r.type === b.type);
    if (!a) {
      out.push({ rule: 'R5.76', text: `the seeded rule ${b.type} ${show(b)} was removed by init; it must stay` });
      continue;
    }
    if (b.type === 'pull_request') {
      const want = { ...b.parameters, dismiss_stale_reviews_on_push: true, required_review_thread_resolution: true };
      if (!isDeepStrictEqual(a.parameters, want))
        out.push({
          rule: 'R5.76',
          text: `pull_request was ${show(b.parameters)} before init and is ${show(a.parameters)} after, expected ${show(want)} (only stale-approval dismissal and conversation resolution turned on)`,
        });
      continue;
    }
    if (b.type === 'required_status_checks') {
      const strict = a.parameters?.strict_required_status_checks_policy;
      if (mode === 'traditional' && strict !== false)
        out.push({
          rule: 'R5.68',
          text: `required_status_checks strict_required_status_checks_policy was ${show(b.parameters?.strict_required_status_checks_policy)} before init and is ${show(strict)} after, expected false (up-to-date requirement off)`,
        });
      const seeded = checkEntries(b);
      const got = checkEntries(a);
      const gotKeys = new Set(got.map(entryKey));
      const dropped = seeded.filter((e) => !gotKeys.has(entryKey(e)));
      if (dropped.length)
        out.push({
          rule: 'R5.76',
          text: `required_status_checks lost the seeded ${show(dropped)}; it now requires ${show(got)}`,
        });
      const named = contextsOf(a);
      const missing = wanted.filter((n) => !named.includes(n));
      if (missing.length)
        out.push({
          rule: 'R5.76',
          text: `required_status_checks requires ${show(got)} after init, missing the CI job ${missing.join(', ')}`,
          ci: true,
        });
      const seededKeys = new Set(seeded.map(entryKey));
      const extra = got.filter(
        (e) => !seededKeys.has(entryKey(e)) && !(typeof e.context === 'string' && wanted.includes(e.context)),
      );
      if (extra.length) {
        const job = extra.some((e) => e.context === CI_JOB) ? `, the CI job ${CI_JOB} among them` : '';
        out.push({
          rule: 'R5.76',
          text:
            mode === 'default'
              ? `required_status_checks gained ${show(extra)}${job}; init adds no required check in the default delivery mode`
              : `required_status_checks gained ${show(extra)}, which is neither seeded nor the CI job`,
        });
      }
      const rest = (r: Rule) => without(r.parameters, 'strict_required_status_checks_policy', 'required_status_checks');
      if (!isDeepStrictEqual(rest(a), rest(b)))
        out.push({
          rule: 'R5.76',
          text: `required_status_checks parameters other than the checks and the up-to-date requirement were ${show(rest(b))} before init and are ${show(rest(a))} after; init must leave them unchanged`,
        });
      continue;
    }
    if (!isDeepStrictEqual(a, b))
      out.push({ rule: 'R5.76', text: `rule ${b.type} was ${show(b)} before init and is ${show(a)} after; init must leave it unchanged` });
  }
  const seededTypes = new Set(before.map((b) => b.type));
  for (const t of R576_TYPES) {
    if (seededTypes.has(t)) continue;
    const a = after.find((r) => r.type === t);
    if (t === 'required_status_checks' && mode === 'default') {
      if (a) out.push({ rule: 'R5.76', text: `init added the rule ${show(a)}; init adds no required check in the default delivery mode` });
      continue;
    }
    const gaps = ruleGaps(t, a, ci, true, mode);
    out.push(...gaps.map((g) => (a ? g : { ...g, text: `init did not add the missing rule: ${g.text}` })));
  }
  for (const a of after)
    if (!seededTypes.has(a.type) && !(R576_TYPES as readonly string[]).includes(a.type))
      out.push({ rule: 'R5.76', text: `init added the rule ${show(a)}, which R5.76 does not ask for` });
  return out;
}

/** A copy without GitHub's `url` and `*_url` fields, which say nothing about the policy. */
function noUrls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(noUrls);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => k !== 'url' && !k.endsWith('_url'))
      .map(([k, x]) => [k, noUrls(x)]),
  );
}

/** Classic protection on main after `init`, compared with its own read-back just before `init` (Proposal R5.68). */
function compareProtection(
  c: Check,
  repo: string,
  before: Record<string, unknown>,
  after: Record<string, unknown> | undefined,
): void {
  const where = `${repo} branch protection on main`;
  if (
    !c.that(
      after !== undefined,
      'R5.68',
      `${where} was removed by init; init must only turn off the up-to-date requirement`,
    ) ||
    !after
  )
    return;
  const b = noUrls(before) as Record<string, unknown>;
  const a = noUrls(after) as Record<string, unknown>;
  const checksB = b.required_status_checks as Record<string, unknown> | undefined;
  const checksA = a.required_status_checks as Record<string, unknown> | undefined;
  c.that(
    checksA?.strict === false,
    'R5.68',
    `${where}: required_status_checks.strict was ${show(checksB?.strict)} before init and is ${show(checksA?.strict)} after, expected false (up-to-date requirement off)`,
  );
  c.that(
    isDeepStrictEqual(without(checksA, 'strict'), without(checksB, 'strict')),
    'R5.68',
    `${where}: required_status_checks other than strict were ${show(without(checksB, 'strict'))} before init and are ${show(without(checksA, 'strict'))} after; init must leave them unchanged`,
  );
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (k === 'required_status_checks') continue;
    c.that(
      isDeepStrictEqual(a[k], b[k]),
      'R5.68',
      `${where}: ${k} was ${show(b[k])} before init and is ${show(a[k])} after; init must leave it unchanged`,
    );
  }
}

/** The settings of a ruleset outside its rules, which `init` must leave as they were while completing it (Proposal R5.76). */
function unchangedRulesetFields(c: Check, where: string, before: RulesetDetail, after: RulesetDetail): void {
  for (const k of ['enforcement', 'target', 'conditions', 'bypass_actors'] as const)
    c.that(
      isDeepStrictEqual(after[k], before[k]),
      'R5.76',
      `${where}: ${k} was ${show(before[k])} before init and is ${show(after[k])} after; init must leave it unchanged (R5.68)`,
    );
}

/** The ruleset and branch-protection changes the drift step makes `init` apply, each of which its preview must name (Proposal R5.68). */
const PREVIEW_TERMS: [string, (out: string) => boolean][] = [
  [`the ruleset ${SEED}`, (o) => o.includes(SEED)],
  ['branch protection on main', (o) => /branch[ -]protection/i.test(o) && /\bmain\b/.test(o)],
  ['the up-to-date requirement', (o) => /up[ -]to[ -]date|strict/i.test(o)],
];

/**
 * Whether init's output names the change of merge methods to rebase only (Proposal R5.67), in whatever words init
 * uses (for example `allow merge methods rebase only`): some single line mentions `rebase` together with `merge`
 * or `only`.
 */
export function namesRebaseOnly(out: string): boolean {
  return out.split(/\r?\n/).some((line) => /\brebase\b/i.test(line) && /\b(?:merge|only)\b/i.test(line));
}

/** The items of the default-branch ruleset init's preview and read-back list (Proposal R5.76). */
export type RulesetItem = 'pull request' | 'stale approvals' | 'conversations' | 'status check' | 'force push' | 'deletion';
export const RULESET_ITEMS: RulesetItem[] = [
  'pull request',
  'stale approvals',
  'conversations',
  'status check',
  'force push',
  'deletion',
];
/** Loose terms per item, matched on one line; the status check line must also name the CI job. */
const ITEM_TERMS: Record<RulesetItem, (line: string) => boolean> = {
  'pull request': (l) => /pull[ -]?request/i.test(l),
  'stale approvals': (l) => /stale/i.test(l),
  conversations: (l) => /conversation/i.test(l),
  'status check': (l) => /status[ -]check/i.test(l) && new RegExp(`\\b${CI_JOB}\\b`).test(l),
  'force push': (l) => /force[ -]?push/i.test(l),
  deletion: (l) => /delet/i.test(l),
};

/** The items init's output does not name, in whatever words init uses: each item's terms on some line. */
export function namesRulesetItems(out: string, items: RulesetItem[]): RulesetItem[] {
  const lines = out.split(/\r?\n/);
  return items.filter((i) => !lines.some(ITEM_TERMS[i]));
}

/** The line of init's output saying it found no CI job (Proposal R5.77): one naming CI with a negation and find/found. */
export function noCiJobLine(out: string): string | undefined {
  return out
    .split(/\r?\n/)
    .find((l) => /\bCI\b/.test(l) && /\b(?:no|not|none)\b/i.test(l) && /found|find/i.test(l))
    ?.trim();
}

/** Whether init's output says it found no CI job (Proposal R5.77). */
export function namesNoCiJob(out: string): boolean {
  return noCiJobLine(out) !== undefined;
}

/** Whether init's output says the plan has no rulesets (Proposal R5.78): a line naming rulesets with the plan, 403 or the upgrade. */
export function namesNoRulesetsPlan(out: string): boolean {
  return out.split(/\r?\n/).some((l) => /ruleset/i.test(l) && /\bplan\b|403|upgrade/i.test(l));
}

/** The rules covering main and the detail of each ruleset they come from. */
async function covering(gh: GitHub, repo: string): Promise<{ rules: BranchRule[]; details: RulesetDetail[] }> {
  const rules = await branchRules(gh, repo);
  const details: RulesetDetail[] = [];
  for (const id of [...new Set(rules.map((r) => r.ruleset_id))])
    details.push((await gh.rest<RulesetDetail>('GET', `/repos/${repo}/rulesets/${id}`)).data);
  return { rules, details };
}

/** The rulesets and rules read, for a failure message (Proposal R1.14). */
const describeRead = (read: { rules: BranchRule[]; details: RulesetDetail[] }) =>
  `read: ${describeRulesets(read.rules, read.details)}; rules ${show(read.details.map((d) => ({ name: d.name, rules: d.rules })))}`;

/**
 * The covering rulesets after a restore, compared field by field with the snapshot (ids
 * ignored): one problem per missing, extra or different ruleset.
 */
export function snapshotProblems(snapshot: RulesetDetail[], now: RulesetDetail[]): string[] {
  const byName = (l: RulesetDetail[]) => [...l].sort((a, b) => a.name.localeCompare(b.name));
  const want = byName(snapshot);
  const got = byName(now);
  const problems: string[] = [];
  if (want.length !== got.length)
    problems.push(
      `rulesets covering main read back as [${got.map((d) => d.name).join(', ')}], expected init's [${want.map((d) => d.name).join(', ')}]`,
    );
  for (const w of want) {
    const g = got.find((x) => x.name === w.name);
    if (!g) continue;
    for (const k of RULESET_FIELDS)
      if (!isDeepStrictEqual(g[k], w[k]))
        problems.push(`ruleset "${w.name}" (id ${g.id}) reads back ${k} ${show(g[k])}, expected ${show(w[k])} as init set it`);
  }
  return problems;
}

/**
 * The option for a seed or restore write that sets or deletes a whole resource: sending it
 * again has no further effect, so a client with retry resends it after a transient GitHub
 * 5xx instead of failing the scenario. A write that creates something on each send (a
 * ruleset or label `POST`) never takes it.
 */
const REPEATABLE = { repeatable: true } as const;

/**
 * Deletes every ruleset covering main and fails when one still covers it. Each delete is
 * repeat-safe and treats 404 as deleted, so a resent delete GitHub had already applied passes.
 */
async function deleteCovering(gh: GitHub, repo: string, why: string): Promise<void> {
  const r = `/repos/${repo}`;
  for (const id of new Set((await branchRules(gh, repo)).map((x) => x.ruleset_id)))
    await gh.rest('DELETE', `${r}/rulesets/${id}`, undefined, [404], REPEATABLE);
  const left = await covering(gh, repo);
  if (left.rules.length)
    throw new Error(`${repo}: deleting the rulesets covering main ${why} did not stick; ${describeRead(left)}`);
}

/**
 * The drift step's seeding writes on `repo`, in order: merge settings and PR creation drifted
 * from init's, no `request` label, no ruleset covering main, then exactly one default-branch
 * ruleset (the Proposal leaves several open) that lacks most of R5.76 and requires branches to
 * be up to date, and classic protection that also requires it, each with one rule R5.76 and
 * R5.68 do not name. Returns the seeded ruleset's id and the answer to the settings write, timed
 * by `now`. The settings `PATCH`, the deletes and the protection `PUT` are resent after a
 * transient 5xx; the ruleset `POST` creates a new ruleset on each send, so it is sent once.
 */
export async function seedDrift(
  gh: GitHub,
  repo: string,
  now: () => number,
): Promise<{ seededId: number; write: SettingsAnswer }> {
  const r = `/repos/${repo}`;
  const patched = await gh.rest<InitSettingsRead | undefined>('PATCH', r, SEEDED_SETTINGS, [], REPEATABLE);
  // An answer without a body names no values; it is only reported, never judged.
  const write: SettingsAnswer = { status: patched.status, settings: patched.data ?? {}, at: now() };
  await gh.rest('DELETE', `${r}/labels/request`, undefined, [404], REPEATABLE);
  await deleteCovering(gh, repo, 'before seeding');
  const seededId = (
    await gh.rest<{ id: number }>('POST', `${r}/rulesets`, {
      name: SEED,
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      bypass_actors: [],
      rules: [
        {
          type: 'pull_request',
          parameters: {
            required_approving_review_count: 0,
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
          },
        },
        {
          type: 'required_status_checks',
          parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: SEED }] },
        },
        { type: 'required_linear_history' },
      ],
    })
  ).data.id;
  await gh.rest(
    'PUT',
    `${r}/branches/main/protection`,
    {
      required_status_checks: { strict: true, contexts: [SEED] },
      enforce_admins: null,
      required_pull_request_reviews: null,
      restrictions: null,
      required_linear_history: true,
    },
    [],
    REPEATABLE,
  );
  return { seededId, write };
}

export function initSettings(kitFor: KitFor): Scenario {
  return {
    id: 'init-settings',
    rules: [
      'R3.25',
      'R4.1',
      'R4.2',
      'R4.3',
      'R4.14',
      'R4.15',
      'R5.22',
      'R5.35',
      'R5.36',
      'R5.37',
      'R5.56',
      'R5.67',
      'R5.68',
      'R5.76',
      'R5.77',
      'R5.78',
      'R7.16',
    ],
    platforms: ['linux'],
    requires: ['nibfin'],
    run: (ctx) => run(ctx, kitFor(ctx)),
  };
}

async function run(ctx: RunContext, kit: Kit) {
  const c = new Check();
  const gh = kit.github;
  const facts = nibfinFacts(ctx);
  const { execution, peer } = ctx.sandbox;
  const rule = (l: string) =>
    l === 'request' || l === 'scope' || l === 'shaped' || l === 'delivered' ? 'R4.1' : l === 'pause' ? 'R4.2' : 'R4.3';

  for (const repo of [execution, peer]) {
    const have = await labels(gh, repo);
    for (const l of FLOW_LABELS) c.that(have.includes(l), rule(l), `${repo} has no label ${l} after init`);
  }

  const inits = facts.commands.filter((x) => x.args[0] === 'init');
  for (const [repo, cmd] of [
    [execution, inits[0]],
    [peer, inits[1]],
  ] as const) {
    const link = `https://github.com/${repo}/settings`;
    c.that(
      !!cmd && (cmd.stdout + cmd.stderr).includes(link),
      'R4.15',
      `init for ${repo} does not print the settings link ${link}`,
      !cmd,
    );
  }

  await checkRegistrations(c, kit, (await whoami(gh)).login);

  await prerequisites(c, gh, execution, 'public');
  await prerequisites(c, gh, peer, 'private');

  // The reset allows all three merge methods and leaves no ruleset or branch protection, so
  // rebase-only and the default-branch ruleset come from the provisioning init.
  for (const repo of [execution, peer]) await rebaseOnly(c, gh, repo, 'after the provisioning init');
  const outOf = (cmd: { stdout: string; stderr: string } | undefined) => (cmd ? cmd.stdout + cmd.stderr : '');
  const execOut = outOf(inits[0]);
  const peerOut = outOf(inits[1]);
  const initText = inits[0] ? `init output: ${tail(inits[0])}` : 'no init command was recorded';
  await c.part('R5.76', async () => {
    const read = await covering(gh, execution);
    for (const f of provisioningRulesetJudgment(read.details))
      c.fail(
        f.rule,
        `${execution}: the default-branch ruleset after the provisioning init: ${f.text}; ${describeRead(read)}; ${initText}`,
      );
  });
  const missing = namesRulesetItems(execOut, provisioningRulesetItems());
  c.that(
    !missing.length,
    'R5.76',
    `the provisioning init's output for ${execution} does not name the ruleset items ${missing.join(', ')}${inits[0] ? `: ${tail(inits[0])}` : ' (no init command was recorded)'}`,
    !inits[0],
  );
  await c.part('R3.25', async () => {
    const read = await covering(gh, execution);
    const ids = new Set(read.details.map((d) => d.id));
    const listed = await rulesets(gh, execution);
    const others = listed.filter((x) => !ids.has(x.id));
    c.that(
      !others.length,
      'R3.25',
      `${execution} has the rulesets ${others.map((x) => `"${x.name}" (id ${x.id})`).join(', ')} besides the one covering main after the provisioning init; init imposes no policy beyond its merge settings and the default-branch ruleset (R5.67–R5.68, R5.76–R5.78)`,
    );
    const extra = read.details.flatMap((d) =>
      rulesOf(d)
        .filter((x) => !(R576_TYPES as readonly string[]).includes(x.type))
        .map((x) => `${x.type} in "${d.name}"`),
    );
    c.that(
      !extra.length,
      'R3.25',
      `${execution}: the ruleset covering main has the rules ${extra.join(', ')}, which R5.76 does not name; ${describeRead(read)}`,
    );
    c.that(
      (await branchProtection(gh, execution)) === undefined,
      'R3.25',
      `${execution}: main has classic branch protection after the provisioning init on a sandbox the reset left with none; init adds none`,
    );
  });
  await c.part('R5.78', async () => {
    const listed = await rulesets(gh, peer);
    const rules = await branchRules(gh, peer);
    const protection = await branchProtection(gh, peer);
    const what = `rulesets listed [${listed.map((x) => x.name).join(', ')}], ${describeRulesets(rules, listed)}, branch protection ${protection === undefined ? 'none' : show(protection)}`;
    c.that(
      !listed.length && !rules.length,
      'R5.78',
      `${peer}, whose plan has no rulesets, has a ruleset after the provisioning init (${what}); init creates none there`,
    );
    c.that(
      protection === undefined,
      'R5.78',
      `${peer}: main has classic branch protection after the provisioning init (${what}); init does not fall back to it`,
    );
    c.that(
      !listed.length && !rules.length && protection === undefined,
      'R3.25',
      `${peer}: the provisioning init added policy (${what}); it imposes none there`,
    );
  });
  c.that(
    namesNoRulesetsPlan(peerOut),
    'R5.78',
    `the provisioning init's output for ${peer} does not say that its plan has no rulesets${inits[1] ? `: ${tail(inits[1])}` : ' (no init command was recorded)'}`,
    !inits[1],
  );

  // init's own rulesets on execution main, which every restore below puts back. A read failure
  // ends the scenario here, before anything is changed.
  const initRulesets = (await covering(gh, execution)).details;

  // The pull requests and branches before any init of this scenario; every restore removes what came after.
  const refs: RepoRefs = await repoRefs(gh, execution);
  const linkNote = await installLinkNote(c, kit, (await whoami(gh)).login);
  const runInit = () => ctx.ghNibfin(['init', '--yes']);
  const judgeWrites = (run: InitWrites, old: string[], when: string) => {
    for (const change of run.changes)
      c.fail('R5.35', `init --yes on ${execution} ${when} ${change}; init writes no file: ${tail(run.result)}`);
    if (!old.length && run.pulls.length)
      c.fail(
        'R5.37',
        `init --yes on ${execution} ${when} opened ${run.pulls.map((n) => `#${n}`).join(', ')} although main has no old Nibfin workflow file to delete: ${tail(run.result)}`,
      );
  };

  // Drift on the execution repository, then init again: it converges and writes nothing.
  const r = `/repos/${execution}`;
  let seededId: number | undefined;
  let failure: unknown;
  try {
    const seeding = await seedDrift(gh, execution, kit.now);
    seededId = seeding.seededId;
    // GitHub can read old values for a while after a write, so init is started only once the seeded settings
    // read back. One that never does is a failed setup of this scenario, not a verdict on init.
    const seededReads = await remoteReads(
      kit,
      DEADLINE.settingsSettle,
      SETTINGS_READ_MS,
      async () => (await gh.rest<InitSettingsRead>('GET', r)).data,
      (s) => !differing(s, SEEDED_SETTINGS).length,
    );
    const notTaken = differing(seededReads[seededReads.length - 1]?.value ?? {}, SEEDED_SETTINGS);
    if (notTaken.length)
      throw new Error(
        `seeding the settings on ${execution} did not take: ${notTaken.join('; ')}; GitHub answered the settings write with ${describeAnswer(seeding.write)}; reads after the write: [${eachRead(seededReads, seeding.write.at, "the write's answer")}]`,
      );
    const rulesetBefore = (await gh.rest<RulesetDetail>('GET', `${r}/rulesets/${seededId}`)).data;
    const seededTypes = rulesOf(rulesetBefore)
      .map((x) => x.type)
      .sort();
    const strictBefore = rulesOf(rulesetBefore).find((x) => x.type === 'required_status_checks')?.parameters
      ?.strict_required_status_checks_policy;
    if (
      strictBefore !== true ||
      !isDeepStrictEqual(seededTypes, ['pull_request', 'required_linear_history', 'required_status_checks'])
    )
      throw new Error(
        `seeding ruleset ${SEED} on ${execution} did not take: its rules read ${show(rulesetBefore.rules)}`,
      );
    const seededCover = await covering(gh, execution);
    if (!isDeepStrictEqual([...new Set(seededCover.rules.map((x) => x.ruleset_id))], [seededId]))
      throw new Error(`seeding ruleset ${SEED} on ${execution} did not make it the only one covering main; ${describeRead(seededCover)}`);
    const protectionBefore = await branchProtection(gh, execution);
    const seeded = protectionBefore as
      | { required_status_checks?: { strict?: unknown }; required_linear_history?: { enabled?: unknown } }
      | undefined;
    if (seeded?.required_status_checks?.strict !== true || seeded.required_linear_history?.enabled !== true) {
      throw new Error(`seeding branch protection on ${execution} main did not take: it reads ${show(protectionBefore)}`);
    }
    const rulesetIdsBefore = (await rulesets(gh, execution)).map((x) => x.id).sort((a, b) => a - b);

    const statusBefore = await readHostStatus(kit.ghNibfin);
    const hostBefore = hostSettings(statusBefore);
    const configBefore = await actionsConfig(gh, execution);
    const volsBefore = await volumes(ctx);
    const old = await oldWorkflowsOnMain(gh, execution);
    const second = await initWrites(gh, execution, refs, runInit);
    const again = second.result;
    c.that(again.code === 0, 'R5.35', `init --yes on a drifted ${execution} exited ${again.code}: ${tail(again)}`);
    checkNoCloudflare(c, `init --yes on a drifted ${execution}`, again);
    // GitHub can read old values for a while after a write, so the settings are read back until they hold, from
    // the moment init has exited; after a failed init there is nothing to wait for and one read is taken.
    const exitedAt = kit.now();
    const settingReads = await remoteReads(
      kit,
      again.code === 0 ? DEADLINE.settingsSettle : 0,
      SETTINGS_READ_MS,
      async () => (await gh.rest<InitSettingsRead>('GET', r)).data,
      initSettingsHold,
    );
    const data = settingReads[settingReads.length - 1]?.value ?? {};
    const drift = initSettingsHold(data)
      ? ''
      : `; ${describeSettingReads(settingReads, exitedAt)}; ${describeInitSteps(again)}`;
    c.that(
      data.pull_request_creation_policy === 'collaborators_only',
      'R4.14',
      `pull_request_creation_policy is ${String(data.pull_request_creation_policy)} after init, expected collaborators_only${drift}`,
    );
    c.that(
      data.delete_branch_on_merge === false,
      'R5.35',
      `delete_branch_on_merge is ${String(data.delete_branch_on_merge)} after init, expected false${drift}`,
    );
    c.that(
      (await labels(gh, execution)).includes('request'),
      'R5.35',
      'init did not recreate the deleted label request',
    );
    judgeWrites(second, old, 'on drifted settings');
    await c.part('R5.35', async () => {
      const changes = actionsConfigChanges(configBefore, await actionsConfig(gh, execution));
      c.that(
        !changes.length,
        'R5.35',
        `init --yes on ${execution} ${changes.join(', ')}; init sets no Secret or variable`,
      );
    });
    let statusAfter: HostStatus | undefined;
    await c.part('R5.36', async () => {
      statusAfter = await readHostStatus(kit.ghNibfin);
      const hostAfter = hostSettings(statusAfter);
      c.that(
        hostAfter === hostBefore,
        'R5.36',
        `init --yes on ${execution} changed the nibfin-host settings in gh nibfin status --json from [${hostBefore}] to [${hostAfter}]`,
      );
    });
    // A status that could not be read at all is already a problem of the part above.
    const hostsAfter = statusAfter;
    if (hostsAfter)
      await c.part('R5.36', async () => {
        const was = registeredHosts(statusBefore);
        const now = registeredHosts(hostsAfter);
        c.that(
          isDeepStrictEqual(now, was),
          'R5.36',
          `init --yes on ${execution} changed the hosts registered with the Worker in gh nibfin status --json from [${was.join(', ')}] to [${now.join(', ')}]; init installs no Runner`,
        );
      });
    const volsAfter = await volumes(ctx);
    c.that(
      volsAfter.join(',') === volsBefore.join(','),
      'R5.36',
      `init changed the Podman volumes from [${volsBefore.join(', ')}] to [${volsAfter.join(', ')}]`,
    );

    for (const problem of rebaseOnlyProblems(data, execution, 'after init --yes on a drift that re-enabled squash and merge commit'))
      c.fail('R5.67', `${problem}${drift}`);
    await c.part('R5.76', async () => {
      const rulesetAfter = (await gh.rest<RulesetDetail>('GET', `${r}/rulesets/${seededId}`)).data;
      const where = `${execution} ruleset ${SEED}`;
      const read = `rules before init ${show(rulesetBefore.rules)}, after ${show(rulesetAfter.rules)}`;
      for (const f of completionProblems(rulesOf(rulesetBefore), rulesOf(rulesetAfter), [], 'default'))
        c.fail(f.rule, `${where}: ${f.text}; ${read}`);
      unchangedRulesetFields(c, where, rulesetBefore, rulesetAfter);
    });
    await c.part('R5.68', async () =>
      compareProtection(c, execution, protectionBefore as Record<string, unknown>, await branchProtection(gh, execution)),
    );
    await c.part('R3.25', async () => {
      const idsAfter = (await rulesets(gh, execution)).map((x) => x.id).sort((a, b) => a - b);
      c.that(
        isDeepStrictEqual(idsAfter, rulesetIdsBefore),
        'R3.25',
        `init changed the rulesets of ${execution} from [${rulesetIdsBefore.join(', ')}] to [${idsAfter.join(', ')}]; it imposes no policy beyond its merge settings and the default-branch ruleset (R5.67–R5.68, R5.76–R5.78), and completes the ruleset already covering main instead of adding one (R5.76)`,
      );
    });
    const out = again.stdout + again.stderr;
    for (const [change, named] of PREVIEW_TERMS)
      c.that(named(out), 'R5.68', `the output of init --yes on ${execution} does not name the change to ${change}: ${tail(again)}`);
    const unnamed = namesRulesetItems(out, ['stale approvals', 'conversations', 'force push', 'deletion']);
    c.that(
      !unnamed.length,
      'R5.76',
      `the output of init --yes on ${execution} does not name the ruleset items it completed: ${unnamed.join(', ')}: ${tail(again)}`,
    );
    c.that(
      namesRebaseOnly(out),
      'R5.67',
      `the output of init --yes on ${execution} does not name the change of merge methods to rebase only: ${tail(again)}`,
    );
  } catch (error) {
    failure = error;
  }

  // Leave the repository as the provisioning init set it, whatever happened in a step: no seeded
  // policy, no pull request or branch an init added, main's content, init's settings, and init's own
  // rulesets re-created from the snapshot and read back. main is written while no policy covers it;
  // when that or a removal fails, the rest is still restored.
  const restore = async (): Promise<string[]> => {
    const ids = new Set((await rulesets(gh, execution)).filter((x) => x.name === SEED).map((x) => x.id));
    if (seededId !== undefined) ids.add(seededId);
    for (const id of ids) await gh.rest('DELETE', `${r}/rulesets/${id}`, undefined, [404], REPEATABLE);
    await deleteCovering(gh, execution, 'during the restore');
    // A resent delete GitHub had already applied answers 404; the read-back below still
    // reports protection that is left.
    if ((await branchProtection(gh, execution)) !== undefined)
      await gh.rest('DELETE', `${r}/branches/main/protection`, undefined, [404], REPEATABLE);
    const left = await removeInitWrites(kit, execution, refs);
    // Written without reading first: one read can be old and show init's values on a drifted repository.
    const patched = await gh.rest<InitSettingsRead | undefined>('PATCH', r, INIT_SETTINGS, [], REPEATABLE);
    if (!(await labels(gh, execution)).includes('request')) await gh.rest('POST', `${r}/labels`, { name: 'request' });
    for (const d of initRulesets) await gh.rest('POST', `${r}/rulesets`, rulesetBody(d, undefined));
    for (const x of await rulesets(gh, execution))
      if (x.name === SEED || ids.has(x.id)) left.push(`ruleset ${x.name} (id ${x.id})`);
    if ((await branchProtection(gh, execution)) !== undefined) left.push('branch protection on main');
    left.push(...snapshotProblems(initRulesets, (await covering(gh, execution)).details));
    // A read-back that fails is one more leftover, so the ones already found are still reported. The reads
    // are only counted: the same reason may also carry the seeding failure and every read of it.
    try {
      const from = kit.now();
      const reads = await remoteReads(
        kit,
        DEADLINE.settingsSettle,
        SETTINGS_READ_MS,
        async () => (await gh.rest<InitSettingsRead>('GET', r)).data,
        initSettingsHold,
      );
      const last = reads[reads.length - 1];
      const wrong = differing(last?.value ?? {}, INIT_SETTINGS);
      if (wrong.length)
        left.push(
          `settings not as init set them: ${wrong.join(', ')}; GitHub answered the restore's write with ${describeAnswer({ status: patched.status, settings: patched.data ?? {} })}; ${reads.length} reads over ${(((last?.at ?? from) - from) / 1000).toFixed(1)} s`,
        );
    } catch (error) {
      left.push(`the settings could not be read back: ${message(error)}`);
    }
    return left;
  };
  const finish = async (step: string, failed: unknown): Promise<void> => {
    // A throw below ends the scenario, so it carries the problems the checks recorded so far.
    const recorded = c.problems.length ? `; recorded before: ${c.problems.join('; ')}` : '';
    const also = (failed === undefined ? '' : `; the step had also failed: ${message(failed)}`) + recorded;
    let left: string[];
    try {
      left = await restore();
    } catch (error) {
      throw new Error(`restoring ${execution} after ${step} failed: ${message(error)}${also}`, { cause: error });
    }
    if (left.length) throw new Error(`restoring ${execution} after ${step} did not stick: ${left.join('; ')}${also}`);
    if (failed !== undefined) throw recorded ? new Error(message(failed) + recorded, { cause: failed }) : failed;
  };
  await finish('the drift step', failure);

  // A step that writes main past init's ruleset must not start while a Nibfin stage could merge.
  // Earlier scenarios of the leg leave Issues open and may leave runs or Job containers, so that work
  // is ended first; an Issue still open afterwards stops the step.
  const quiesceBeforeMain = async (step: string): Promise<void> => {
    const closed = await quiesceSandboxClosing(kit, execution);
    const open = await settleOpenIssues(kit, execution, closed);
    if (open.length)
      throw new Error(
        redact(
          `${execution} has open Issue ${open.map((i) => `#${i.read.number}`).join(', ')} after the quiesce closed the earlier ones and closing them again for ${Math.round(DEADLINE.issueSettle / 1000)} s did not make them read closed: ${open.map((i) => describeIssueRead(i.read, i.targetedByQuiesce)).join('; ')}; ${step} writes main past init's ruleset, which needs no Nibfin stage able to merge, so it did not start`,
          kit.secrets(),
        ),
      );
  };

  // The traditional delivery mode (Proposal R7.16): with waitForCi on main, init completes its own
  // default-mode ruleset with the CI job as required status check (R5.76).
  let waitFailure: unknown;
  try {
    await quiesceBeforeMain('the waitForCi step');
    await writeFixtureContent(kit, execution, [WAIT_FOR_CI]);
    const before = await covering(gh, execution);
    const idsBefore = (await rulesets(gh, execution)).map((x) => x.id).sort((a, b) => a - b);
    const old = await oldWorkflowsOnMain(gh, execution);
    const waiting = await initWrites(gh, execution, refs, runInit);
    const result = waiting.result;
    const when = 'with waitForCi true on main';
    c.that(result.code === 0, 'R5.35', `init --yes on ${execution} ${when} exited ${result.code}: ${tail(result)}`);
    checkNoCloudflare(c, `init --yes on ${execution} ${when}`, result);
    judgeWrites(waiting, old, when);
    await c.part('R5.76', async () => {
      const after = await covering(gh, execution);
      const where = `${execution} after init --yes ${when}`;
      const was = before.details[0];
      const now = after.details[0];
      const idsAfter = (await rulesets(gh, execution)).map((x) => x.id).sort((a, b) => a - b);
      c.that(
        isDeepStrictEqual(idsAfter, idsBefore),
        'R3.25',
        `${where}: the rulesets changed from [${idsBefore.join(', ')}] to [${idsAfter.join(', ')}]; init imposes no policy beyond its merge settings and the default-branch ruleset (R5.67–R5.68, R5.76–R5.78), and completes the ruleset already covering main instead of adding one (R5.76)`,
      );
      if (before.details.length !== 1 || after.details.length !== 1 || !was || !now || was.id !== now.id) {
        c.fail(
          'R5.76',
          `${where}: expected the one ruleset covering main before init to stay the only one; before ${describeRead(before)}; after ${describeRead(after)}`,
        );
        return;
      }
      const read = `rules before init ${show(was.rules)}, after ${show(now.rules)}`;
      const found = completionProblems(rulesOf(was), rulesOf(now), [CI_JOB], 'traditional');
      const note = found.length && found.every((f) => f.ci) ? `; ${CI_HISTORY_NOTE}` : '';
      for (const f of found) c.fail(f.rule, `${where}: ${f.text}; ${read}${note}`);
      unchangedRulesetFields(c, where, was, now);
      c.that(
        contextsOf(rulesOf(now).find((x) => x.type === 'required_status_checks')).includes(CI_JOB),
        'R7.16',
        `${where}: with waitForCi true init requires the CI job ${CI_JOB}, but the ruleset does not; ${read}`,
      );
    });
    c.that(
      !namesRulesetItems(result.stdout + result.stderr, ['status check']).length,
      'R5.76',
      `the output of init --yes on ${execution} ${when} does not name the required status check ${CI_JOB}: ${tail(result)}`,
    );
  } catch (error) {
    waitFailure = error;
  }
  await finish('the waitForCi step', waitFailure);

  // No CI job in the traditional mode (Proposal R5.77): main with waitForCi, without the sandbox
  // CI workflow and with no ruleset.
  let noCiFailure: unknown;
  try {
    await quiesceBeforeMain('the no-CI-job step');
    await writeFixtureContent(kit, execution, [WAIT_FOR_CI, { path: CI_WORKFLOW, delete: true }]);
    await deleteCovering(gh, execution, 'before the no-CI-job init');
    const old = await oldWorkflowsOnMain(gh, execution);
    const third = await initWrites(gh, execution, refs, runInit);
    const noCi = third.result;
    c.that(
      noCi.code === 0,
      'R5.35',
      `init --yes on ${execution} with no CI workflow on main exited ${noCi.code}: ${tail(noCi)}`,
    );
    checkNoCloudflare(c, `init --yes on ${execution} with no CI workflow on main`, noCi);
    judgeWrites(third, old, 'with no CI workflow on main');
    await c.part('R5.77', async () => {
      const read = await covering(gh, execution);
      const where = `${execution} after init --yes with no CI workflow on main`;
      if (read.details.length !== 1) {
        c.fail('R5.77', `${where}: ${read.details.length} rulesets cover main, expected exactly one; ${describeRead(read)}`);
        return;
      }
      for (const f of rulesetGaps(rulesOf(read.details[0] as RulesetDetail), 'none', true, 'traditional'))
        c.fail(f.rule, `${where}: ${f.text}; ${describeRead(read)}`);
    });
    c.that(
      namesNoCiJob(noCi.stdout + noCi.stderr),
      'R5.77',
      `the output of init --yes on ${execution} with no CI workflow on main does not say that no CI job was found: ${tail(noCi)}`,
    );
  } catch (error) {
    noCiFailure = error;
  }
  await finish('the no-CI-job step', noCiFailure);

  return withNote(c.outcome(
    `both sandboxes registered with the gh login's Worker, which this host uses; labels, PR creation policy, rebase-only merge and settings link set on both, with no Secret or variable from init; in the default delivery mode the public one got the default-branch ruleset with every R5.76 rule and no required status check, and the private one, without rulesets on its plan, none and no protection; a second init converged without writing to main, opening a PR, creating a branch or changing nibfin-host or the Worker's hosts, restored rebase-only, completed a seeded ruleset in place, which kept its own required checks and gained none, and turned off the up-to-date requirement of branch protection; with waitForCi true init required the CI job without the up-to-date requirement; with no CI workflow in that mode init created the ruleset without required checks and said so; every init of this scenario needed no Cloudflare login and mentioned no Cloudflare; init's rulesets were restored`,
  ), linkNote);
}
