import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import { waitForCoreLimit } from '../../src/host/ratelimit.ts';
import type { RunContext, ScenarioOutcome } from '../../src/types.ts';
import { message, precondition, tail } from './check.ts';
import type { Check } from './check.ts';
import { inspect, runningJobContainers } from './containers.ts';
import { whoami } from './github.ts';
import { describeHold, earlyEnd, finishHold, readHoldJob, removeHold, secondsBetween, startHold } from './hold.ts';
import type { Hold, HoldJob } from './hold.ts';
import { jobText, readHostStatus } from './host-status.ts';
import { oldCandidates, tagDigest } from './image.ts';
import type { CommitImage } from './image.ts';
import type { Kit } from './kit.ts';
import { IMAGE } from './observed-facts.ts';
import { changeHostSettings, readSettings, withImage, writeSettings } from './runner-env.ts';
import type { HostSettings } from './runner-env.ts';
import { hostContainer, restartHost } from './runners.ts';
import { DEADLINE, remoteWait } from './waits.ts';
import { ghNibfinWithoutCloudflare } from './worker-gist.ts';

/*
 * The state before an upgrade (Proposal R5.38, R5.40, R5.55). Every product command installs only the
 * latest image, so the harness itself puts the test owner's nibfin-host on an earlier signed one, by
 * editing the two files gh-nibfin documents: `settings.json` and the Podman quadlet. Linux only.
 */

const CORE = 'taco3064/nibfin-core';
/** How long the hold's job runs while `upgrade` plans, writes the settings and then waits for it. */
const HOLD_SECONDS = 300;
const MIN = 60_000;

/** The image reference of a digest, as nibfin-host's files and its containers name it. */
export const imageRef = (digest: string) => `${IMAGE}@${digest}`;

/** The scenario's starting state was not reached, so nothing is said about the product. */
export class NotReached extends Error {}

export interface EarlierImage {
  old: { sha: string; digest: string };
  /** The nibfin-core commit the latest image is tagged with. */
  newSha: string;
  /** The nibfin-core main commits that were read to find them, newest first. */
  commits: string[];
}

/** The nearest earlier nibfin-core main image whose attestation verifies (Proposal R8.1), and the commit of the latest one. */
export async function earlierImage(ctx: Pick<RunContext, 'gh'>, kit: Kit, dNew: string): Promise<EarlierImage> {
  const { data: commits } = await kit.github.rest<{ sha: string }[]>('GET', `/repos/${CORE}/commits?sha=main&per_page=100`);
  const chain: CommitImage[] = [];
  let picked = oldCandidates(chain, dNew);
  for (const { sha } of commits) {
    chain.push({ sha, digest: await tagDigest(sha, kit.fetch) });
    picked = oldCandidates(chain, dNew);
    if ('older' in picked && picked.older.length >= 3) break;
  }
  if (!('older' in picked)) throw new NotReached(`no earlier signed image of ${IMAGE}: ${picked.reason}`);
  const tried: string[] = [];
  for (const c of picked.older) {
    const v = await ctx.gh(['attestation', 'verify', `oci://${imageRef(c.digest)}`, '--repo', CORE]);
    if (v.code === 0) return { old: c, newSha: picked.current.sha, commits: commits.map((x) => x.sha) };
    tried.push(`${c.sha} → ${c.digest}: gh attestation verify exited ${v.code} (${tail(v, 300)})`);
  }
  throw new NotReached(`no earlier image of ${IMAGE} verifies against ${CORE}: ${tried.join('; ')}`);
}

/** The quadlet unit file of a user's nibfin-host (gh-nibfin docs, "nibfin-host"). */
export const unitFile = (env: Env, userId: number) =>
  join(
    env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.config'),
    'containers',
    'systemd',
    `${hostContainer(userId)}.container`,
  );

/** The test owner's nibfin-host at one moment: its two files and the container that runs. */
export interface HostInstall {
  userId: number;
  settings: HostSettings;
  unit: string;
  /** Absent when the container could not be inspected. The settings can already name another image than it runs. */
  container?: { image: string; startedAt?: string };
}

/** Reads the files and the running container of nibfin-host; never the `host-key` beside the settings. */
export async function readHostInstall(kit: Kit, userId?: number): Promise<HostInstall> {
  const id = userId ?? (await whoami(kit.github)).id;
  const settings = await readSettings(kit, id);
  if (!settings) throw new Error(`${hostContainer(id)} has no settings.json`);
  const unit = readFileSync(unitFile(kit.env, id), 'utf8');
  const p = await inspect(kit.exec, hostContainer(id));
  return { userId: id, settings, unit, ...(p ? { container: { image: p.imageName, startedAt: p.startedAt } } : {}) };
}

export const runningImage = (h: HostInstall) => h.container?.image ?? 'no container that could be inspected';

/**
 * The unit on another image, with a comment line added, so that `upgrade` has to align the whole file
 * and not only its image. Exactly one `Image=` line must be there to replace.
 */
export function withUnitImage(unit: string, ref: string): string {
  const lines = unit.split('\n');
  const at = lines.flatMap((l, i) => (/^\s*Image\s*=/.test(l) ? [i] : []));
  if (at.length !== 1) throw new Error(`the quadlet unit has ${at.length} Image= lines, expected one`);
  lines[at[0] as number] = `Image=${ref}`;
  return `${lines.join('\n').replace(/\n*$/, '')}\n# nibfin-e2e: a line upgrade has to remove\n`;
}

/** Replaces the unit file whole, with the mode it had, and reads it back. Quadlet ignores the temporary file's name. */
function writeUnit(kit: Kit, userId: number, text: string): void {
  const file = unitFile(kit.env, userId);
  const temporary = `${file}.e2e`;
  try {
    rmSync(temporary, { force: true });
    writeFileSync(temporary, text);
    chmodSync(temporary, statSync(file).mode & 0o777);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new Error(`${file} cannot be written: ${message(error)}`, { cause: error });
  }
  if (readFileSync(file, 'utf8') !== text) throw new Error(`${file} reads back different from what was written`);
}

/** Podman turns a changed quadlet into a service only when systemd reloads, so this comes before the restart. */
async function reloadUnits(kit: Kit): Promise<void> {
  const runtime = userRuntimeDir(kit.env);
  const argv = ['systemctl', '--user', 'daemon-reload'];
  const r = await kit.exec(argv, runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } });
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r)}`);
}

/**
 * Puts nibfin-host, once it is idle, on `ref` and returns it as it then runs. A failure is the harness's own,
 * not the product's, and can leave the files half changed: `withRestoredHost` puts them back.
 */
async function putHostOnImage(kit: Kit, original: HostInstall, ref: string): Promise<HostInstall> {
  // Pulled first, so the service's start does not have to.
  const pull = await kit.exec(['podman', 'pull', ref]);
  if (pull.code !== 0) throw new Error(`podman pull ${ref} exited ${pull.code}: ${tail(pull)}`);
  const unit = withUnitImage(original.unit, ref);
  writeUnit(kit, original.userId, unit);
  await reloadUnits(kit);
  // Waits for idle slots before it writes the settings and issues the one restart that loads both files.
  await changeHostSettings(kit, (s) => withImage(s, ref));
  const now = await readHostInstall(kit, original.userId);
  if (now.container?.image !== ref) throw new Error(`after the restart it runs ${runningImage(now)}`);
  return now;
}

/** Whether both files and the running container are as in `original`. */
const isRestored = (now: HostInstall, original: HostInstall) =>
  isDeepStrictEqual(now.settings, original.settings) &&
  now.unit === original.unit &&
  now.container?.image === original.container?.image;

/**
 * Waits until nibfin-host runs no job. Its service, its link to the Worker and its slot count are not
 * looked at, because the restore that follows is what repairs them, and a held job is not waited for,
 * because it can need that link. Podman is asked too: a job's container outlives a stopped nibfin-host,
 * whose status then lists no job.
 */
async function waitForNoRunningJob(kit: Kit): Promise<void> {
  let last = '';
  try {
    await remoteWait(kit, 'nibfin-host to run no job', DEADLINE.quiesce, 10_000, async () => {
      const jobs = ((await readHostStatus(kit.ghNibfin)).nibfinHost?.jobs ?? []).filter((j) => j.state === 'running').map(jobText);
      const containers: string[] = [];
      for (const repo of [kit.sandbox.execution, kit.sandbox.peer]) containers.push(...(await runningJobContainers(kit.exec, repo)));
      last = [...jobs, ...containers.map((id) => `container ${id}`)].join(', ');
      return last === '' ? true : undefined;
    });
  } catch (error) {
    throw new Error(`${message(error)}${last && `; last read: ${last}`}`, { cause: error });
  }
}

/** Writes both files back and restarts nibfin-host. The restart is issued before anything is waited for, so an aborted scenario gets it too. */
async function restoreHostImage(kit: Kit, original: HostInstall): Promise<void> {
  await writeSettings(kit, original.userId, original.settings);
  writeUnit(kit, original.userId, original.unit);
  await reloadUnits(kit);
  await restartHost(kit);
  const now = await readHostInstall(kit, original.userId);
  if (!isRestored(now, original))
    throw new Error(`after the restore ${hostContainer(original.userId)} runs ${runningImage(now)}, expected ${runningImage(original)} and both files as before`);
}

/** Runs `gh nibfin upgrade --yes` and hides its output as a whole, before any part is searched or cut. */
async function hiddenUpgrade(
  ctx: Pick<RunContext, 'ghNibfin'>,
  hide: (text: string) => string,
  options: { limitWaited?: boolean; cloudflareToken?: string },
): Promise<ExecResult> {
  // The runner's own login match is not used: it was cut before anything was hidden.
  const { result: r } = await ghNibfinWithoutCloudflare(ctx, ['upgrade', '--yes'], options);
  return { code: r.code, stdout: hide(r.stdout), stderr: hide(r.stderr) };
}

/**
 * `gh nibfin upgrade --yes` with the Cloudflare API token as its only Cloudflare variable, so a
 * redeploy needs no device login (Proposal R5.92).
 */
export function upgradeWithToken(
  ctx: Pick<RunContext, 'ghNibfin'>,
  token: string,
  hide: (text: string) => string,
  options: { limitWaited?: boolean } = {},
): Promise<ExecResult> {
  return hiddenUpgrade(ctx, hide, { ...options, cloudflareToken: token });
}

/**
 * `gh nibfin upgrade --yes` with every Cloudflare variable empty, for a run that has nothing to
 * redeploy and so must not sign in (Proposal R5.92). The call does its own wait for GitHub's rate limit.
 */
export function upgradeWithoutCloudflare(ctx: Pick<RunContext, 'ghNibfin'>, hide: (text: string) => string): Promise<ExecResult> {
  return hiddenUpgrade(ctx, hide, {});
}

/** An `upgrade` that runs beside the scenario. */
export interface UpgradeRun {
  /** When the scenario started it (ISO time of the harness clock). */
  startedAt?: string;
  /** When it ended, set together with `ended`. */
  endedAt?: string;
  /** Set once it ended: `exited <code>`, or why it could not run. */
  ended?: string;
  result?: ExecResult;
}

/** What the scenario started and the teardown has to end. */
export interface Started {
  holds: Hold[];
  upgrade?: UpgradeRun;
}

/** Waits for the started `upgrade` to end and returns its result; one that could not run throws. */
export async function finishUpgrade(kit: Kit, run: UpgradeRun): Promise<ExecResult> {
  await remoteWait(kit, 'gh nibfin upgrade --yes to end', DEADLINE.quiesce, 5000, async () => run.ended);
  if (!run.result) throw new Error(`gh nibfin upgrade --yes ${run.ended}`);
  return run.result;
}

/** An upgrade that began with nibfin-host on an earlier image and one of its jobs running. */
export interface UpgradeDuringJob {
  /** nibfin-host on the earlier image, before the upgrade. */
  before: HostInstall;
  hold: Hold;
  run: UpgradeRun;
}

/**
 * Puts nibfin-host on the earlier image, starts a hold there and then `upgrade` beside it. The wait
 * for GitHub's rate limit comes first, so that it does not use up the hold.
 */
export async function upgradeDuringJob(
  kit: Kit,
  started: Started,
  original: HostInstall,
  oldRef: string,
  upgrade: (options: { limitWaited: boolean }) => Promise<ExecResult>,
  holdSeconds = HOLD_SECONDS,
): Promise<UpgradeDuringJob> {
  let before: HostInstall;
  let hold: Hold;
  try {
    before = await putHostOnImage(kit, original, oldRef);
    await waitForCoreLimit(kit.github, { log: kit.log, what: 'a hold and gh nibfin upgrade', sleep: kit.sleep });
    hold = await startHold(kit, kit.sandbox.execution, holdSeconds);
  } catch (error) {
    if (kit.signal.aborted) throw error;
    throw new NotReached(`${hostContainer(original.userId)} with a job on the earlier image ${oldRef}: ${message(error)}`, { cause: error });
  }
  started.holds.push(hold);
  const run: UpgradeRun = { startedAt: new Date(kit.now()).toISOString() };
  started.upgrade = run;
  upgrade({ limitWaited: true }).then(
    (r) => {
      run.result = r;
      run.endedAt = new Date(kit.now()).toISOString();
      run.ended = `exited ${r.code}`;
    },
    (error: unknown) => {
      run.endedAt = new Date(kit.now()).toISOString();
      run.ended = `could not run: ${message(error)}`;
    },
  );
  return { before, hold, run };
}

/** What `upgrade` had visibly reached at `at`: how long it ran, whether and how it ended, and its hidden output tail. */
export function describeUpgradeRun(run: UpgradeRun, at: string | null | undefined): string {
  // Measured to `at` (the hold's end) unless upgrade ended before it, so a later end is not counted as running time then.
  const endedFirst = run.ended !== undefined && run.endedAt && (!at || Date.parse(run.endedAt) < Date.parse(at));
  const elapsed = secondsBetween(run.startedAt, endedFirst ? run.endedAt : at);
  const ran = `gh nibfin upgrade --yes, started by the scenario at ${run.startedAt ?? 'an unknown time'}, had been running ${elapsed === undefined ? 'an unknown time' : `${elapsed} s`}`;
  if (run.ended === undefined) return `${ran} and was still running (its output is read only when it ends)`;
  const out = run.result ? `; its output ended with: ${tail(run.result, 400)}` : '';
  return `${ran}; it ended (${run.ended}) at ${run.endedAt ?? 'an unknown time'}${out}`;
}

/** What `install` shows of nibfin-host, or that it could not be read. */
function describeInstall(install: HostInstall | undefined, why?: string): string {
  if (!install) return `nibfin-host could not be read (${why ?? 'no reason'})`;
  const unitImage = install.unit.split('\n').find((l) => l.startsWith('Image='))?.trim() ?? 'no Image= line';
  return `settings.json names ${String(install.settings.image ?? 'no image')}, the unit has ${unitImage}, the running container uses ${runningImage(install)}`;
}

/** The reason when the hold ended before settings.json was seen to name `ref`, with what was observed (Proposal R1.14). */
export function missedSwitchReason(
  hold: Hold,
  job: HoldJob,
  run: UpgradeRun,
  install: HostInstall | undefined,
  ref: string,
  readFailure?: string,
  readAt?: string,
): string {
  return [
    `${describeHold(hold)} (started ${hold.startedAt}) ended (${job.conclusion}) at ${job.completedAt} before settings.json was seen to name ${ref}`,
    describeUpgradeRun(run, job.completedAt ?? readAt),
    `when read after the hold's end, ${describeInstall(install, readFailure)}`,
  ].join('; ');
}

/**
 * The reason when the hold's own job ended before its scripted delay, so the fixture did not keep
 * its slot busy. This is run state and no verdict on the rule under test; it keeps the hold's early
 * end, how far upgrade got and what was read after the hold's end (Proposal R1.14).
 */
export function earlyHoldReason(
  hold: Hold,
  job: HoldJob,
  early: string,
  run: UpgradeRun,
  install: HostInstall | undefined,
  readFailure?: string,
  readAt?: string,
): string {
  return [
    `the hold fixture did not keep its slot busy: ${describeHold(hold)} ended before its scripted delay of ${hold.seconds} s, so no running job was left to judge (this is no verdict on the rule under test)`,
    early,
    describeUpgradeRun(run, job.completedAt ?? readAt),
    `when read after the hold's end, ${describeInstall(install, readFailure)}`,
  ].join('; ');
}

/** What `settingsDuringJob` found when the hold's job did not run while settings named the image. */
export interface MissedSwitch {
  /** True when the hold fixture itself ended early: run state, no verdict. */
  runState: boolean;
  why: string;
}

/**
 * Waits until nibfin-host's settings name `ref` while the hold's job still runs: from then on
 * `upgrade` has written its files and has to wait for the job. Returns undefined once seen, or why
 * that situation did not happen.
 */
export async function settingsDuringJob(kit: Kit, { before, hold, run }: UpgradeDuringJob, ref: string): Promise<MissedSwitch | undefined> {
  const what = `settings.json of ${hostContainer(before.userId)} to name ${ref} while ${describeHold(hold)} runs`;
  const seen = await remoteWait(kit, what, hold.seconds * 1000 + 10 * MIN, 5000, async () => {
    const { ended } = run;
    // Read after the command's end and before the job, so the job was still running once the settings named the image.
    const named = (await readSettings(kit, before.userId))?.image === ref;
    // Podman stops listing a container moments before it logs the end; the next read has it.
    const job = await readHoldJob(kit, hold).catch((): HoldJob | undefined => undefined);
    if (job?.status === 'completed') {
      let failure: string | undefined;
      const install = await readHostInstall(kit, before.userId).catch((error: unknown) => {
        failure = message(error);
        return undefined;
      });
      const readAt = new Date(kit.now()).toISOString();
      const early = earlyEnd(hold, job);
      if (early !== undefined) return { missed: { runState: true, why: earlyHoldReason(hold, job, early, run, install, failure, readAt) } };
      return { missed: { runState: false, why: missedSwitchReason(hold, job, run, install, ref, failure, readAt) } };
    }
    if (job && named) return {};
    if (!named && ended !== undefined)
      return { missed: { runState: false, why: `${describeUpgradeRun(run, undefined)} and settings.json does not name ${ref}` } };
    return undefined;
  });
  return 'missed' in seen ? seen.missed : undefined;
}

/**
 * Runs the checks of a scenario that puts nibfin-host on an earlier image, then ends what they
 * started and puts nibfin-host back as `original`, whatever their outcome. The teardown steps are
 * independent: a failed one is reported as run state, together with the checks' own failure, and
 * the next still runs. The wait for running jobs before the restore is no such step: when it fails,
 * the restore is done all the same and only its own result counts. Once the scenario is cut off every
 * wait throws at once, so the files and the restart come first then.
 */
export async function withRestoredHost(
  kit: Kit,
  c: Check,
  rule: string,
  original: HostInstall,
  checks: (started: Started) => Promise<ScenarioOutcome>,
): Promise<ScenarioOutcome> {
  const started: Started = { holds: [] };
  let outcome: ScenarioOutcome;
  try {
    outcome = await checks(started);
  } catch (error) {
    const own = error instanceof NotReached ? precondition(`${rule}: ${error.message}`).reason : `${rule}: ${message(error)}`;
    outcome = { status: 'failed', reason: [own, ...c.problems].join('; ') };
  }
  const problems: string[] = [];
  const step = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      problems.push(`${what}: ${message(error).replace(/^run state: /, '')}`);
    }
  };
  const restore = (wait: boolean) =>
    step(`putting ${hostContainer(original.userId)} back on ${runningImage(original)}`, async () => {
      // A state that cannot be read is restored like a different one.
      const now = await readHostInstall(kit, original.userId).catch(() => undefined);
      if (now && isRestored(now, original)) return;
      let unfinished = '';
      if (wait)
        await waitForNoRunningJob(kit).catch((error: unknown) => {
          unfinished = `the wait for running jobs before it failed: ${message(error)}`;
          kit.log(`putting ${hostContainer(original.userId)} back: ${unfinished}`);
        });
      try {
        await restoreHostImage(kit, original);
      } catch (error) {
        throw new Error([message(error), unfinished].filter(Boolean).join('; '), { cause: error });
      }
    });
  const cutOff = kit.signal.aborted;
  if (cutOff) await restore(false);
  for (const hold of started.holds) await step(`closing the Issue of ${describeHold(hold)}`, () => removeHold(kit, hold));
  if (!cutOff) {
    for (const hold of started.holds) await step(`waiting for ${describeHold(hold)}`, () => finishHold(kit, hold));
    const run = started.upgrade;
    if (run) await step('waiting for gh nibfin upgrade --yes', () => finishUpgrade(kit, run));
    await restore(true);
  }
  if (!problems.length) return outcome;
  const state = `run state: ${problems.join('; ')}`;
  return { status: 'failed', reason: outcome.status === 'failed' ? `${state}; the scenario had also failed: ${outcome.reason}` : state };
}
