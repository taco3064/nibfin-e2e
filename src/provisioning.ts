import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { removeAppToken, writeAppToken } from './host/app-token.ts';
import {
  IMAGE_DIGEST,
  KNOWN_VISIBILITY,
  OWNER_PROFILE,
  SANDBOX,
  STAGING_APP_CLIENT_ID,
  STAGING_APP_SLUG,
  STAGING_WORKER_URL,
  requireEnv,
} from './host/config.ts';
import { MAX_REASON } from './gate/file.ts';
import { mustRun } from './host/exec.ts';
import type { ExecResult } from './host/exec.ts';
import { createGitHub } from './host/github.ts';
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
import { writeClaudeLogin } from './host/login.ts';
import { preparePeer, teardownPeer } from './host/peer.ts';
import type { PeerFacts } from './host/peer.ts';
import { preparePodman, startPodmanMachine } from './host/podman.ts';
import { waitForCoreLimit } from './host/ratelimit.ts';
import { mainHead, readTemplate, resetSandbox } from './host/sandbox.ts';
import type { HostServices } from './host/services.ts';
import type { Platform, ProvisioningStep, RunContext, StepOutcome } from './types.ts';
import { quiesceSandbox } from '../scenarios/lib/fixture.ts';
import {
  errorLine,
  hostText,
  listsRepo,
  logDeletedIssueJobs,
  otherHostsOnline,
  readHostStatus,
  restProblem,
  sameUrl,
  slotTotal,
  withoutDeletedIssueJobs,
  workerOfOwner,
} from '../scenarios/lib/host-status.ts';
import type { HostJob, HostStatus } from '../scenarios/lib/host-status.ts';
import { redact, redactDeep } from '../scenarios/lib/checks.ts';
import { openPulls } from '../scenarios/lib/github.ts';
import { readMain } from '../scenarios/lib/image.ts';
import type { MainReading } from '../scenarios/lib/image.ts';
import { createKit } from '../scenarios/lib/kit.ts';
import type { Kit } from '../scenarios/lib/kit.ts';
import { remoteWait } from '../scenarios/lib/waits.ts';
import { runObservedJob } from '../scenarios/lib/observed.ts';
import type { StartTaskRecord, TaskSeen } from '../scenarios/lib/github.ts';
import { startTask } from '../scenarios/lib/start-task.ts';
import {
  removeClaudeSlots,
  requireProvider,
  setRunnerProvider,
  slotsToClaude,
  writeStationProvider,
} from '../scenarios/lib/runner-env.ts';
import { waitForIdleRunners } from '../scenarios/lib/runners.ts';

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
 * How many concurrent jobs the `nibfin` step's station gets on each platform (Proposal R5.79); the
 * station then runs the scripted provider. The Linux leg runs on a 4 vCPU, 16 GB GitHub-hosted host,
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

/** The account whose installation of the staging App the sandboxes are registered under. */
const OWNER = SANDBOX.execution.split('/')[0] as string;

/**
 * How long the guard gives another host to go offline. It must stay longer than the Worker's limit
 * for a silent host, so that a host whose VM just ended drops out of the count within the wait: the
 * Worker stops counting a host 100 s after its last sign of life (`aliveLimitMs` in nibfin-core's
 * `src/worker/alive.ts`, described in "Sign of life" of its `src/worker/README.md`).
 */
export const GUARD_WAIT_MS = 5 * 60_000;
/** How long the sandboxes' teardown waits for this host's slots to be idle before it resets. */
export const REST_WAIT_MS = 6 * 60_000;
/** How long the `nibfin` teardown waits for one sandbox's Job containers: `station remove` waits without a limit. */
const TEARDOWN_QUIESCE_MS = 5 * 60_000;
const STATUS_POLL_MS = 15_000;

/**
 * Why the sandboxes must not be reset now, or undefined when they may be (Proposal R8.19: one host
 * at a time). It reads `gh nibfin status --json` before the clone of the sandbox exists, so outside
 * any repository, and needs the staging App installed on the test owner and the owner's App user
 * token. While the staging Worker has another host online it reads again, up to GUARD_WAIT_MS. The
 * Worker lists its hosts only through this machine's own station, so without one (source `gist`)
 * they cannot be counted and the reset goes on. A host list or count that cannot be read throws.
 *
 * The Worker lists only the installations that hold the user's registrations or hosts, so before
 * anything is registered a gist status shows the staging Worker as one entry with no installation,
 * no owner and no `reposError` (whatever its `queueError` and `statusError` say). Only then the guard
 * confirms the installation itself: `GET /user/installations` with E2E_APP_USER_TOKEN must list an
 * installation of the staging App whose account is the owner. When it does, the reset goes on with
 * no hosts counted and the result carries `emptyInstallation` (the installation id). When it lists
 * none or cannot be read, the guard refuses. Nothing is written in any case.
 */
async function guardProblem(
  host: HostServices,
  wait: Pick<Kit, 'now' | 'sleep' | 'signal'>,
): Promise<{ problem?: string; hostsCounted?: boolean; emptyInstallation?: number }> {
  const status = async () => {
    await waitForCoreLimit(host.github, { log: host.log, what: 'gh nibfin status' });
    return readHostStatus((args) => host.exec(['gh', 'nibfin', ...args], { ghToken: host.ownerToken() }));
  };
  const check =
    `Check that the staging Nibfin App (profile ${OWNER_PROFILE}) is installed on ${OWNER}, and that E2E_APP_USER_TOKEN holds ` +
    `${OWNER}'s user token that does not expire, of the App with the client id ${STAGING_APP_CLIENT_ID}`;
  let first: HostStatus;
  try {
    first = await status();
  } catch (error) {
    throw new Error(`${message(error)}; nothing was reset. ${check}`, { cause: error });
  }
  const worker = workerOfOwner(first, OWNER);
  const entry = first.workers[0];
  const holdsNothing =
    first.path === 'worker' &&
    first.source === 'gist' &&
    first.error === undefined &&
    first.workers.length === 1 &&
    entry !== undefined &&
    entry.installation === undefined &&
    entry.owner === undefined &&
    entry.reposError === undefined &&
    sameUrl(entry.url, STAGING_WORKER_URL);
  if (holdsNothing) {
    const refuse = (what: string) => ({
      problem:
        `gh nibfin status --json lists the staging Worker ${STAGING_WORKER_URL} with no installation, and ${what}; ` +
        `nothing was reset. ${check}`,
    });
    let listed: { id: number; app_slug?: string; account?: { login?: string } | null }[];
    try {
      listed = await createGitHub(() => requireEnv(host.env, 'E2E_APP_USER_TOKEN'), host.fetch).list(
        '/user/installations',
        'installations',
      );
    } catch (error) {
      return refuse(`GET /user/installations with E2E_APP_USER_TOKEN failed: ${message(error)}`);
    }
    const found = listed.find(
      (i) => i.app_slug === STAGING_APP_SLUG && i.account?.login?.toLowerCase() === OWNER.toLowerCase(),
    );
    if (!found) {
      const seen =
        listed.map((i) => `${i.account?.login ?? 'unknown account'} of ${i.app_slug ?? 'unknown app'}`).join(', ') || 'none';
      return refuse(
        `GET /user/installations with E2E_APP_USER_TOKEN lists no installation of the ${STAGING_APP_SLUG} App on ${OWNER} (listed: ${seen})`,
      );
    }
    host.log(
      `the installation ${found.id} of the staging App on ${OWNER} holds no registration and no host on the staging Worker yet, so no hosts are counted; the reset goes on`,
    );
    return { hostsCounted: false, emptyInstallation: found.id };
  }
  if (first.path !== 'worker' || !worker) {
    const seen = first.workers.map((w) => `${w.url} of ${w.owner ?? 'an unknown owner'}`).join(', ') || 'none';
    const errors = [first.error, ...first.workers.map((w) => w.reposError)].filter((e) => e !== undefined).map(errorLine);
    const url = first.workers[0]?.url ?? first.nibfinHost?.worker ?? 'not named';
    return {
      problem:
        `gh nibfin status --json lists no installation of ${OWNER}: ${errors.join(', ') || 'it reports no error'} ` +
        `(path ${first.path}, Worker URL ${url}, installations listed: ${seen}); nothing was reset. ${check}`,
    };
  }
  if (first.source === 'gist') {
    host.log(
      'the Worker lists no hosts without this machine\'s station, so other hosts cannot be counted before station add; the reset goes on',
    );
    return { hostsCounted: false };
  }
  const start = wait.now();
  let others = otherHostsOnline(first, OWNER);
  while (others !== undefined && wait.now() - start < GUARD_WAIT_MS) {
    host.log(`the sandboxes are not reset yet: ${others}`);
    await wait.sleep(STATUS_POLL_MS);
    others = otherHostsOnline(await status(), OWNER);
  }
  if (others === undefined) return { hostsCounted: true };
  return {
    problem:
      `another host stayed online: ${others}, after waiting ${Math.round((wait.now() - start) / 1000)} s; nothing was reset. ` +
      'gh nibfin status cannot tell which of two causes applies. ' +
      '(1) Another run or machine is using the sandboxes: wait for it to end, then run again. ' +
      '(2) A host left by an interrupted leg is still counted as online: check that the deployed Worker has nibfin-core#882, which stops counting silent hosts. ' +
      `The staging Worker's \`build\` at ${worker.url.replace(/\/$/, '')}/live is the nibfin-core commit it was built from`,
  };
}

/**
 * Waits until this host can run no more Nibfin work on the sandboxes (`restProblem`); a timeout
 * names the last state read. A held job whose sandbox Issue GitHub confirms as deleted does not
 * count and is logged.
 */
async function waitForRest(kit: Kit): Promise<void> {
  let last: HostStatus | undefined;
  let problem: string | undefined;
  let deleted: HostJob[] = [];
  let fatal: unknown;
  try {
    await remoteWait(kit, "this host's station to be idle", REST_WAIT_MS, STATUS_POLL_MS, async () => {
      try {
        last = await readHostStatus(kit.ghNibfin);
      } catch (error) {
        fatal = error;
        throw error;
      }
      const counted = await withoutDeletedIssueJobs(kit.github, kit.sandbox, last, kit.signal);
      deleted = counted.deleted;
      problem = restProblem(counted.status);
      if (problem === undefined) return true;
      problem = [problem, ...counted.unconfirmed.values()].join('; ');
      return undefined;
    });
    logDeletedIssueJobs(kit.log, deleted);
  } catch (error) {
    if (error === fatal || last === undefined) throw error;
    logDeletedIssueJobs(kit.log, deleted);
    throw new Error(`${message(error)}; the sandboxes were not reset: ${problem ?? 'idle'}; last read: ${hostText(last)}`, {
      cause: error,
    });
  }
}

/**
 * Reads back what `init` left on both sandboxes (Proposal R5.35): the Worker this host's nibfin-host
 * names lists them, neither has an open pull request, and main is still at the head read before
 * `init`. Returns the sandboxes listed; a difference throws naming the Repository and what was found.
 */
async function readInit(kit: Kit, status: HostStatus, heads: Map<string, string>): Promise<string[]> {
  const url = status.nibfinHost?.worker;
  // Every installation is on the one Worker URL, so the owner picks the installation.
  const worker = workerOfOwner(status, OWNER);
  if (!worker || !sameUrl(worker.url, url))
    throw new Error(
      `after init, gh nibfin status --json does not list ${OWNER}'s installation on the Worker of nibfin-host (${url ?? 'none named'}); it lists ${status.workers.map((w) => `${w.url} of ${w.owner ?? 'an unknown owner'}`).join(', ') || 'none'}`,
    );
  if (worker.reposError) throw new Error(`after init, the repositories registered with ${worker.url} could not be read: ${errorLine(worker.reposError)}`);
  for (const [repo, head] of heads) {
    if (!listsRepo(worker, repo))
      throw new Error(`${repo}: not registered with ${worker.url} after init; it lists ${worker.repos.join(', ') || 'no repository'}`);
    const pulls = await openPulls(kit.github, repo);
    if (pulls.length)
      throw new Error(`${repo}: init must write no file, but pull request(s) ${pulls.map((p) => `#${p.number} (${p.head.ref})`).join(', ')} are open after it`);
    const now = (await mainHead(kit.github, repo))?.commit;
    if (now !== head) throw new Error(`${repo}: init must write no file, but main moved from ${head} to ${String(now)}`);
  }
  return [...heads.keys()];
}

/**
 * Adds the periodic baseline (Proposal R5.17) to the host state before station add. A failed
 * read is kept as `{ error }`, so only the scenario that needs it fails. On Windows the
 * podman machine is started to read inside the VM and stopped again, so that station add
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

/**
 * The host user's home directory, where `station add` runs so that it has no Repository to read
 * (Proposal R5.29: registering the host does not depend on the current directory's Repository).
 * Throws naming the directory when it is in a Repository or when git cannot tell. Writes nothing.
 */
export async function outsideRepository(exec: HostServices['exec'], dir = homedir()): Promise<string> {
  const argv = ['git', 'rev-parse', '--git-dir'];
  const r = await exec(argv, { cwd: dir, env: { LC_ALL: 'C' } });
  if (r.code === 0)
    throw new Error(
      `station add must run outside any Repository, but the home directory ${dir} is in one (${argv.join(' ')} printed ${r.stdout.trim() || 'nothing'})`,
    );
  // Git also exits 128 for a Repository it refuses to read, so only this answer means there is none.
  if (!/not a git repository/i.test(r.stderr))
    throw new Error(
      `whether the home directory ${dir} is in a Repository could not be read: ${argv.join(' ')} exited ${r.code}: ${outputOf(r) || 'no output'}`,
    );
  return dir;
}

/** Host provisioning, in the order the steps run (Issue #283). */
export function createProvisioning(host: HostServices): ProvisioningStep[] {
  return [
    {
      id: 'gh-nibfin',
      async run(ctx): Promise<StepOutcome> {
        // Read before the build, so a missing secret fails at once.
        requireEnv(host.env, 'E2E_APP_USER_TOKEN');
        const built = await installGhNibfin(host, ctx.target.ghNibfinCommit, ctx.target.platform);
        const { file, login } = await writeAppToken(host, ctx.target.platform);
        return {
          status: 'passed',
          reason: `${built}; App user token file written for ${login} (profile ${OWNER_PROFILE})`,
          facts: { tokenFile: file },
        };
      },
      async teardown(ctx) {
        const file = ctx.facts('gh-nibfin')?.tokenFile;
        if (typeof file !== 'string') return { status: 'passed', reason: 'no App user token file was written' };
        await removeAppToken(file);
        return { status: 'passed', reason: 'the App user token file is removed' };
      },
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
      requires: ['gh-nibfin'],
      async run(ctx): Promise<StepOutcome> {
        const { problem, ...guarded } = await guardProblem(host, createKit(host, ctx));
        if (problem !== undefined) return { status: 'failed', reason: problem, facts: { guard: 'refused' } };
        const facts = { guard: 'passed', ...guarded };
        try {
          return { status: 'passed', reason: await resetBoth(host, ctx), facts };
        } catch (error) {
          return { status: 'failed', reason: message(error), facts };
        }
      },
      async teardown(ctx) {
        if (ctx.facts('sandboxes')?.guard !== 'passed')
          return { status: 'passed', reason: 'this host did not reset the sandboxes; nothing to clean' };
        // At the start of a run the guard showed that no host is connected, so only this run's own host can be at work.
        if (ctx.facts('nibfin')?.runnerAdd === true) await waitForRest(createKit(host, ctx));
        return { status: 'passed', reason: await resetBoth(host, ctx) };
      },
    },
    {
      id: 'nibfin',
      requires: ['gh-nibfin', 'podman', 'claude-login', 'sandboxes'],
      async run(ctx): Promise<StepOutcome> {
        const commands: { args: string[]; code: number; stdout: string; stderr: string }[] = [];
        const facts: Record<string, unknown> = { commands };
        const record = (args: string[], r: ExecResult) => {
          commands.push({ args, ...r });
          if (r.code !== 0) throw new Error(`gh nibfin ${args.join(' ')} exited ${r.code}: ${outputOf(r)}`);
        };
        const nibfin = async (args: string[]) => record(args, await ctx.ghNibfin(args));
        try {
          await mustRun(host.exec, [
            'git',
            'clone',
            '--quiet',
            `https://github.com/${SANDBOX.execution}.git`,
            ctx.executionDir,
          ]);
          // The host state before station add, so scenarios can see what the always-on setup changed.
          if (ctx.target.platform === 'windows') seedWslconfig();
          const run: HostRun = (argv, env) => host.exec(argv, { env });
          const before = await readHostState(run, ctx.target.platform, { env: host.env });
          await readPeriodicBaseline(run, host, before);
          facts.hostBefore = before;
          const count = RUNNER_COUNT[ctx.target.platform];
          facts.runnerCount = count;
          const addDir = await outsideRepository(host.exec);
          facts.runnerAddDir = addDir;
          facts.runnerAdd = true;
          // GHCR :main right before and right after station add, which chooses the image nibfin-host
          // runs, so image-digest judges the newest main image as of then (Proposal R8.7) even when
          // :main moves later in the run (R8.1). A failed read is recorded as its error and never
          // fails this step.
          const mainAtInit: { before: MainReading; after?: MainReading } = { before: await readMain(host.fetch) };
          facts.mainAtInit = mainAtInit;
          const add = ['station', 'add', 'claude', '--jobs', String(count), '--yes'];
          record(add, await ctx.ghNibfin(add, { cwd: addDir }));
          mainAtInit.after = await readMain(host.fetch);
          // What station add left on Windows, so runner-remove can tell which start task it must see removed.
          if (before.platform === 'windows')
            facts.startTask = await recordStartTask(
              async () => {
                const s = await readHostState(run, 'windows');
                return s.platform === 'windows' ? s.tasks : [];
              },
              (t) => readTask(run, t),
              before.tasks,
            );
          const kit = createKit(host, ctx);
          const readHost = async () => {
            const status = await readHostStatus(kit.ghNibfin);
            const h = status.nibfinHost;
            facts.nibfinHost = {
              name: h?.name,
              worker: h?.worker,
              image: h?.image,
              service: h?.service,
              shared: h?.shared,
              jobsAuto: h?.jobsAuto,
              slots: h?.slots ?? [],
            };
            return status;
          };
          const added = await readHost();
          const digest = IMAGE_DIGEST.exec(added.nibfinHost?.image ?? '')?.[1];
          if (digest === undefined)
            throw new Error(
              `after station add, nibfin-host runs the image ${added.nibfinHost?.image ?? 'none'}, expected ghcr.io/taco3064/nibfin@sha256:<digest>; ${hostText(added)}`,
            );
          facts.imageDigest = digest;
          // Every sandbox station runs the test-only scripted provider (Proposal R8.26, R8.27):
          // station add gave it claude, and only nibfin-host's settings select a provider (R4.17).
          // The switch comes before any sandbox job can start. With no Repository registered yet,
          // station add installs nibfin-host without starting it, and init starts it.
          const started = added.nibfinHost?.service === 'active';
          if (started) {
            // When the switch was issued and settled is kept, so later checks can name the restart.
            facts.providerRestart = await setRunnerProvider(kit, 'scripted', count);
            await requireProvider(kit, 'scripted', count);
            facts.provider = 'scripted';
          } else await writeStationProvider(kit, 'scripted', count);
          const baselines = new Map<string, { commit: string; tree: string }>();
          for (const repo of [SANDBOX.execution, SANDBOX.peer]) {
            const head = await mainHead(host.github, repo);
            if (!head) throw new Error(`${repo}: branch main does not exist before init`);
            baselines.set(repo, head);
          }
          await nibfin(['init', '--yes']);
          await nibfin(['init', '-R', SANDBOX.peer, '--yes']);
          if (!started) {
            await waitForIdleRunners(kit, count);
            await requireProvider(kit, 'scripted', count);
            facts.provider = 'scripted';
          }
          const status = await readHost();
          facts.registered = await readInit(kit, status, new Map([...baselines].map(([repo, b]) => [repo, b.commit])));
          // main is as init found it. Fixtures start from these trees (scenarios/lib/fixture.ts).
          facts.executionBaseline = baselines.get(SANDBOX.execution);
          facts.peerBaseline = baselines.get(SANDBOX.peer);
          return {
            status: 'passed',
            reason: `station ${status.nibfinHost?.name ?? ''}: ${slotTotal(status)} concurrent jobs on scripted; ${SANDBOX.execution} and ${SANDBOX.peer} registered with ${status.nibfinHost?.worker ?? ''} (installation of ${OWNER}); image ${digest}`,
            facts,
          };
        } catch (error) {
          return { status: 'failed', reason: message(error), facts };
        }
      },
      async teardown(ctx) {
        if (ctx.facts('nibfin')?.runnerAdd !== true)
          return { status: 'passed', reason: 'station add did not run; nothing to remove' };
        const kit = createKit(host, ctx);
        const problems: string[] = [];
        const step = async (what: string, fn: () => Promise<void>) => {
          try {
            await fn();
          } catch (error) {
            problems.push(`${what}: ${message(error)}`);
          }
        };
        await step("putting the station back on claude in nibfin-host's settings", () => slotsToClaude(kit));
        for (const repo of [SANDBOX.execution, SANDBOX.peer])
          await step(`ending the work left on ${repo}`, () => quiesceSandbox(kit, repo, TEARDOWN_QUIESCE_MS));
        // Whatever failed before it, the removal still runs: it is what ends nibfin-host and its key.
        await step('removing the station', () => removeClaudeSlots(kit));
        if (problems.length) return { status: 'failed', reason: problems.join('; ') };
        return { status: 'passed', reason: 'the local station is removed' };
      },
    },
    {
      // One agent fixture through Shape → Deliver → Review, observed once per run for
      // several scenarios (Issue #299). The sandbox reset removes what it leaves.
      id: 'observed-job',
      requires: ['nibfin'],
      run: (ctx) => runObservedJob(createKit(host, ctx), { realAi: ctx.target.realAi }),
    },
  ];
}

/**
 * The collaborator's own login, nibfin-host and Worker registration beside the Owner's (Proposal
 * R5.57, R5.75), with the account the starter gave the host (`HostServices.collaborator`). The
 * collaborator scenarios are run by hand (R8.32), so `createProvisioning` does not list this step;
 * only the manual run adds it.
 * Its teardown must run before nibfin's and the sandbox reset.
 */
export function collaboratorStep(host: HostServices): ProvisioningStep {
  return {
    id: 'collaborator',
    requires: ['gh-nibfin', 'podman', 'nibfin'],
    async run(ctx): Promise<StepOutcome> {
      const facts: PeerFacts = {};
      const kit = createKit(host, ctx);
      const done = (status: 'passed' | 'failed', reason: string): StepOutcome => ({
        status,
        reason: redact(reason, kit.secrets()),
        facts: redactDeep({ ...facts }, kit.secrets()),
      });
      try {
        return done('passed', await preparePeer(host, kit, facts));
      } catch (error) {
        return done('failed', message(error));
      }
    },
    async teardown(ctx) {
      const facts = ctx.facts('collaborator') as PeerFacts | undefined;
      if (facts?.stationAdd !== true)
        return { status: 'passed', reason: 'station add did not run as the collaborator; nothing to remove' };
      const kit = createKit(host, ctx);
      const problems = await teardownPeer(host, kit, facts);
      if (problems.length) return { status: 'failed', reason: redact(problems.join('; '), kit.secrets()) };
      return { status: 'passed', reason: "the collaborator's Runners are removed and the Owner's nibfin-host is unchanged" };
    },
  };
}
