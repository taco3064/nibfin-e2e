import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { IMAGE_DIGEST, KNOWN_VISIBILITY, SANDBOX } from './host/config.ts';
import { MAX_REASON } from './gate/file.ts';
import { mustRun } from './host/exec.ts';
import type { ExecResult } from './host/exec.ts';
import { installGhNibfin } from './host/ghnibfin.ts';
import {
  baselineOf,
  hasUserManager,
  hostPeriodicRun,
  readHostState,
  readPeriodic,
  readTask,
  readVmPeriodic,
  seedWslconfig,
  userRuntimeDir,
} from './host/hoststate.ts';
import type { HostRun, HostState, TaskDetail } from './host/hoststate.ts';
import { GitHubError } from './host/github.ts';
import type { GitHub } from './host/github.ts';
import { writeClaudeLogin } from './host/login.ts';
import { preparePeer, teardownPeer } from './host/peer.ts';
import type { PeerFacts } from './host/peer.ts';
import { preparePodman, startPodmanMachine } from './host/podman.ts';
import {
  branchRules,
  describeRulesets,
  mainHead,
  onlineRunners,
  readTemplate,
  requiredChecks,
  resetSandbox,
  rulesets,
} from './host/sandbox.ts';
import type { RequiredCheck } from './host/sandbox.ts';
import type { HostServices } from './host/services.ts';
import type { Platform, ProvisioningStep, RunContext, StepOutcome } from './types.ts';
import { readMain } from '../scenarios/lib/image.ts';
import type { MainReading } from '../scenarios/lib/image.ts';
import { createKit } from '../scenarios/lib/kit.ts';
import type { Kit } from '../scenarios/lib/kit.ts';
import { DEADLINE, remoteWait } from '../scenarios/lib/waits.ts';
import { runObservedJob } from '../scenarios/lib/observed.ts';
import type { StartTaskRecord, TaskSeen } from '../scenarios/lib/github.ts';
import { startTask } from '../scenarios/lib/start-task.ts';
import { requireProvider, setRunnerProvider } from '../scenarios/lib/runner-env.ts';
import { slotsOf } from '../scenarios/lib/runners.ts';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Records the scheduled tasks new against `before` and the one that runs `podman machine
 * start` (Proposal R5.13), with the same match the R5.12 and R5.13 scenarios use. It never
 * rejects: a failed list read is kept as the record's `error`, and a failed detail read is
 * kept on that task while the others are still read, so this record never fails provisioning.
 */
export async function recordStartTask(
  readTasks: () => Promise<string[]>,
  readDetail: (task: string) => Promise<TaskDetail>,
  before: string[],
): Promise<StartTaskRecord> {
  let names: string[];
  try {
    names = (await readTasks()).filter((t) => !before.includes(t));
  } catch (error) {
    return { tasks: [], error: message(error) };
  }
  const tasks: TaskSeen[] = [];
  const read: { t: string; d: TaskDetail }[] = [];
  for (const name of names) {
    try {
      const d = await readDetail(name);
      tasks.push({ name, actions: d.actions, triggers: d.triggers });
      read.push({ t: name, d });
    } catch (error) {
      tasks.push({ name, error: message(error) });
    }
  }
  const start = startTask(read)?.t;
  const task = tasks.find((t) => t.name === start);
  return task ? { tasks, task } : { tasks };
}

/** Room the output leaves in a filed reason for the command and step prefixes, so `cap` never cuts its end. */
export const OUTPUT_BUDGET = MAX_REASON - 500;

/**
 * How many Runners the `nibfin` step adds on each platform: `claude-<n>` slots, which it then
 * switches to the scripted provider. The Linux leg runs on a 4 vCPU, 16 GB GitHub-hosted host,
 * so four Jobs fit at once; the Windows leg keeps two (macOS host provisioning is not supported
 * yet and keeps two as well). Scenarios read the count from the step's `runnerCount` fact.
 */
export const RUNNER_COUNT = { linux: 4, macos: 2, windows: 2 } satisfies Record<Platform, number>;

/** The end of `text` in at most `max` characters, marked with `…` at the front when cut. */
const lastOf = (text: string, max: number) => (text.length <= max ? text : `…${text.slice(text.length - max + 1)}`);

/**
 * The output a failed command adds to its reason (Proposal R1.14): both streams, each keeping its end.
 * A stream alone is shown unlabelled. When both have text each gets half the budget, and a stream
 * shorter than its half gives the rest to the other. Returns '' when neither stream has text.
 */
export function outputOf(r: ExecResult, budget = OUTPUT_BUDGET): string {
  const stderr = r.stderr.trim();
  const stdout = r.stdout.trim();
  if (!stderr || !stdout) return lastOf(stderr || stdout, budget);
  const room = budget - 'stderr: \nstdout: '.length;
  const err = lastOf(stderr, room - Math.min(stdout.length, Math.floor(room / 2)));
  return `stderr: ${err}\nstdout: ${lastOf(stdout, room - err.length)}`;
}

/** Resets both sandboxes and reads them back; throws listing what is left. */
async function resetBoth(host: HostServices, ctx: RunContext): Promise<string> {
  const deps = { github: host.github, template: readTemplate(join(host.repoRoot, 'sandbox-template')), log: ctx.log };
  const left = [
    ...(await resetSandbox(deps, SANDBOX.execution, KNOWN_VISIBILITY.execution)),
    ...(await resetSandbox(deps, SANDBOX.peer, KNOWN_VISIBILITY.peer)),
  ];
  if (left.length) throw new Error(`sandbox read-back is not clean: ${left.join('; ')}`);
  return `${SANDBOX.execution} (public) and ${SANDBOX.peer} (private) reset and read back clean`;
}

/** Whether `status --json` lists a local claude Runner; undefined when the output cannot tell. */
export function claudeRunnersLeft(stdout: string): boolean | undefined {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const runners = (v as { host?: { runners?: { runners?: unknown } } } | null)?.host?.runners?.runners;
  if (runners === null) return false;
  if (!Array.isArray(runners)) return undefined;
  return runners.some((r) => (r as { provider?: unknown } | null)?.provider === 'claude');
}

export interface InitPr {
  number: number;
  headSha: string;
  workflows: string[];
  digests: string[];
}

/** The single open pull request `init` opened, its workflow files and the image digests they pin. */
export async function readInitPr(gh: GitHub, repo: string): Promise<InitPr> {
  const r = `/repos/${repo}`;
  const pulls = await gh.list<{ number: number; head: { sha: string } }>(`${r}/pulls?state=open`);
  const [pr] = pulls;
  if (pulls.length !== 1 || !pr)
    throw new Error(`${repo}: expected exactly one open pull request after init, found ${pulls.length}`);
  const files = await gh.list<{ filename: string; status: string }>(`${r}/pulls/${pr.number}/files`);
  const workflows = files
    .filter((f) => f.status !== 'removed' && f.filename.startsWith('.github/workflows/'))
    .map((f) => f.filename);
  const digests = new Set<string>();
  for (const path of workflows) {
    const { data } = await gh.rest<{ content: string }>(
      'GET',
      `${r}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${pr.head.sha}`,
    );
    const text = Buffer.from(data.content, 'base64').toString('utf8');
    for (const m of text.matchAll(IMAGE_DIGEST)) digests.add(m[1] as string);
  }
  return { number: pr.number, headSha: pr.head.sha, workflows, digests: [...digests].sort() };
}

/** How often the init merge reads the required checks again while it waits. */
export const CHECK_POLL_MS = 15_000;

/** One required check as last read on the PR head. */
export interface CheckState {
  check: RequiredCheck;
  state: 'passed' | 'failed' | 'pending';
  /** `<status>/<conclusion>` of the latest check run, a commit status, or `no check run`. */
  seen: string;
}

const PASSING_CONCLUSIONS = ['success', 'neutral', 'skipped'];

interface CheckRun {
  id: number;
  status: string;
  conclusion: string | null;
}

/** Reads each required check on `sha`: its latest check run (by the integration when given) and its commit status. */
export async function readChecks(gh: GitHub, repo: string, sha: string, checks: RequiredCheck[]): Promise<CheckState[]> {
  const r = `/repos/${repo}/commits/${sha}`;
  const { data: combined } = await gh.rest<{ statuses?: { context: string; state: string }[] }>('GET', `${r}/status`);
  const out: CheckState[] = [];
  for (const check of checks) {
    const app = check.integration_id === undefined ? '' : `&app_id=${check.integration_id}`;
    const { data } = await gh.rest<{ check_runs?: CheckRun[] }>(
      'GET',
      `${r}/check-runs?check_name=${encodeURIComponent(check.context)}&filter=latest&per_page=100${app}`,
    );
    const run = (data?.check_runs ?? []).reduce<CheckRun | undefined>((a, b) => (a && a.id > b.id ? a : b), undefined);
    const status = combined?.statuses?.find((s) => s.context === check.context)?.state;
    const parts: string[] = [];
    if (run) parts.push(`${run.status}/${run.conclusion ?? 'none'}`);
    if (status) parts.push(`commit status ${status}`);
    const runPassed = run?.status === 'completed' && PASSING_CONCLUSIONS.includes(run.conclusion ?? '');
    const runFailed = run?.status === 'completed' && !runPassed;
    const state =
      runPassed || status === 'success'
        ? 'passed'
        : runFailed || status === 'failure' || status === 'error'
          ? 'failed'
          : 'pending';
    out.push({ check, state, seen: parts.length ? parts.join(', ') : 'no check run' });
  }
  return out;
}

const listChecks = (states: CheckState[]) => states.map((s) => `${s.check.context}: ${s.seen}`).join('; ');

/**
 * Rebase-merges the init PR as the Owner would (Proposal R5.54) and reads back its workflows
 * on main. When the rules covering main require status checks (init's default-branch ruleset,
 * Proposal R5.76), it first waits up to DEADLINE.initChecks for every one of them to pass on the
 * PR head, as Core does (R3.25); a failed check ends the wait at once. With none required (the
 * private peer, R3.55 and R5.78, or no CI job found, R5.77) it merges at once.
 */
export async function mergeInitPr(
  gh: GitHub,
  wait: Pick<Kit, 'now' | 'sleep' | 'signal'>,
  repo: string,
  pr: InitPr,
): Promise<void> {
  const r = `/repos/${repo}`;
  const rules = await branchRules(gh, repo);
  const checks = requiredChecks(rules);
  const known = rules.length ? await rulesets(gh, repo) : [];
  const body = { merge_method: 'rebase', sha: pr.headSha };
  const mergePath = `${r}/pulls/${pr.number}/merge`;
  const merge = async (allow: number[]): Promise<{ status: number; message: string }> => {
    try {
      const got = await gh.rest<{ message?: unknown } | undefined>('PUT', mergePath, body, allow);
      return { status: got.status, message: String(got.data?.message ?? '') };
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      throw new Error(
        `${repo}: merging init PR #${pr.number} (head ${pr.headSha}, method rebase) was refused: ${error.message}; ${describeRulesets(rules, known)}`,
        { cause: error },
      );
    }
  };

  if (!checks.length) {
    await merge([]);
  } else {
    const ids = [...new Set(checks.map((c) => c.ruleset_id))];
    const named = ids
      .map((id) => `ruleset ${known.find((k) => k.id === id)?.name ?? 'name unread'} (${id})`)
      .join(', ');
    let last: CheckState[] = [];
    let lastRefusal = '';
    try {
      await remoteWait(wait, `required checks of ${named}`, DEADLINE.initChecks, CHECK_POLL_MS, async () => {
        last = await readChecks(gh, repo, pr.headSha, checks);
        if (last.some((s) => s.state === 'failed'))
          throw new Error(
            `${repo}: init PR #${pr.number} was not merged: a required check of ${named} failed: ${listChecks(last)}`,
          );
        if (last.some((s) => s.state === 'pending')) return undefined;
        // GitHub may report the PR mergeable a moment after the checks complete; a 405 changes nothing.
        const got = await merge([405]);
        if (got.status === 405) {
          lastRefusal = got.message;
          return undefined;
        }
        return true;
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('timed out after '))
        throw new Error(
          `${repo}: init PR #${pr.number} was not merged: ${error.message}: ${listChecks(last)}${lastRefusal ? `; the last merge attempt was refused with 405: ${lastRefusal}; ${describeRulesets(rules, known)}` : ''}`,
          { cause: error },
        );
      throw error;
    }
  }
  for (const path of pr.workflows) {
    const got = await gh.rest(
      'GET',
      `${r}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=main`,
      undefined,
      [404],
    );
    if (got.status === 404) throw new Error(`${repo}: ${path} is not on main after merging #${pr.number}`);
  }
}

/** main's head commit and tree right after the init PR merged. */
async function baseline(gh: GitHub, repo: string): Promise<{ commit: string; tree: string }> {
  const head = await mainHead(gh, repo);
  if (!head) throw new Error(`${repo}: branch main does not exist after merging the init PR`);
  return head;
}

/**
 * Adds the periodic baseline (Proposal R5.17) to the host state before runner add. A failed
 * read is kept as `{ error }`, so only the scenario that needs it fails. On Windows the
 * podman machine is started to read inside the VM and stopped again, so that runner add
 * still finds it stopped; a failed stop throws.
 */
export async function readPeriodicBaseline(
  run: HostRun,
  host: Pick<HostServices, 'env' | 'exec'>,
  before: HostState,
): Promise<void> {
  if (before.platform === 'linux') {
    const runtime = userRuntimeDir(host.env);
    before.periodic = await baselineOf(() =>
      readPeriodic(hostPeriodicRun(run, runtime), { noManagerOk: !hasUserManager(runtime, existsSync) }),
    );
    return;
  }
  const start = await startPodmanMachine(host.exec);
  if (start.code !== 0) {
    before.vm = { error: `podman machine start exited ${start.code}: ${outputOf(start) || 'no output'}` };
    return;
  }
  before.vm = await baselineOf(() => readVmPeriodic(run));
  const stop = await host.exec(['podman', 'machine', 'stop']);
  if (stop.code !== 0)
    throw new Error(`podman machine stop after reading the VM baseline exited ${stop.code}: ${outputOf(stop)}`);
}

/** Host provisioning, in the order the steps run (Issue #283). */
export function createProvisioning(host: HostServices): ProvisioningStep[] {
  return [
    {
      id: 'gh-nibfin',
      run: async (ctx) => ({
        status: 'passed',
        reason: await installGhNibfin(host, ctx.target.ghNibfinCommit, ctx.target.platform),
      }),
    },
    {
      id: 'podman',
      run: async (ctx) => ({ status: 'passed', reason: await preparePodman(host, ctx.target.platform) }),
    },
    {
      id: 'claude-login',
      requires: ['podman'],
      run: async (ctx) => ({ status: 'passed', reason: await writeClaudeLogin(host, ctx.target.platform) }),
    },
    {
      id: 'sandboxes',
      async run(ctx): Promise<StepOutcome> {
        const online = await onlineRunners(host.github, SANDBOX.execution);
        if (online.length) {
          return {
            status: 'failed',
            reason:
              `another host appears to be using the sandboxes: runner registrations ${online.join(', ')} are online on ${SANDBOX.execution}; ` +
              'nothing was reset. Only one host may use the sandboxes at a time, so matrix legs must run one after another',
            facts: { guard: 'refused' },
          };
        }
        try {
          return { status: 'passed', reason: await resetBoth(host, ctx), facts: { guard: 'passed' } };
        } catch (error) {
          return { status: 'failed', reason: message(error), facts: { guard: 'passed' } };
        }
      },
      async teardown(ctx) {
        if (ctx.facts('sandboxes')?.guard !== 'passed')
          return { status: 'passed', reason: 'this host did not reset the sandboxes; nothing to clean' };
        return { status: 'passed', reason: await resetBoth(host, ctx) };
      },
    },
    {
      id: 'nibfin',
      requires: ['gh-nibfin', 'podman', 'claude-login', 'sandboxes'],
      async run(ctx): Promise<StepOutcome> {
        const commands: { args: string[]; code: number; stdout: string; stderr: string }[] = [];
        const facts: Record<string, unknown> = { commands };
        const nibfin = async (args: string[]) => {
          const r = await ctx.ghNibfin(args);
          commands.push({ args, ...r });
          if (r.code !== 0) throw new Error(`gh nibfin ${args.join(' ')} exited ${r.code}: ${outputOf(r)}`);
        };
        try {
          await mustRun(host.exec, [
            'git',
            'clone',
            '--quiet',
            `https://github.com/${SANDBOX.execution}.git`,
            ctx.executionDir,
          ]);
          // The host state before runner add, so scenarios can see what the always-on setup changed.
          if (ctx.target.platform === 'windows') seedWslconfig();
          const run: HostRun = (argv, env) => host.exec(argv, { env });
          const before = await readHostState(run, ctx.target.platform, { env: host.env });
          await readPeriodicBaseline(run, host, before);
          facts.hostBefore = before;
          const count = RUNNER_COUNT[ctx.target.platform];
          facts.runnerCount = count;
          facts.runnerAdd = true;
          await nibfin(['runner', 'add', 'claude', '--count', String(count), '--yes']);
          // What runner add left on Windows, so runner-remove can tell which start task it must see removed.
          if (before.platform === 'windows')
            facts.startTask = await recordStartTask(
              async () => {
                const s = await readHostState(run, 'windows');
                return s.platform === 'windows' ? s.tasks : [];
              },
              (t) => readTask(run, t),
              before.tasks,
            );
          // Every sandbox Runner runs the test-only scripted provider (Proposal R8.26, R8.27):
          // runner add wrote claude, and only the Runner's own .env selects a provider (R4.17).
          // No Issue exists yet, so every Runner is idle.
          const kit = createKit(host, ctx);
          // When the switch was issued and when the Runners settled, so later checks can name the restart.
          facts.providerRestart = await setRunnerProvider(kit, 'scripted', slotsOf(count), count);
          await requireProvider(kit, 'scripted', count);
          facts.provider = 'scripted';
          // GHCR :main right before and right after init, so image-digest judges the newest
          // main image as of init (Proposal R8.7) even when :main moves later in the run (R8.1).
          // A failed read is recorded as its error and never fails this step.
          const mainAtInit: { before: MainReading; after?: MainReading } = { before: await readMain(host.fetch) };
          facts.mainAtInit = mainAtInit;
          await nibfin(['init', '--yes']);
          mainAtInit.after = await readMain(host.fetch);
          await nibfin(['init', '-R', SANDBOX.peer, '--yes']);
          const execution = await readInitPr(host.github, SANDBOX.execution);
          const peer = await readInitPr(host.github, SANDBOX.peer);
          facts.executionPr = execution.number;
          facts.peerPr = peer.number;
          const [digest] = execution.digests;
          if (execution.digests.length !== 1 || digest === undefined) {
            throw new Error(
              `${SANDBOX.execution}: init PR #${execution.number} pins ${execution.digests.length ? `conflicting image digests ${execution.digests.join(', ')}` : 'no ghcr.io/taco3064/nibfin@sha256 image'}`,
            );
          }
          facts.imageDigest = digest;
          await mergeInitPr(host.github, kit, SANDBOX.execution, execution);
          await mergeInitPr(host.github, kit, SANDBOX.peer, peer);
          // Nothing else writes main between the merges and this read: no Issue exists yet.
          // Fixtures start from these trees (scenarios/lib/fixture.ts).
          facts.executionBaseline = await baseline(host.github, SANDBOX.execution);
          facts.peerBaseline = await baseline(host.github, SANDBOX.peer);
          return {
            status: 'passed',
            reason: `${count} Runners added on the scripted provider; init PRs #${execution.number} and #${peer.number} merged; image ${digest}`,
            facts,
          };
        } catch (error) {
          return { status: 'failed', reason: message(error), facts };
        }
      },
      async teardown(ctx) {
        if (ctx.facts('nibfin')?.runnerAdd !== true)
          return { status: 'passed', reason: 'runner add did not run; nothing to remove' };
        // A scenario may already have removed every Runner (runner-remove); then runner remove has nothing to do.
        const status = await ctx.ghNibfin(['status', '--json']);
        if (status.code === 0 && claudeRunnersLeft(status.stdout) === false)
          return { status: 'passed', reason: 'no local Runners left' };
        const r = await ctx.ghNibfin(['runner', 'remove', 'claude', '--yes']);
        if (r.code !== 0)
          return { status: 'failed', reason: `gh nibfin runner remove claude --yes exited ${r.code}: ${outputOf(r)}` };
        return { status: 'passed', reason: 'local Runners removed' };
      },
    },
    {
      // One agent fixture through Shape → Deliver → Review, observed once per run for
      // several scenarios (Issue #299). The sandbox reset removes what it leaves.
      id: 'observed-job',
      requires: ['nibfin'],
      run: (ctx) => runObservedJob(createKit(host, ctx), { realAi: ctx.target.realAi }),
    },
    {
      // The collaborator's side (Issue #300): its teardown runs before nibfin's and the sandbox reset.
      id: 'collaborator',
      requires: ['gh-nibfin', 'podman', 'nibfin'],
      async run(ctx): Promise<StepOutcome> {
        const facts: PeerFacts = {};
        try {
          const reason = await preparePeer(host, ctx.target.platform, facts);
          return { status: 'passed', reason, facts: { ...facts } };
        } catch (error) {
          return { status: 'failed', reason: message(error), facts: { ...facts } };
        }
      },
      async teardown(ctx) {
        const problems = await teardownPeer(host, ctx.facts('collaborator') as PeerFacts | undefined);
        if (problems.length) return { status: 'failed', reason: problems.join('; ') };
        return { status: 'passed', reason: "the collaborator's local Runners and this run's SSH key are removed" };
      },
    },
  ];
}
