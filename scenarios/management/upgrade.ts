import { isDeepStrictEqual } from 'node:util';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, precondition, tail } from '../lib/check.ts';
import { prepareFixture } from '../lib/fixture.ts';
import { parseHelp } from '../lib/gh.ts';
import { nibfinFacts, openPulls, removeAdded } from '../lib/github.ts';
import { describeHold, finishHold, readHoldJob } from '../lib/hold.ts';
import {
  earlierImage,
  finishUpgrade,
  imageRef,
  readHostInstall,
  runningImage,
  settingsDuringJob,
  hiddenUpgrade,
  upgradeDuringJob,
  withRestoredHost,
} from '../lib/host-image.ts';
import type { EarlierImage, HostInstall, Started } from '../lib/host-image.ts';
import { cloudflareLine, downProblem, hostText, readHostStatus, workerOfOwner } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { requireCurrentImage } from '../lib/image.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';
import { readLiveBuild } from '../lib/worker-live.ts';
import { hider, parseReadBack } from './setup.ts';

/** Top-level keys whose values differ; the values themselves hold the token and are never shown. */
export function changedKeys(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): string[] {
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  return [...keys].filter((k) => !isDeepStrictEqual(a?.[k], b?.[k])).sort();
}

/** A note that an installation has not accepted a new permission or event, which only its admin can do. */
const PERMISSION_NOTE = /^\s*(?:- )?(.*\bhas not accepted\b.*?)\s*$/;
/** GitHub's page where it is accepted. */
const PERMISSION_LINK = /https:\/\/github\.com\/\S*settings\/(apps\/[\w-]+|installations)\b/;

/**
 * Judges how `gh nibfin upgrade --yes` ended. It must exit 0 with every item of its read-back
 * confirmed. The one exception is an installation that has not accepted a permission of the new
 * version: GitHub has no API for that, so `upgrade` must print the link to the page (Proposal
 * R5.40) and may end with `not_applied`. Returns those notes, for the evidence; `r` must already be
 * hidden.
 */
export function judgeUpgradeEnd(c: Check, r: ExecResult): string[] {
  const open = parseReadBack(r.stdout).items.filter((i) => !i.confirmed);
  for (const i of open) c.fail('R5.38', `the read-back of gh nibfin upgrade --yes has [not confirmed] ${i.text}`);
  const permissions = `${r.stdout}\n${r.stderr}`
    .split(/\r?\n/)
    .flatMap((l) => PERMISSION_NOTE.exec(l)?.[1] ?? []);
  for (const text of permissions)
    c.that(PERMISSION_LINK.test(text), 'R5.40', `gh nibfin upgrade --yes printed no GitHub link with the permission note: ${text}`);
  const onlyPermissions = permissions.length > 0 && !open.length && /\bnot_applied\b/.test(`${r.stdout}\n${r.stderr}`);
  c.that(r.code === 0 || onlyPermissions, 'R5.38', `gh nibfin upgrade --yes exited ${r.code}: ${tail(r)}`);
  return permissions;
}

const UPGRADE = 'gh nibfin upgrade --yes';

/** A plan, progress or read-back line that touches the Worker, which `upgrade` never does. */
const WORKER_ITEM = /\b(Worker|(?:re)?deploy\w*|sign in)\b/i;

/** Judges that an `upgrade` deployed no Worker and mentioned no Cloudflare (Proposal R5.38, R5.93). */
export function judgeNoDeploy(c: Check, command: string, r: ExecResult): void {
  const output = `${r.stdout}\n${r.stderr}`;
  // The notes are advice, not what the command does.
  for (const line of output.split(/\r?\n/).map((l) => l.trim()).filter((l) => !l.startsWith('- ') && WORKER_ITEM.test(l)))
    c.fail('R5.93', `${command} must not deploy the Worker, but its output has the line "${line}"`);
  const cloud = cloudflareLine(output);
  if (cloud !== undefined) c.fail('R5.38', `${command} must not deploy the Worker, but its output mentions Cloudflare in the line "${cloud}"`);
}

/** Compares nibfin-host's files with the ones before, under `rule`; `when` says which command ran between. */
function judgeFiles(c: Check, rule: string, when: string, before: HostInstall, after: HostInstall): void {
  for (const k of changedKeys(before.settings, after.settings))
    c.fail(
      rule,
      `${when} left ${k} in nibfin-host's settings.json as ${JSON.stringify(after.settings[k]) ?? 'missing'}, expected ${JSON.stringify(before.settings[k]) ?? 'missing'}`,
    );
  if (after.unit === before.unit) return;
  const [a, b] = [before.unit.split('\n'), after.unit.split('\n')];
  const at = [...a, ...b].findIndex((_, i) => a[i] !== b[i]);
  c.fail(
    rule,
    `${when} left nibfin-host's quadlet unit different: line ${at + 1} is "${b[at] ?? 'missing'}", expected "${a[at] ?? 'missing'}"`,
  );
}

/** The open pull requests and the head of every branch of a repository. */
interface RepoState {
  repo: string;
  pulls: number[];
  heads: Record<string, string>;
}

async function repoState(gh: GitHub, repo: string): Promise<RepoState> {
  const branches = await gh.list<{ name: string; commit: { sha: string } }>(`/repos/${repo}/branches`);
  return {
    repo,
    pulls: (await openPulls(gh, repo)).map((p) => p.number),
    heads: Object.fromEntries(branches.map((b) => [b.name, b.commit.sha])),
  };
}

/** `upgrade` changes this machine, and no repository. */
function judgeRepos(c: Check, when: string, before: RepoState[], after: RepoState[]): void {
  for (const [i, b] of before.entries()) {
    const a = after[i] as RepoState;
    const pulls = a.pulls.filter((n) => !b.pulls.includes(n)).map((n) => `pull request #${n}`);
    const heads = Object.keys(a.heads)
      .filter((name) => a.heads[name] !== b.heads[name])
      .map((name) => `${name} at ${a.heads[name]} (before: ${b.heads[name] ?? 'no such branch'})`);
    const added = [...pulls, ...heads];
    c.that(!added.length, 'R5.38', `${when} must change no repository, but ${b.repo} has ${added.join(', ')}`);
  }
}

/** What the checks compare with: everything as it was before nibfin-host was put on the earlier image. */
interface Before {
  found: EarlierImage;
  host: HostInstall;
  login: Record<string, unknown>;
  repos: RepoState[];
  /** The commit on the Worker's `/live`, as text; evidence only. */
  live: string;
}

interface Reads {
  repos: () => Promise<RepoState[]>;
  live: () => Promise<string>;
}

/** The service active and connected, as one bounded wait. */
async function connected(kit: Kit): Promise<void> {
  let last: HostStatus | undefined;
  try {
    await remoteWait(kit, 'nibfin-host to be active and connected after gh nibfin upgrade', DEADLINE.runnerOnline, 10_000, async () => {
      last = await readHostStatus(kit.ghNibfin);
      return downProblem(last) === undefined ? true : undefined;
    });
  } catch (error) {
    if (kit.signal.aborted || !last) throw error;
    throw new Error(`${message(error)}; last read: ${hostText(last)}`, { cause: error });
  }
}

/** Upgrades a nibfin-host that runs the earlier image and a job, then upgrades the current one again. */
async function checks(
  ctx: RunContext,
  kit: Kit,
  c: Check,
  hide: (text: string) => string,
  dNew: string,
  before: Before,
  read: Reads,
  started: Started,
): Promise<ScenarioOutcome> {
  const ref = imageRef(dNew);
  const { old } = before.found;
  const first = await upgradeDuringJob(kit, started, before.host, imageRef(old.digest), (o) => hiddenUpgrade(ctx, hide, o));
  const { hold } = first;
  const unseen = await settingsDuringJob(kit, first, ref);
  if (unseen?.runState) c.fail('run state', unseen.why);
  else if (unseen) c.unjudged('R5.40', `not exercised: upgrade was not seen waiting for a running job: ${unseen.why}`);
  const conclusion = await finishHold(kit, hold);
  c.that(conclusion === 'success', 'R5.40', `${describeHold(hold)} ended ${conclusion}; upgrade must not disturb a running job`);
  const ended = (await readHoldJob(kit, hold)).completedAt;

  const r = await finishUpgrade(kit, first.run);
  const problemsBefore = c.problems.length;
  const permissions = judgeUpgradeEnd(c, r);
  const after = await readHostInstall(kit, before.host.userId);
  c.that(
    after.container?.image === ref,
    'R5.38',
    `after gh nibfin upgrade --yes nibfin-host runs ${runningImage(after)}, expected ${ref} (settings.json names ${String(after.settings.image)})`,
  );
  const applied = c.problems.length === problemsBefore;
  const startedAt = after.container?.startedAt;
  // A container that is still the one from before the upgrade was not restarted; its image is judged above.
  if (startedAt !== first.before.container?.startedAt)
    c.that(
      Date.parse(startedAt ?? '') >= Date.parse(ended ?? ''),
      'R5.40',
      `nibfin-host must restart only when idle, but its container started at ${startedAt ?? 'an unknown time'} and ${describeHold(hold)} ended at ${ended ?? 'an unknown time'}`,
      startedAt === undefined || !ended,
    );
  judgeNoDeploy(c, UPGRADE, r);
  judgeFiles(c, 'R5.40', UPGRADE, before.host, after);
  await c.part('R5.40', () => connected(kit));

  const login = changedKeys(before.login, await ctx.claudeSettings());
  c.that(!login.length, 'R6.22', `${UPGRADE} changed the login volume's settings.json keys ${login.join(', ')}`);
  const repos = await read.repos();
  judgeRepos(c, UPGRADE, before.repos, repos);

  // After an upgrade that did not apply, one cause would show twice.
  if (applied) {
    const moved = await requireCurrentImage(dNew, kit.fetch);
    // The first upgrade took the expected image, so what it did wrong is still reported.
    if (moved) return { ...moved, reason: [moved.reason, ...c.problems].join('; ') };
    const again = `a second ${UPGRADE}, with everything current,`;
    const r2 = await hiddenUpgrade(ctx, hide);
    judgeUpgradeEnd(c, r2);
    judgeNoDeploy(c, again, r2);
    const now = await readHostInstall(kit, before.host.userId);
    c.that(
      now.container !== undefined && now.container.startedAt === startedAt,
      'R5.38',
      `${again} must not restart nibfin-host, whose container started at ${startedAt ?? 'an unknown time'} before it and at ${now.container?.startedAt ?? 'an unknown time'} after it`,
    );
    judgeFiles(c, 'R5.38', again, after, now);
    judgeRepos(c, again, repos, await read.repos());
  }
  return c.outcome(
    `gh nibfin upgrade --yes moved nibfin-host from ${old.digest} to ${dNew} after ${describeHold(hold)} had ended at ${ended}, ` +
      'put its settings and unit in line with the provider and job count kept, and kept the login settings; no repository changed, ' +
      'a second upgrade changed nothing, and neither run deployed the Worker or mentioned Cloudflare. The Worker, which the ' +
      `Owner's release flow deploys, reported the build ${before.live} before and ${await read.live()} after (not judged)` +
      (permissions.length ? `; not accepted yet, with the link printed: ${permissions.join(' | ')}` : ''),
  );
}

/** Takes the state before, runs the checks and puts everything back. */
async function upgradeScenario(ctx: RunContext, kit: Kit): Promise<ScenarioOutcome> {
  const c = new Check();
  const hide = hider(ctx.secretValues());
  const { imageDigest: dNew } = nibfinFacts(ctx);
  const help = parseHelp((await ctx.ghNibfin(['upgrade', '--help'])).stdout);
  const odd = help.flags.filter((f) => /version|^tag$|digest|^all($|-)/i.test(f.name)).map((f) => f.name);
  c.that(!odd.length, 'R5.39', `upgrade --help offers ${odd.map((f) => `--${f}`).join(', ')}`);
  const stop = (out: ScenarioOutcome): ScenarioOutcome => ({ ...out, reason: [out.reason, ...c.problems].join('; ') });

  await prepareFixture(kit, kit.sandbox.execution, { files: [] });
  const moved = await requireCurrentImage(dNew, kit.fetch);
  if (moved) return stop(moved);

  const sandboxes = [kit.sandbox.execution, kit.sandbox.peer];
  const repos = () => Promise.all(sandboxes.map((repo) => repoState(kit.github, repo)));
  let before: Before;
  let read: Reads;
  try {
    const login = await ctx.claudeSettings();
    if (!login) return stop(precondition('R6.22: the login volume has no settings.json, so nothing shows that upgrade keeps it'));
    const owner = await ctx.ownerLogin();
    /** The build on the `/live` of the owner installation's Worker; a failed read is only said, because it is evidence. */
    const live = async () => {
      try {
        const worker = workerOfOwner(await readHostStatus(kit.ghNibfin), owner);
        if (!worker) return `unknown (status lists no Worker of ${owner})`;
        return (await readLiveBuild(kit.fetch, { workerUrl: worker.url }, ctx.signal)) ?? 'null';
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return `unknown (${message(error)})`;
      }
    };
    read = { repos, live };
    const host = await readHostInstall(kit);
    if (host.container?.image !== imageRef(dNew))
      return stop(precondition(`R5.38: nibfin-host runs ${runningImage(host)}, expected ${imageRef(dNew)}, which runner add installed`));
    before = { host, login, live: await live(), repos: await repos(), found: await earlierImage(ctx, kit, dNew) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return stop(precondition(`R5.38: the state before the upgrade: ${message(error)}`));
  }

  const out = await withRestoredHost(kit, c, 'R5.38', before.host, (started) =>
    checks(ctx, kit, c, hide, dNew, before, read, started),
  );
  if (out.status === 'passed' || ctx.signal.aborted) return { ...out, reason: hide(out.reason) };
  // What upgrade wrote against R5.38 must not reach the scenarios after this one.
  const left: string[] = [];
  for (const { repo, pulls, heads } of before.repos)
    left.push(
      ...(await removeAdded(kit.github, repo, { pulls, branches: Object.keys(heads) }).catch((error: unknown) => [`${repo}: ${message(error)}`])),
    );
  // With a newer image than the one the checks expect, what they found can be correct behaviour.
  const newer = await requireCurrentImage(dNew, kit.fetch).catch(() => undefined);
  // The checks may have stopped for that same reason and named it already.
  const unnamed = newer && !out.reason.includes(newer.reason) ? [newer.reason] : [];
  return { status: 'failed', reason: hide([...unnamed, out.reason, ...left].join('; ')) };
}

/**
 * What `gh nibfin upgrade --yes` does to the image and nibfin-host (Proposal R5.38–R5.40, R5.93,
 * R6.22). nibfin-host is first put on an earlier signed image, and one of its jobs runs when the
 * command starts. The command must not deploy the Worker, which the Owner's release flow does: the
 * commit on its `/live` is only recorded, because a deploy can happen while this runs.
 */
export function upgrade(kitFor: KitFor): Scenario {
  return {
    id: 'upgrade',
    rules: ['R5.38', 'R5.39', 'R5.40', 'R5.93', 'R6.22'],
    platforms: ['linux'],
    requires: ['nibfin'],
    run: (ctx) => upgradeScenario(ctx, kitFor(ctx)),
  };
}
