import { readHostState } from '../../src/host/hoststate.ts';
import type { HostState } from '../../src/host/hoststate.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, precondition } from '../lib/check.ts';
import { containerHistory, inspect, readContainer } from '../lib/containers.ts';
import { prepareFixture } from '../lib/fixture.ts';
import { nibfinFacts } from '../lib/github.ts';
import { describeHold, finishHold, startHold } from '../lib/hold.ts';
import type { Hold } from '../lib/hold.ts';
import {
  NotReached,
  earlierImage,
  finishUpgrade,
  imageRef,
  readHostInstall,
  runningImage,
  settingsDuringJob,
  upgradeDuringJob,
  hiddenUpgrade,
  withRestoredHost,
} from '../lib/host-image.ts';
import type { EarlierImage, HostInstall, Started } from '../lib/host-image.ts';
import { requireCurrentImage } from '../lib/image.ts';
import { buildOutput, imageLine, jobLog } from '../lib/joblog.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { IMAGE } from '../lib/observed-facts.ts';
import { imagesNamed } from '../lib/observed.ts';
import type { LocalImage } from '../lib/observed.ts';
import { remoteWait } from '../lib/waits.ts';
import { hostRun } from './runner-add-setup.ts';
import { hider } from './setup.ts';
import { judgeUpgradeEnd } from './upgrade.ts';

const RULE = 'R5.55';
const MIN = 60_000;
/**
 * How long the running job's hold lasts: twice the 5 minutes that `upgrade` once outlasted before it wrote
 * the settings. The hold cannot end early, and a longer one adds up to about 5 minutes to the linux leg, whose
 * recorded runs use up to 187 of the 190 minutes of work time, so it is kept short. A miss names how long
 * `upgrade` ran, so that the length can be tuned from data.
 */
const SWITCH_HOLD_SECONDS = 600;
/** How long the next job runs: long enough to read its container and the host while it does. */
const NEXT_SECONDS = 60;

/**
 * What the host gained between two reads: new user units and files added under /etc/systemd/system
 * (`added`), and new user units that only exist at runtime (`skipped`, by name). A scope unit
 * (`*.scope`) or a unit listed as `transient` is created by systemd only through its runtime API,
 * never from a unit file (systemd.scope(5), systemctl(1) `is-enabled`), so it cannot persist as an
 * install; Podman creates such scopes for every container and podman process. Those are not judged
 * but are named in the evidence. Every other new unit and every new system file is reported.
 */
export function hostAdditions(before: HostState, now: HostState): { added: string[]; skipped: string[] } {
  if (before.platform !== 'linux' || now.platform !== 'linux') return { added: [], skipped: [] };
  const had = new Set(before.units.map((u) => u.name));
  const fresh = now.units.filter((u) => !had.has(u.name));
  const runtime = (u: { name: string; state: string }) => u.name.endsWith('.scope') || u.state === 'transient';
  return {
    added: [
      ...fresh.filter((u) => !runtime(u)).map((u) => `systemd user unit ${u.name}`),
      ...now.systemFiles.filter((f) => !before.systemFiles.includes(f)).map((f) => `/etc/systemd/system/${f}`),
    ],
    skipped: fresh.filter(runtime).map((u) => u.name),
  };
}

/** The Shape job of a hold, as the log reader names it. */
const jobOf = (h: Hold) => ({ id: h.jobId, repo: h.repo, issue: h.issue, stage: 'shape' });

/** Judges the images the host gained: the latest one, pulled by its digest, and nothing built or otherwise added (Proposal R8.2). */
function judgeImages(c: Check, before: LocalImage[], now: LocalImage[], ref: string): void {
  const show = (l: LocalImage[]) =>
    l.map((i) => `${i.id.slice(0, 12)} [${i.repoDigests.join(' ') || i.names.join(' ') || 'no name'}]`).join(', ') || 'none';
  c.that(now.some((i) => i.repoDigests.includes(ref)), RULE, `while the next job ran, no local image had the repo digest ${ref}: ${show(now)}`);
  const had = new Set(before.map((i) => i.id));
  const strange = now.filter((i) => !had.has(i.id) && !i.repoDigests.includes(ref));
  c.that(!strange.length, RULE, `images that appeared on the host other than the pulled ${ref}: ${show(strange)}`);
  const built = now.filter((i) => !i.repoDigests.length);
  c.that(!built.length, RULE, `local ${IMAGE} images without a repo digest (built, not pulled): ${show(built)}`);
}

/**
 * Reads the running job's container until it is gone; each read must show the same container on the
 * earlier image. Returns the number of reads.
 */
async function watchRunningJob(kit: Kit, c: Check, hold: Hold, ref: string): Promise<number> {
  let reads = 0;
  await remoteWait(kit, `${describeHold(hold)} to end`, hold.seconds * 1000 + 10 * MIN, 10_000, async () => {
    const read = await readContainer(kit.exec, hold.container);
    if (read === 'gone') return true;
    reads++;
    const kept = c.that(
      read.image === ref,
      RULE,
      `after upgrade changed nibfin-host's settings, the container ${hold.container} of the running job ${hold.jobId} reads as ${read.image}, expected ${ref} (hot swap)`,
    );
    return kept ? undefined : true;
  });
  const since = Date.parse(hold.startedAt) - MIN;
  const others = (await containerHistory(kit.exec, hold.repo, since)).filter((x) => x.job === hold.jobId && x.container !== hold.container);
  c.that(
    !others.length,
    RULE,
    `the running job ${hold.jobId} got another container than ${hold.container}: ${others.map((x) => x.container).join(', ')}`,
  );
  return reads;
}

async function checks(
  ctx: RunContext,
  kit: Kit,
  c: Check,
  upgrade: (options: { limitWaited: boolean }) => ReturnType<typeof hiddenUpgrade>,
  original: HostInstall,
  { old, newSha }: EarlierImage,
  dNew: string,
  started: Started,
): Promise<ScenarioOutcome> {
  const repo = kit.sandbox.execution;
  const [oldRef, newRef] = [imageRef(old.digest), imageRef(dNew)];

  // The running job: it keeps its container and image while upgrade changes the host beside it.
  let hostBefore: HostState | undefined;
  let imagesBefore: LocalImage[] = [];
  const during = await upgradeDuringJob(kit, started, original, oldRef, async (options) => {
    // Upgrade starts only after these reads, so what it adds is not in them.
    hostBefore = await readHostState(hostRun(ctx), 'linux');
    imagesBefore = await imagesNamed(kit);
    return upgrade(options);
  }, SWITCH_HOLD_SECONDS);
  const { hold } = during;
  const oldImage = (await inspect(kit.exec, hold.container))?.imageName ?? 'an image that could not be read';
  if (oldImage !== oldRef) throw new NotReached(`${describeHold(hold)} runs ${oldImage}, expected ${oldRef}`);
  const unseen = await settingsDuringJob(kit, during, newRef);
  if (unseen?.runState) c.fail('run state', unseen.why);
  else if (unseen) c.unjudged(RULE, `not exercised: no job was seen running while upgrade changed the image: ${unseen.why}`);
  const reads = await watchRunningJob(kit, c, hold, oldRef);
  if (unseen === undefined && reads === 0)
    c.unjudged(RULE, `not exercised: ${describeHold(hold)} ended before its container was read after upgrade had changed the image`);
  const conclusion = await finishHold(kit, hold);
  c.that(conclusion === 'success', RULE, `${describeHold(hold)}, running while upgrade changed the image, ended ${conclusion}`);

  // How upgrade itself ends is judged by the upgrade scenario; here it is only what the next job needs.
  const end = new Check();
  const r = await finishUpgrade(kit, during.run);
  judgeUpgradeEnd(end, r);
  if (end.problems.length) throw new NotReached(`the upgrade did not finish: ${end.problems.join('; ')}`);
  const oldLog = await jobLog(kit, jobOf(hold), `image-switch-${hold.issue}-old`);
  const oldLine = imageLine(oldLog.text);
  c.that(oldLine === oldRef, RULE, `the host log of job ${hold.jobId} says "Nibfin image: ${oldLine ?? 'none'}", expected ${oldRef}`);

  // The next job runs the new image, which reached the host only as a pulled one.
  let next: Hold;
  try {
    next = await startHold(kit, repo, NEXT_SECONDS);
  } catch (error) {
    if (kit.signal.aborted) throw error;
    throw new NotReached(`the next job after the upgrade was not held: ${message(error)}`, { cause: error });
  }
  started.holds.push(next);
  const nextRead = (await inspect(kit.exec, next.container))?.imageName;
  const nextImage = nextRead ?? 'an image that could not be read';
  c.that(
    nextImage === newRef,
    RULE,
    `the next job after the upgrade, ${next.jobId} of ${repo}#${next.issue}, runs ${nextImage}, expected ${newRef}`,
    nextRead === undefined,
  );
  judgeImages(c, imagesBefore, await imagesNamed(kit), newRef);
  if (!hostBefore) throw new Error('the host was not read before the upgrade');
  const { added, skipped } = hostAdditions(hostBefore, await readHostState(hostRun(ctx), 'linux'));
  c.that(!added.length, RULE, `the host gained ${added.join(', ')} between the upgrade's start and job ${next.jobId}`);
  const nextEnd = await finishHold(kit, next);
  c.that(nextEnd === 'success', RULE, `${describeHold(next)}, the next job after the upgrade, ended ${nextEnd}`);
  const nextLog = await jobLog(kit, jobOf(next), `image-switch-${next.issue}-next`);
  const line = imageLine(nextLog.text);
  c.that(line === newRef, RULE, `the host log of job ${next.jobId} says "Nibfin image: ${line ?? 'none'}", expected ${newRef}`);
  const build = buildOutput(nextLog.text);
  c.that(build === undefined, RULE, `the host log of job ${next.jobId} shows an image build: ${build}`);

  return c.outcome(
    [
      `earlier image ${old.digest} (nibfin-core ${old.sha}) and latest image ${dNew} (nibfin-core ${newSha})`,
      `container ${hold.container} of job ${hold.jobId} kept ${oldRef} over ${reads} read(s) after upgrade had changed nibfin-host's settings`,
      `the next job ${next.jobId} ran ${newRef}`,
      ...(skipped.length ? [`runtime-only user units not judged: ${skipped.join(', ')}`] : []),
    ].join('; '),
  );
}

/** Puts the earlier image under a job, upgrades, judges and restores; the reason is not yet hidden. */
async function switchImage(ctx: RunContext, kit: Kit, hide: (text: string) => string): Promise<ScenarioOutcome> {
  const c = new Check();
  const { imageDigest: dNew } = nibfinFacts(ctx);
  await prepareFixture(kit, kit.sandbox.execution, { files: [] });
  const moved = await requireCurrentImage(dNew, kit.fetch);
  if (moved) return moved;
  let original: HostInstall;
  let found: EarlierImage;
  try {
    original = await readHostInstall(kit);
    if (original.container?.image !== imageRef(dNew))
      throw new NotReached(`nibfin-host runs ${runningImage(original)}, expected ${imageRef(dNew)}, which runner add installed`);
    found = await earlierImage(ctx, kit, dNew);
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return precondition(`${RULE}: ${message(error)}`);
  }
  const run = (o: { limitWaited: boolean }) => hiddenUpgrade(ctx, hide, o);
  const out = await withRestoredHost(kit, c, RULE, original, (started) =>
    checks(ctx, kit, c, run, original, found, dNew, started),
  );
  if (out.status === 'passed' || ctx.signal.aborted) return out;
  // With a newer image than the one the checks expect, what they found can be correct behaviour.
  const newer = await requireCurrentImage(dNew, kit.fetch).catch(() => undefined);
  // The added cause is no verdict on a rule, so the outcome no longer names failing rules.
  return newer ? { status: out.status, reason: `${newer.reason}; ${out.reason}` } : out;
}

/**
 * Upgrades nibfin-host from an earlier signed image while one of its jobs runs (Proposal R5.55): the
 * running job keeps its image and container, the next one runs the new image, and the host gets
 * nothing but the pulled image.
 */
export function imageSwitch(kitFor: KitFor): Scenario {
  return {
    id: 'image-switch',
    rules: [RULE],
    platforms: ['linux'],
    requires: ['nibfin'],
    run: async (ctx) => {
      const hide = hider(ctx.secretValues());
      const out = await switchImage(ctx, kitFor(ctx), hide);
      return { ...out, reason: hide(out.reason) };
    },
  };
}
