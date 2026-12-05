// The collaborator's own `init` on a repository it does not administer (Proposal R5.87), what it
// registered (R5.57), and both accounts' hosts side by side on one machine (R5.75). A registration
// cannot be taken back by a command, so a run shows that the private sandbox is registered, not that
// it was new.
import { isDeepStrictEqual } from 'node:util';
import { PEER_PROFILE } from '../../src/host/config.ts';
import { readOwner, requireOwnerUnchanged } from '../../src/host/peer.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import { branchProtection, rulesets } from '../../src/host/sandbox.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, precondition } from '../lib/check.ts';
import { RULESET_FIELDS } from '../lib/fixture.ts';
import type { RulesetDetail } from '../lib/fixture.ts';
import { repoRefs } from '../lib/github.ts';
import { commandOutput, downProblem, errorLine, hostText, readHostStatus, readRegistration } from '../lib/host-status.ts';
import type { HostStatus, RegistrationStatus } from '../lib/host-status.ts';
import { initWrites } from '../lib/init.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { hostUnit, profileSuffix } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { isOwnWorkerUrl } from '../lib/worker-gist.ts';
import { actionsConfig, actionsConfigChanges } from '../management/init-settings.ts';
import type { ActionsConfig } from '../management/init-settings.ts';
import { asPeer, collaboratorOf, installSlugs, redactedOutcome, requireOwnApp, restore } from './support.ts';

/** The label the scenario takes away: an account with write access could create it again, so a wrong `init` would show. */
const LABEL = 'request';

export interface Label {
  name: string;
  color: string;
  description: string | null;
}

/** The merge and pull request settings of a repository, as `GET /repos/{repo}` names them. */
const SETTINGS = [
  'allow_merge_commit',
  'allow_squash_merge',
  'allow_rebase_merge',
  'allow_auto_merge',
  'allow_update_branch',
  'delete_branch_on_merge',
  'pull_request_creation_policy',
  'merge_commit_title',
  'merge_commit_message',
  'squash_merge_commit_title',
  'squash_merge_commit_message',
] as const;

/** Every repository setting an admin's `init` sets or could set. */
export interface Settings {
  repository: Record<string, unknown>;
  labels: Label[];
  rulesets: RulesetDetail[];
  protection: unknown;
  actions: ActionsConfig;
}

const readLabels = async (gh: GitHub, repo: string): Promise<Label[]> =>
  (await gh.list<Label>(`/repos/${repo}/labels`)).map(({ name, color, description }) => ({ name, color, description }));

async function readSettings(gh: GitHub, repo: string): Promise<Settings> {
  const { data } = await gh.rest<Record<string, unknown>>('GET', `/repos/${repo}`);
  const details: RulesetDetail[] = [];
  for (const { id } of await rulesets(gh, repo))
    details.push((await gh.rest<RulesetDetail>('GET', `/repos/${repo}/rulesets/${id}`)).data);
  return {
    repository: Object.fromEntries(SETTINGS.map((k) => [k, data[k]])),
    labels: await readLabels(gh, repo),
    rulesets: details,
    protection: await branchProtection(gh, repo),
    actions: await actionsConfig(gh, repo),
  };
}

const show = (v: unknown) => JSON.stringify(v) ?? 'nothing';

/** How two lists of named things differ, each thing that was added, removed or changed. */
function listChanges<T>(what: string, before: T[], after: T[], key: (t: T) => string, fields: (t: T) => unknown): string[] {
  const was = new Map(before.map((x) => [key(x), x]));
  const now = new Map(after.map((x) => [key(x), x]));
  return [
    ...[...now].filter(([k]) => !was.has(k)).map(([k, x]) => `added the ${what} ${k} ${show(fields(x))}`),
    ...[...was].filter(([k]) => !now.has(k)).map(([k]) => `removed the ${what} ${k}`),
    ...[...now].flatMap(([k, x]) => {
      const b = was.get(k);
      return b !== undefined && !isDeepStrictEqual(fields(b), fields(x))
        ? [`changed the ${what} ${k} from ${show(fields(b))} to ${show(fields(x))}`]
        : [];
    }),
  ];
}

/** Every setting that differs between two reads; of Secrets and variables only the names. */
export function settingsChanges(before: Settings, after: Settings): string[] {
  return [
    ...SETTINGS.filter((k) => !isDeepStrictEqual(before.repository[k], after.repository[k])).map(
      (k) => `changed ${k} from ${show(before.repository[k])} to ${show(after.repository[k])}`,
    ),
    ...listChanges('label', before.labels, after.labels, (l) => l.name, ({ color, description }) => ({ color, description })),
    ...listChanges(
      'ruleset',
      before.rulesets,
      after.rulesets,
      (d) => `${d.name} (id ${d.id})`,
      (d) => Object.fromEntries(RULESET_FIELDS.map((k) => [k, d[k]])),
    ),
    ...(isDeepStrictEqual(before.protection, after.protection)
      ? []
      : [`changed the branch protection of main from ${show(before.protection)} to ${show(after.protection)}`]),
    ...actionsConfigChanges(before.actions, after.actions),
  ];
}

/** Judges one `init` of the collaborator by its exit and output; returns the App whose install link it printed. */
export function judgeInit(c: Check, command: string, r: ExecResult): string | undefined {
  c.that(r.code === 0, 'R5.87', `${command} exited ${r.code}: ${commandOutput(r)}`);
  const slugs = installSlugs(`${r.stdout}\n${r.stderr}`);
  c.that(
    slugs.length === 1,
    'R5.87',
    `${command} printed ${slugs.length ? `the install links of ${slugs.length} Apps (${slugs.join(', ')})` : 'no App install link'}, expected one https://github.com/apps/<slug>/installations/new: ${commandOutput(r)}`,
  );
  return slugs.length === 1 ? slugs[0] : undefined;
}

/** Judges that a sandbox is registered with the Worker of the account `id`, of its test profile's set when one is given. */
export function judgeRegistration(c: Check, repo: string, r: RegistrationStatus, id: number, profile?: string): void {
  const read = `gh nibfin status -R ${repo} --json, run as the collaborator,`;
  if (r.error || r.registered === undefined)
    c.fail('R5.57', `${read} could not tell whether it is registered: ${r.error ? errorLine(r.error) : 'it reports neither registered nor an error'}`);
  else if (!r.registered) c.fail('R5.57', `${read} reports it as not registered after the collaborator's init`);
  else
    c.that(
      isOwnWorkerUrl(r.worker ?? '', id, profile),
      'R5.57',
      `${read} names the Worker ${r.worker ?? 'none'}, expected the collaborator's own https://nibfin-${id}${profileSuffix(profile)}.<subdomain>.workers.dev`,
    );
}

/** One account's nibfin-host: its status, and its service as systemd reports it. */
export interface HostSeen {
  login: string;
  id: number;
  /** The test profile of the judged account's set; none for the Owner. */
  profile?: string;
  status: HostStatus;
  service: string;
}

/**
 * Judges that an account's nibfin-host runs and is connected to that account's own Worker. The
 * GitHub user id, with the profile of a test profile's set, in the unit and in the Worker's address
 * tells the two hosts of one machine apart.
 */
export function judgeHost(c: Check, { login, id, profile, status, service }: HostSeen): void {
  const down = downProblem(status);
  const problems = [
    ...(service === 'active' ? [] : [`systemctl --user is-active ${hostUnit(id, profile)} says ${service}`]),
    ...(down === undefined ? [] : [down]),
    ...(isOwnWorkerUrl(status.nibfinHost?.worker ?? '', id, profile)
      ? []
      : [`it is registered with the Worker ${status.nibfinHost?.worker ?? 'none'}, not with nibfin-${id}${profileSuffix(profile)}`]),
  ];
  c.that(!problems.length, 'R5.75', `the nibfin-host of ${login} does not serve beside the other account's: ${problems.join('; ')}; ${hostText(status)}`);
}

async function serviceState(host: Pick<RunnerHost, 'exec' | 'env' | 'profile'>, id: number): Promise<string> {
  const runtime = userRuntimeDir(host.env);
  const r = await host.exec(
    ['systemctl', '--user', 'is-active', hostUnit(id, host.profile)],
    runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } },
  );
  return r.stdout.trim() || `nothing (exit ${r.code}: ${r.stderr.trim().slice(-300) || 'no output'})`;
}

/** Creates the label again with its recorded look when it is missing, and reads it back. A repeat writes nothing. */
export async function restoreLabel(gh: GitHub, repo: string, was: Label): Promise<void> {
  const listed = async () => (await readLabels(gh, repo)).some((l) => l.name === was.name);
  if (await listed()) return;
  await gh.rest('POST', `/repos/${repo}/labels`, { name: was.name, color: was.color, description: was.description ?? '' });
  if (!(await listed())) throw new Error(`${repo}: the label ${was.name} reads back missing after it was created again`);
}

export function collaboratorRegister(kitFor: KitFor): Scenario {
  return {
    id: 'collaborator-register',
    rules: ['R5.57', 'R5.75', 'R5.87'],
    platforms: ['linux'],
    requires: ['collaborator'],
    run: (ctx) => run(ctx, kitFor(ctx)),
  };
}

async function run(ctx: RunContext, kit: Kit): Promise<ScenarioOutcome> {
  const c = new Check();
  const who = collaboratorOf(ctx, kit);
  const gh = kit.github;
  const { peer } = kit.sandbox;

  const before = await readSettings(gh, peer);
  const refs = await repoRefs(gh, peer);
  const owner = await readOwner(kit);
  const was = before.labels.find((l) => l.name === LABEL);
  if (!was) return precondition(`${peer} has no label ${LABEL} before the collaborator's init, so whether init leaves a missing label alone cannot be seen`);
  const restoreRequest = () => restoreLabel(gh, peer, was);

  // Only for a scenario that is cut off: the restore below reports a failure, this one cannot.
  ctx.defer(restoreRequest);
  try {
    await gh.rest('DELETE', `/repos/${peer}/labels/${LABEL}`, undefined, [404], { repeatable: true });
    const labels = await readLabels(gh, peer);
    if (labels.some((l) => l.name === LABEL)) throw new Error(`${peer}: the label ${LABEL} is still listed after it was deleted`);

    const command = `gh nibfin init --yes as ${who.peer.login}`;
    const { result, changes } = await initWrites(gh, peer, refs, () => asPeer(who, () => who.kit.ghNibfin(['init', '--yes'])));
    const slug = judgeInit(c, command, result);
    await c.part('R5.87', async () => {
      const changed = [...settingsChanges({ ...before, labels }, await readSettings(gh, peer)), ...changes];
      c.that(!changed.length, 'R5.87', `${command} ${changed.join('; ')} on ${peer}; without admin it only registers the Repository`);
    });

    const recorded = who.facts.commands?.find((x) => x.args[0] === 'init' && x.args.includes(peer));
    if (recorded) judgeInit(c, `gh nibfin ${recorded.args.join(' ')} as ${who.peer.login} in the collaborator step`, recorded);
    else c.fail('R5.87', `the collaborator step recorded no init on ${peer}`);

    if (slug !== undefined) await c.part('R5.57', () => requireOwnApp(who, slug));
    await c.part('R5.57', async () =>
      judgeRegistration(c, peer, await asPeer(who, () => readRegistration(who.kit.ghNibfin, peer)), who.peer.id, PEER_PROFILE),
    );

    await c.part('R5.75', async () => {
      const [login, id] = [await ctx.ownerLogin(), await ctx.ownerId()];
      const [ownerStatus, peerStatus, ownerService, peerService] = await Promise.all([
        readHostStatus(kit.ghNibfin),
        asPeer(who, () => readHostStatus(who.kit.ghNibfin)),
        serviceState(kit, id),
        asPeer(who, () => serviceState(who.host, who.peer.id)),
      ]);
      judgeHost(c, { login, id, status: ownerStatus, service: ownerService });
      judgeHost(c, { login: who.peer.login, id: who.peer.id, profile: PEER_PROFILE, status: peerStatus, service: peerService });
    });
    await c.part('R5.75', async () => void (await requireOwnerUnchanged(kit, owner.state, "the collaborator's init")));
  } catch (error) {
    c.fail('run state', message(error));
  } finally {
    await restore(c, `restoring the label ${LABEL} of ${peer}`, restoreRequest);
  }
  return redactedOutcome(
    c,
    kit,
    `the collaborator's init left every setting of ${peer} as it was, the missing label ${LABEL} included, opened no pull request and printed the install link of its own App; the private sandbox is registered with its own Worker; its nibfin-host and the Owner's are connected at the same time, each to its own account's Worker, and the Owner's is unchanged`,
  );
}
