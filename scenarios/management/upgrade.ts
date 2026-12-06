import { isDeepStrictEqual } from 'node:util';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, precondition, tail } from '../lib/check.ts';
import { readWorkerAccount } from '../lib/cloudflare.ts';
import type { WorkerAccount } from '../lib/cloudflare.ts';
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
  upgradeDuringJob,
  upgradeWithToken,
  upgradeWithoutCloudflare,
  withRestoredHost,
} from '../lib/host-image.ts';
import type { EarlierImage, HostInstall, Started } from '../lib/host-image.ts';
import { downProblem, hostText, readHostStatus, sameUrl } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { placeCommit, requireCurrentImage } from '../lib/image.ts';
import type { CommitPlace } from '../lib/image.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';
import { detectCloudflareLogin, isOwnWorkerUrl, recordFileName } from '../lib/worker-gist.ts';
import type { WorkerRecord } from '../lib/worker-gist.ts';
import { readLiveBuild } from '../lib/worker-live.ts';
import { readGistRecord, shortGistIds } from '../lib/worker-source.ts';
import { checkWorkerOfGist } from './runner-add-setup.ts';
import { parseReadBack, stateOf, withCloudflare, workerName, workerUrlOf } from './setup.ts';
import type { Owner } from './setup.ts';

/** How long the Worker may keep reporting its old build after a deploy. */
const LIVE_WAIT = 2 * 60_000;

/** Top-level keys whose values differ; the values themselves hold the token and are never shown. */
export function changedKeys(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): string[] {
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  return [...keys].filter((k) => !isDeepStrictEqual(a?.[k], b?.[k])).sort();
}

/** The read-back items for permissions only a person can give: the App's own, and the installation's approval. */
const PERMISSION_ITEM = /^(add in the App settings|approve the new permissions)\b/;
/** GitHub's page for each of them: the App's settings, or the installed Apps. */
const PERMISSION_LINK = /https:\/\/github\.com\/\S*settings\/(apps\/[\w-]+|installations)\b/;

/**
 * Judges how `gh nibfin upgrade --yes` ended. It must exit 0 with every item of its read-back
 * confirmed. The one exception is an App or installation that lacks a permission of the new version:
 * GitHub has no API for that, so `upgrade` ends with `not_applied` and must print the link to the
 * page (Proposal R5.40). Returns those items, for the evidence; `r` must already be hidden.
 */
export function judgeUpgradeEnd(c: Check, r: ExecResult): string[] {
  const open = parseReadBack(r.stdout).items.filter((i) => !i.confirmed);
  const permissions = open.filter((i) => PERMISSION_ITEM.test(i.text)).map((i) => i.text);
  const others = open.filter((i) => !PERMISSION_ITEM.test(i.text));
  for (const i of others) c.fail('R5.38', `the read-back of gh nibfin upgrade --yes has [not confirmed] ${i.text}`);
  for (const text of permissions)
    c.that(PERMISSION_LINK.test(text), 'R5.40', `gh nibfin upgrade --yes printed no GitHub link for the permission item: ${text}`);
  const onlyPermissions = permissions.length > 0 && !others.length && /\bnot_applied\b/.test(`${r.stdout}\n${r.stderr}`);
  c.that(r.code === 0 || onlyPermissions, 'R5.38', `gh nibfin upgrade --yes exited ${r.code}: ${tail(r)}`);
  return permissions;
}

const UPGRADE = 'gh nibfin upgrade --yes';
const SIGN_IN = 'sign in to Cloudflare';
const REDEPLOY = 'redeploy Nibfin Worker';

const outputOf = (r: ExecResult) => `${r.stdout}\n${r.stderr}`;

/** The first read-back item or progress line of an action, such as `[confirmed] <action> …` or `started: <action> …`. */
const actionLine = (r: ExecResult, action: string): string | undefined =>
  new RegExp(`^[ \\t]*((?:\\[(?:not )?confirmed\\]|\\w+:) +${action}\\b.*)$`, 'm').exec(outputOf(r))?.[1]?.trim();

/**
 * Judges the sign-in of an `upgrade` that had the API token, whatever its exit code (Proposal R5.92).
 * The sign-in item reads the same for a token and for a device login, so only the login's own output
 * tells them apart. With the Worker current from the start, a sign-in is accepted only beside a
 * redeploy, which can be that of an organization's Worker in the same gist. `r` must already be hidden.
 */
export function judgeTokenSignIn(c: Check, r: ExecResult, workerWasCurrent: boolean): void {
  const login = detectCloudflareLogin(outputOf(r));
  const signIn = actionLine(r, SIGN_IN);
  if (login)
    c.fail(
      'R5.92',
      `${UPGRADE} should use the API token from the environment and no device login, but its output has the ` +
        `Cloudflare sign-in line "${login.line}"; output read: ${tail(r)}`,
    );
  else if (workerWasCurrent && signIn !== undefined && actionLine(r, REDEPLOY) === undefined)
    c.fail(
      'R5.92',
      `${UPGRADE} must sign in to Cloudflare only to redeploy a Worker, but its output has "${signIn}" and no "${REDEPLOY}" item; output read: ${tail(r)}`,
    );
}

const deploymentText = (a: Pick<WorkerAccount, 'deployment'>) => (a.deployment ? `${a.deployment.id} (${a.deployment.createdOn})` : 'missing');

/** What the Worker's `/live` reported: a build, null when a valid answer named none, or why the last read failed. */
interface LiveBuild {
  build: string | null;
  error?: string;
}

/** The Worker at one moment: the build it reports and its latest deployment on Cloudflare. */
export interface WorkerState extends LiveBuild {
  account: Pick<WorkerAccount, 'deployment'>;
}

const buildText = (l: LiveBuild) => l.build ?? l.error ?? 'null';

/**
 * Judges that a Worker that was not current became current through a redeploy with the API token
 * (Proposal R5.92): the read-back confirms the sign-in and the redeploy. Whether Cloudflare has a new
 * deployment is judged by `judgeRedeployDecision`.
 */
export function judgeRedeploy(c: Check, r: ExecResult, workerUrl: string): void {
  const { items } = parseReadBack(r.stdout);
  for (const label of [SIGN_IN, `${REDEPLOY} ${workerUrl}`]) {
    const s = stateOf(items, label);
    const problem = 'problem' in s ? s.problem : s.confirmed ? undefined : `it read [not confirmed] ${label}: ${s.state}`;
    if (problem) c.fail('R5.92', `${UPGRADE} did not finish the step "${label}" with the API token: ${problem}`);
  }
}

/** One `upgrade` and the Worker around it. */
export interface RedeployDecision {
  command: string;
  liveUrl: string;
  /** The latest image, with its digest, and the nibfin-core commit it was built from. */
  ref: string;
  newSha: string;
  /** Where the commit on `/live` stood before the command. */
  start: CommitPlace;
  before: WorkerState;
  after: WorkerState;
  /** A wrong build after the command is already a problem, so only the deployment is judged. */
  buildReported?: boolean;
}

/**
 * Judges that `upgrade` redeployed the Worker exactly when the commit on its `/live` was behind the
 * latest image (Proposal R5.93). Cloudflare's latest deployment shows whether it did: every deploy
 * makes a new one. From a commit that cannot be placed nothing is concluded, except that a Worker
 * cannot become current without a deploy.
 */
export function judgeRedeployDecision(c: Check, d: RedeployDecision): void {
  const { command, start, before, after } = d;
  const [was, is] = [before.account.deployment, after.account.deployment];
  const kept = is?.id === was?.id;
  const redeployed = is !== undefined && !kept;
  const isCurrent = after.build === d.newSha;
  const facts =
    `GET ${d.liveUrl} reported the build ${buildText(before)} before it and ${buildText(after)} after it, ` +
    `the latest commit is ${d.newSha}, of ${d.ref}, and the Worker's latest deployment on Cloudflare was ` +
    `${deploymentText(before.account)} before it and is ${deploymentText(after.account)} after it`;
  if (start.at === 'current') {
    const wrong = [
      ...(kept ? [] : ['its latest deployment changed']),
      ...(isCurrent || d.buildReported ? [] : ['it no longer reports the latest commit']),
    ];
    if (wrong.length)
      c.fail(
        'R5.93',
        `${command} must not deploy a Worker that is already current, but ${wrong.join(' and ')}: ${facts}; a deploy made outside this run would look the same`,
      );
  } else if (start.at === 'behind') {
    c.that(redeployed, 'R5.93', `${command} must redeploy a Worker that is behind the latest image, but made no new deployment: ${facts}`);
  } else {
    c.that(redeployed || !isCurrent, 'R5.93', `${command} left the Worker current without a new deployment: ${facts}`);
  }
}

/** Judges that an `upgrade` with nothing to redeploy did not sign in to Cloudflare, whatever its exit code (Proposal R5.92). */
export function judgeNoSignIn(c: Check, command: string, r: ExecResult): void {
  const line = detectCloudflareLogin(outputOf(r))?.line ?? actionLine(r, SIGN_IN);
  if (line !== undefined)
    c.fail('R5.92', `${command} must not sign in to Cloudflare, but its output has the line "${line}"; output read: ${tail(r)}`);
}

/**
 * Judges that an `upgrade` worked on the Worker the owner's gist names (Proposal R5.89). Its `workers:`
 * line lists every Worker it looked at, an organization's too, so only the owner's own are compared.
 * The command takes Workers from nibfin-host's settings as well, which would hide that the gist was
 * not used, so its notes that say so fail too. Output without the line names no Worker, also when the
 * command ended with an accepted `not_applied` (Proposal R5.40). Only with `failureReported`, when the
 * command failed and that is already a problem, is a missing line not reported as a second one.
 * Returns the Worker that was compared.
 */
export function judgeUpgradeWorker(
  c: Check,
  command: string,
  r: ExecResult,
  ownerId: number,
  gist: { record: WorkerRecord } | { error: string },
  failureReported: boolean,
): string | undefined {
  const lines = outputOf(r).split(/\r?\n/).map((l) => l.trim());
  const note = lines.find(
    (l) => l.includes('cannot read your gists') || (l.includes(recordFileName(ownerId)) && l.includes('that Worker is skipped')),
  );
  if (note !== undefined) c.fail('R5.89', `${command} did not use the Worker record in the owner's gist; it printed "${shortGistIds(note)}"`);
  const listed = lines.find((l) => l.startsWith('workers:'));
  if (listed === undefined && failureReported) return undefined;
  const urls = [...(listed ?? '').matchAll(/\burl:([^\s\]]+)/g)].map((m) => m[1] as string);
  const own = urls.filter((url) => isOwnWorkerUrl(url, ownerId));
  const named = 'record' in gist ? gist.record.workerUrl : undefined;
  // Of several, one that the gist does not name is the one to report.
  const worker = own.find((url) => !sameUrl(url, named)) ?? own[0];
  checkWorkerOfGist(c, { command, worker, source: "the test owner's Worker in the workers line of the output", gist });
  return worker;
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

/** `upgrade` changes this machine and the Worker, and no repository. */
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
  owner: Owner;
  found: EarlierImage;
  host: HostInstall;
  login: Record<string, unknown>;
  repos: RepoState[];
  account: WorkerAccount;
  live: string | null;
}

interface Reads {
  repos: () => Promise<RepoState[]>;
  account: () => Promise<WorkerAccount>;
  live: () => Promise<string | null>;
}

/** The service active and connected, as one bounded wait: a redeploy of the Worker can drop the link for a moment. */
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

/**
 * Reads `/live` until it reports `newSha`, for as long as an edge may still answer with the old build,
 * and returns the last answer. A failed read is repeated too. Only a cut-off scenario throws.
 */
async function liveAfter(kit: Kit, live: Reads['live'], newSha: string): Promise<LiveBuild> {
  let last: LiveBuild = { build: null };
  await remoteWait(kit, 'the Worker to report its build', LIVE_WAIT, 10_000, async () => {
    last = await live().then(
      (build) => ({ build }),
      (e: unknown) => ({ build: null, error: message(e) }),
    );
    return last.build === newSha ? true : undefined;
  }).catch((e: unknown) => {
    if (kit.signal.aborted) throw e;
  });
  return last;
}

/** Upgrades a nibfin-host that runs the earlier image and a job, then upgrades the current one again. */
async function checks(
  ctx: RunContext,
  kit: Kit,
  c: Check,
  token: string,
  hide: (text: string) => string,
  dNew: string,
  before: Before,
  read: Reads,
  started: Started,
): Promise<ScenarioOutcome> {
  const ref = imageRef(dNew);
  const { newSha, old, commits } = before.found;
  const workerUrl = workerUrlOf(before.owner, before.account.subdomain);
  const liveUrl = new URL('/live', workerUrl).href;
  const start = placeCommit(before.live, newSha, commits);
  const workerWasCurrent = start.at === 'current';
  const first = await upgradeDuringJob(kit, started, before.host, imageRef(old.digest), (o) => upgradeWithToken(ctx, token, hide, o));
  const { hold } = first;
  const unseen = await settingsDuringJob(kit, first, ref);
  if (unseen?.runState) c.fail('run state', unseen.why);
  else if (unseen) c.fail('R5.40', `not exercised: upgrade was not seen waiting for a running job: ${unseen.why}`);
  const conclusion = await finishHold(kit, hold);
  c.that(conclusion === 'success', 'R5.40', `${describeHold(hold)} ended ${conclusion}; upgrade must not disturb a running job`);
  const ended = (await readHoldJob(kit, hold)).completedAt;

  const r = await finishUpgrade(kit, first.run);
  const problemsBefore = c.problems.length;
  const permissions = judgeUpgradeEnd(c, r);
  const succeeded = c.problems.length === problemsBefore;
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
    );
  judgeTokenSignIn(c, r, workerWasCurrent);
  judgeFiles(c, 'R5.40', UPGRADE, before.host, after);
  await c.part('R5.40', () => connected(kit));

  const live = await liveAfter(kit, read.live, newSha);
  const workerIsCurrent = live.build === newSha;
  if (!workerIsCurrent) {
    const expected = `expected ${newSha}, the commit of ${ref}`;
    if (live.build === null && live.error === undefined)
      c.fail('R5.93', `after ${UPGRADE} the Worker must report the commit it was built from, but GET ${liveUrl} names none (build null), ${expected}`);
    else c.fail('R5.38', `after ${UPGRADE} the Worker's GET ${liveUrl} reports the build ${buildText(live)}, ${expected}`);
  }
  const login = changedKeys(before.login, await ctx.claudeSettings());
  c.that(!login.length, 'R6.22', `${UPGRADE} changed the login volume's settings.json keys ${login.join(', ')}`);
  const repos = await read.repos();
  judgeRepos(c, UPGRADE, before.repos, repos);
  const account = await read.account();
  for (const key of ['vars', 'secretNames'] as const)
    c.that(
      isDeepStrictEqual(account[key], before.account[key]),
      'R5.38',
      `${UPGRADE} must keep the Worker's settings, but its ${key === 'vars' ? 'variables' : 'secret names'} are ${JSON.stringify(account[key])}, before ${JSON.stringify(before.account[key])}`,
    );
  const worker = { liveUrl, ref, newSha };
  const afterFirst: WorkerState = { ...live, account };
  // A command that failed is already a problem, and its decision to redeploy may have been correct.
  if (workerWasCurrent || succeeded)
    judgeRedeployDecision(c, {
      ...worker,
      command: UPGRADE,
      start,
      before: { build: before.live, account: before.account },
      after: afterFirst,
      buildReported: !workerIsCurrent,
    });

  let used: string | undefined;
  // After an upgrade that did not apply, or left the Worker behind, one cause would show twice. A correct
  // second run would also have to redeploy, and without the token it would wait for a sign-in nobody approves.
  if (applied && workerIsCurrent) {
    if (!workerWasCurrent) judgeRedeploy(c, r, workerUrl);
    const moved = await requireCurrentImage(dNew, kit.fetch);
    // The first upgrade took the expected image, so what it did wrong is still reported.
    if (moved) return { ...moved, reason: [moved.reason, ...c.problems].join('; ') };
    const again = `a second ${UPGRADE}, with everything current and no Cloudflare credential,`;
    const r2 = await upgradeWithoutCloudflare(ctx, hide);
    const problemsBeforeSecond = c.problems.length;
    judgeUpgradeEnd(c, r2);
    const failureReported = r2.code !== 0 && c.problems.length > problemsBeforeSecond;
    judgeNoSignIn(c, again, r2);
    used = judgeUpgradeWorker(c, again, r2, before.owner.id, await readGistRecord(kit.github, kit.signal), failureReported);
    const now = await readHostInstall(kit, before.host.userId);
    c.that(
      now.container !== undefined && now.container.startedAt === startedAt,
      'R5.38',
      `${again} must not restart nibfin-host, whose container started at ${startedAt ?? 'an unknown time'} before it and at ${now.container?.startedAt ?? 'an unknown time'} after it`,
    );
    judgeFiles(c, 'R5.38', again, after, now);
    judgeRepos(c, again, repos, await read.repos());
    const liveAgain = await liveAfter(kit, read.live, newSha);
    judgeRedeployDecision(c, {
      ...worker,
      command: again,
      start: { at: 'current' },
      before: afterFirst,
      after: { ...liveAgain, account: await read.account() },
    });
  }
  const redeployed =
    `went from the build ${before.live ?? 'null'} to ${newSha} with the API token and no device login, ` +
    `and its deployment from ${deploymentText(before.account)} to ${deploymentText(account)}`;
  const decision =
    start.at === 'current'
      ? `the Worker already reported ${newSha} and kept its deployment ${deploymentText(account)}, so the redeploy of a Worker that is behind, ` +
        'with the API token (R5.92, R5.93), was not exercised in this run'
      : start.at === 'behind'
        ? `the Worker was behind and was redeployed: it ${redeployed}`
        : `the commit the Worker reported at the start could not be matched (${start.reason}), so the decision on a Worker that is behind (R5.93) ` +
          `was not reachable in this run; the Worker ${redeployed}`;
  return c.outcome(
    `gh nibfin upgrade --yes moved nibfin-host from ${old.digest} to ${dNew} after ${describeHold(hold)} had ended at ${ended}, ` +
      `put its settings and unit in line with the provider and slots kept, and kept the login settings; ${decision}; ` +
      "no repository changed, and a second upgrade without a Cloudflare credential changed nothing, kept the Worker's commit and deployment, " +
      'did not sign in to Cloudflare ' +
      `and used the Worker ${used}, which the owner's gist names` +
      (permissions.length ? `; not done by upgrade, with the link printed: ${permissions.join(' | ')}` : ''),
  );
}

/** Takes the state before, runs the checks and puts everything back. */
async function upgradeScenario(
  ctx: RunContext,
  kit: Kit,
  env: Record<string, string>,
  hide: (text: string) => string,
): Promise<ScenarioOutcome> {
  const c = new Check();
  const { imageDigest: dNew } = nibfinFacts(ctx);
  const help = parseHelp((await ctx.ghNibfin(['upgrade', '--help'])).stdout);
  const odd = help.flags.filter((f) => /version|^tag$|digest|^all($|-)/i.test(f.name)).map((f) => f.name);
  c.that(!odd.length, 'R5.39', `upgrade --help offers ${odd.map((f) => `--${f}`).join(', ')}`);
  const stop = (out: ScenarioOutcome): ScenarioOutcome => ({ ...out, reason: [out.reason, ...c.problems].join('; ') });

  await prepareFixture(kit, kit.sandbox.execution, { files: [] });
  const moved = await requireCurrentImage(dNew, kit.fetch);
  if (moved) return stop(moved);

  const token = env.CLOUDFLARE_API_TOKEN ?? '';
  const owner = { login: await ctx.ownerLogin(), id: await ctx.ownerId() };
  const credentials = { token, accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '' };
  const sandboxes = [kit.sandbox.execution, kit.sandbox.peer];
  const account = () => readWorkerAccount(kit.fetch, credentials, workerName(owner), ctx.signal);
  const repos = () => Promise.all(sandboxes.map((repo) => repoState(kit.github, repo)));
  let before: Before;
  let read: Reads;
  try {
    const login = await ctx.claudeSettings();
    if (!login) return stop(precondition('R6.22: the login volume has no settings.json, so nothing shows that upgrade keeps it'));
    const worker = await account();
    if (!worker.exists) return stop(precondition(`R5.38: Cloudflare has no Worker ${workerName(owner)}; run gh nibfin setup for the test owner`));
    const live = () => readLiveBuild(kit.fetch, { workerUrl: workerUrlOf(owner, worker.subdomain), ownerId: owner.id }, ctx.signal);
    read = { account, repos, live };
    const host = await readHostInstall(kit);
    if (host.container?.image !== imageRef(dNew))
      return stop(precondition(`R5.38: nibfin-host runs ${runningImage(host)}, expected ${imageRef(dNew)}, which runner add installed`));
    before = { owner, host, login, account: worker, live: await live(), repos: await repos(), found: await earlierImage(ctx, kit, dNew) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return stop(precondition(`R5.38: the state before the upgrade: ${message(error)}`));
  }

  const out = await withRestoredHost(kit, c, 'R5.38', before.host, (started) =>
    checks(ctx, kit, c, token, hide, dNew, before, read, started),
  );
  if (out.status === 'passed' || ctx.signal.aborted) return out;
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
  return { status: 'failed', reason: [...unnamed, out.reason, ...left].join('; ') };
}

/**
 * What `gh nibfin upgrade --yes` does to the image, nibfin-host and the Worker (Proposal R5.38–R5.40,
 * R6.22). nibfin-host is first put on an earlier signed image, and one of its jobs runs when the
 * command starts. The Worker is never put back on an older version: no `gh nibfin` command does that
 * (R5.39), and every later scenario and run uses the same Worker. It must report the latest build
 * afterwards, and `upgrade` must have redeployed it exactly when the commit on its `/live` was behind
 * the latest image (R5.93). Which of the two the first run could show depends on where the Worker was,
 * and the evidence names it.
 *
 * `upgrade` must sign in to Cloudflare only for a redeploy, and then with the API token from the
 * environment and no device login (R5.92). The first run gets the token. The second, with everything
 * current, gets no Cloudflare credential and must still work on the Worker the owner's gist names (R5.89).
 */
export function upgrade(kitFor: KitFor, host: Pick<HostServices, 'cloudflareEnv'>): Scenario {
  return {
    id: 'upgrade',
    rules: ['R5.38', 'R5.39', 'R5.40', 'R5.89', 'R5.92', 'R5.93', 'R6.22'],
    platforms: ['linux'],
    requires: ['nibfin'],
    run: (ctx) => withCloudflare(host, ctx, (env, hide) => upgradeScenario(ctx, kitFor(ctx), env, hide)),
  };
}
