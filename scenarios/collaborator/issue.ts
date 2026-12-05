// An Issue whose first Assignee is the collaborator (Proposal R5.57–R5.60, R5.62): which Worker and
// host shape it, who writes on it, and what the Owner's side shows of it.
//
// What this cannot show: that no credential is shared anywhere (only who writes, which Worker and
// host are used, and that the collaborator's outputs and the Job's log hold no known secret), and that
// the collaborator signed in to a real AI CLI (only that the Job uses the collaborator's own login
// volume; sandbox slots run on `scripted`, Proposal R8.27).
import { PEER_PROFILE, PEER_USER, SCRIPTED_VOLUME } from '../../src/host/config.ts';
import { mainHead } from '../../src/host/sandbox.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { markerOf } from '../lib/analysis.ts';
import { Check, message, precondition } from '../lib/check.ts';
import { excerpt, freeOfSecrets } from '../lib/checks.ts';
import { LIGHT_STAGES, containerHistory, watchJobContainers } from '../lib/containers.ts';
import type { JobContainer, Projection } from '../lib/containers.ts';
import { addLabel, comments } from '../lib/fixture.ts';
import type { Comment } from '../lib/fixture.ts';
import { removeLabel } from '../lib/github.ts';
import { hostText, jobListProblem, parseHostStatus, readHostStatus, sameUrl, workerRecords } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { approveApp, installationId } from '../lib/installation.ts';
import { describeJob, readHostLog, readIssueJobs, workerFor } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { readCommit } from '../lib/single.ts';
import type { CommitRead } from '../lib/single.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';
import { isOwnWorkerUrl } from '../lib/worker-gist.ts';
import { INTERVAL_MS, asPeer, awaitIssue, botOf, collaboratorOf, jobsOn, openForCollaborator, redactedOutcome, ownApp, refuseHeld, restore, startQuiet, workEnder } from './support.ts';
import type { Collaborator } from './support.ts';

/** Where a Job container has the CLI's home (nibfin-core docs, the Job container). */
const CLI_HOME = '/nibfin/home';

const isAgent = (stage: string | undefined) => !LIGHT_STAGES.includes(stage ?? '');
const describeContainer = (x: JobContainer) =>
  `${x.stage ?? 'no stage'} container ${x.container.slice(0, 12)} (job ${x.job ?? 'unknown'})`;

/**
 * The container of the Shape: the last `shape` container that is not one of `consent`, the containers
 * that had started when the Issue showed the consent `pause`. That first job only asks the Assignee to
 * start (Proposal R4.26) and shapes nothing.
 */
export function shapeContainer(history: JobContainer[], consent: ReadonlySet<string>): JobContainer | undefined {
  return history
    .filter((x) => x.stage === 'shape' && !consent.has(x.container))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    .at(-1);
}

/** Judges which Worker and host ran the Shape: the collaborator's, and no agent stage on the Owner's. */
export function judgeRun(
  c: Check,
  issue: string,
  shape: JobContainer | undefined,
  jobs: IssueJob[],
  ownerContainers: JobContainer[],
): void {
  if (!shape) c.fail('R5.58', `no Shape container of ${issue} ran in the Podman of ${PEER_USER}, besides a consent job`);
  else {
    const job = jobs.find((j) => j.state === 'done' && j.stage === 'shape' && j.id !== undefined && j.id === shape.job);
    c.that(
      job?.result === 'success',
      'R5.58',
      `the collaborator's Worker must have a shape record of ${issue} with the result success for the ${describeContainer(shape)}; its jobs: ${jobs.map(describeJob).join('; ') || 'none'}`,
    );
  }
  const agents = ownerContainers.filter((x) => isAgent(x.stage));
  c.that(!agents.length, 'R5.58', `the Owner's Podman ran ${agents.map(describeContainer).join(', ')} of ${issue}, whose first Assignee is the collaborator`);
}

/** Judges that Nibfin wrote on the Issue, and only as the collaborator's App. */
export function judgeComments(c: Check, issue: string, slug: string, all: Comment[], secrets: string[]): void {
  const own = all.filter((x) => markerOf(x.body));
  c.that(own.length > 0, 'R5.57', `Nibfin wrote no comment on ${issue}; it has ${all.length} comment(s)`);
  const others = own.filter((x) => x.user?.login !== botOf(slug));
  c.that(
    !others.length,
    'R5.57, R5.59',
    `Nibfin comments on ${issue} must be by ${botOf(slug)}, but there are ${others.map((x) => `${markerOf(x.body)} by ${x.user?.login ?? 'nobody'}: ${excerpt(x.body, 300, secrets)}`).join('; ')}`,
  );
}

/** Judges that the collaborator's host uses its own Worker, which is none of the Owner's. */
export function judgeWorker(c: Check, id: number, url: string | undefined, owner: HostStatus): void {
  c.that(
    isOwnWorkerUrl(url ?? '', id, PEER_PROFILE),
    'R5.59',
    `the collaborator's nibfin-host uses the Worker ${url ?? 'none'}, expected its own https://nibfin-${id}-${PEER_PROFILE}.<subdomain>.workers.dev`,
  );
  c.that(
    url === undefined || !owner.workers.some((w) => sameUrl(w.url, url)),
    'R5.59',
    `the collaborator's nibfin-host uses the Worker ${url}, which the Owner's status lists as one of the Owner's`,
  );
}

/** Judges that no known secret value is in a text; the values are compared in memory and never printed. */
export function judgeSecrets(c: Check, texts: { command: string; text: string }[], secrets: string[]): void {
  const leaking = [...new Set(texts.filter((x) => !freeOfSecrets(x.text, secrets)).map((x) => x.command))];
  c.that(!leaking.length, 'R5.59', `a secret value of the harness is in the output of ${leaking.join(', ')} (value not shown)`);
}

/** What the Owner's side could show of the collaborator's work. */
export interface OwnerView {
  /** The status output as printed. */
  raw: string;
  status: HostStatus;
  owner: string;
}

/**
 * Judges that the Owner's status has nothing of the collaborator's: no agent stage of the Issue, none
 * of the collaborator's job ids and not its Worker. The Owner's own Worker may have run a light stage
 * for an event that names no Assignee. A status that is not complete throws, so it never counts as
 * having nothing.
 */
export function judgeOwnerView(
  c: Check,
  { raw, status, owner }: OwnerView,
  repo: string,
  n: number,
  theirs: { jobs: string[]; worker?: string },
): void {
  workerFor(status, owner);
  const records = status.workers.flatMap((w) => workerRecords(status, w));
  const problem = jobListProblem(status);
  if (problem !== undefined) throw new Error(`the jobs of the Owner's nibfin-host could not be read from gh nibfin status --json: ${problem}`);
  const stages = [
    ...records.filter((r) => r.repo === repo && r.issue === n && isAgent(r.stage)).map((r) => `a ${r.stage} record (${r.startedAt}, ${r.result})`),
    ...jobsOn(status, repo, n).filter((j) => isAgent(j.stage)).map((j) => `the ${j.stage} job ${j.id} (${j.state})`),
  ];
  c.that(!stages.length, 'R5.60', `the Owner's status has ${stages.join(', ')} of ${repo}#${n}, which the collaborator's Worker runs`);
  const ids = theirs.jobs.filter((id) => raw.includes(id));
  c.that(!ids.length, 'R5.60', `the Owner's status names the collaborator's job ${ids.join(', ')}`);
  const worker = theirs.worker?.replace(/\/$/, '');
  c.that(worker === undefined || !raw.includes(worker), 'R5.60', `the Owner's status names the collaborator's Worker ${worker}`);
}

/** Judges that the Job ran the sandbox's code with the collaborator's own login volume. */
export function judgeLogin(
  c: Check,
  issue: string,
  home: string,
  projection: Projection | undefined,
  commit: CommitRead | undefined,
  main: string | undefined,
): void {
  if (!projection) c.fail('R5.62', `the mounts of the Shape container of ${issue} were not read: it was gone, or podman events ended`);
  else {
    const mount = projection.mounts.find((m) => m.destination === CLI_HOME);
    c.that(
      mount?.name === SCRIPTED_VOLUME && mount.source.startsWith(`${home}/`),
      'R5.62',
      `the Shape container of ${issue} must mount the volume ${SCRIPTED_VOLUME} of ${PEER_USER} (below ${home}) at ${CLI_HOME}, but has ${mount ? `${mount.name ?? 'no volume'} from ${mount.source}` : 'no mount there'}`,
    );
  }
  c.that(
    commit?.commit !== undefined && commit.commit === main,
    'R5.62',
    commit?.commit === undefined
      ? `the commit the Shape of ${issue} worked on is not known: ${commit?.error ?? 'its container was not seen on podman events'}`
      : `the Shape of ${issue} worked on ${commit.commit}, expected main of the sandbox, ${main ?? 'which was not read'}`,
  );
}

export function collaboratorIssue(kitFor: KitFor): Scenario {
  return {
    id: 'collaborator-issue',
    rules: ['R5.57', 'R5.58', 'R5.59', 'R5.60', 'R5.62'],
    platforms: ['linux'],
    requires: ['collaborator'],
    run: (ctx) => run(ctx, kitFor(ctx)),
  };
}

/**
 * Installs the App again where an earlier run may have stopped with it removed. Returns why that
 * failed: the App may well be installed, so it only matters when the Issue is then not picked up.
 */
async function repairInstallation(kit: Kit): Promise<string | undefined> {
  try {
    const id = installationId(kit.env);
    if (id !== undefined) await approveApp(kit.github, id, kit.sandbox.peer);
    return undefined;
  } catch (error) {
    return message(error);
  }
}

/** The container history of the Issue in one account's Podman. */
const historyOf = async (kit: Kit, n: number, since: number): Promise<JobContainer[]> =>
  (await containerHistory(kit.exec, kit.sandbox.peer, since)).filter((x) => x.issue === n);

/**
 * Follows the Issue to its published Shape: the collaborator removes the consent `pause` when there is
 * one, and `pause` is added as soon as `shaped` shows, so no later stage follows (Proposal R4.12).
 * Returns the containers that had started when the consent `pause` showed.
 */
async function shapeIssue(kit: Kit, who: Collaborator, n: number, since: number): Promise<Set<string>> {
  const repo = kit.sandbox.peer;
  const first = await awaitIssue(kit, who, n, `the collaborator's Worker to ask for consent on or shape ${repo}#${n}`, async (i) =>
    i.labels.includes('shaped') ? 'shaped' : i.labels.includes('pause') ? 'pause' : undefined,
  );
  let consent = new Set<string>();
  if (first === 'pause') {
    consent = new Set((await asPeer(who, () => historyOf(who.kit, n, since))).map((x) => x.container));
    await asPeer(who, () => removeLabel(who.peer.github, repo, n, 'pause'));
    await awaitIssue(kit, who, n, `the Shape of ${repo}#${n} to be published (shaped)`, async (i) =>
      i.labels.includes('shaped') ? true : undefined,
    );
  }
  await addLabel(kit, repo, n, 'pause');
  return consent;
}

/** Waits until the collaborator's host has finished every job of the Issue; returns the status that shows it. */
async function awaitFinished(kit: Kit, who: Collaborator, n: number): Promise<HostStatus> {
  const repo = kit.sandbox.peer;
  let last: string | undefined;
  try {
    return await remoteWait(kit, `the collaborator's nibfin-host to finish the jobs of ${repo}#${n}`, DEADLINE.jobLog, INTERVAL_MS, async () => {
      const status = await readHostStatus(who.kit.ghNibfin);
      last = hostText(status);
      refuseHeld(status, repo, n);
      return jobListProblem(status) === undefined && !jobsOn(status, repo, n).length ? status : undefined;
    });
  } catch (error) {
    if (kit.signal.aborted || last === undefined) throw error;
    throw new Error(`${message(error)}; last read: ${last}`, { cause: error });
  }
}

async function run(ctx: RunContext, kit: Kit): Promise<ScenarioOutcome> {
  const c = new Check();
  const who = collaboratorOf(ctx, kit);
  const repo = kit.sandbox.peer;
  const secrets = kit.secrets();

  const unrepaired = await repairInstallation(kit);
  let slug: string;
  let main: string | undefined;
  try {
    slug = await ownApp(who);
    await startQuiet(kit, who);
    main = (await mainHead(kit.github, repo))?.commit;
  } catch (error) {
    if (kit.signal.aborted) throw error;
    return precondition(message(error));
  }

  const commits = new Map<string, Promise<CommitRead>>();
  let watch: ReturnType<typeof watchJobContainers> | undefined;
  const endWork = workEnder(ctx, who);
  try {
    // A minute earlier, so no start is lost to a clock that differs a little.
    const since = kit.now() - 60_000;
    const n = await openForCollaborator(kit, who, 'Nibfin e2e: an Issue of the collaborator');
    const issue = `${repo}#${n}`;
    watch = watchJobContainers(who.kit, repo, n, (e) => {
      // Not awaited, so the next event is not held back; it never rejects.
      if (e.labels.stage === 'shape') commits.set(e.id, readCommit(who.kit, e.id));
    });

    let consent: Set<string>;
    try {
      consent = await shapeIssue(kit, who, n, since);
    } catch (error) {
      const note = unrepaired === undefined ? '' : `; note: the App may not be installed on ${repo}: ${unrepaired}`;
      throw new Error(`R5.58: ${message(error)}${note}`, { cause: error });
    }
    const status = await asPeer(who, () => awaitFinished(kit, who, n));
    const worker = status.nibfinHost?.worker;

    const history = await asPeer(who, () => historyOf(who.kit, n, since));
    const shape = shapeContainer(history, consent);
    const ids = new Set(history.map((x) => x.job).filter((x) => x !== undefined));

    await c.part('R5.58', async () => {
      const { jobs } = await asPeer(who, () => readIssueJobs(who.kit, [repo], since, who.peer.login));
      const mine = jobs.filter((j) => j.repo === repo && j.issue === n);
      for (const j of mine) if (j.id !== undefined) ids.add(j.id);
      judgeRun(c, issue, shape, mine, await historyOf(kit, n, since));
    });
    await c.part('R5.57, R5.59', async () => judgeComments(c, issue, slug, await comments(kit, repo, n), secrets));

    let view: OwnerView | undefined;
    await c.part('R5.59, R5.60', async () => {
      let raw = '';
      await readHostStatus(async (args) => {
        const r = await kit.ghNibfin(args);
        raw = r.stdout;
        return r;
      });
      view = { raw, status: parseHostStatus(raw), owner: await ctx.ownerLogin() };
    });
    if (view) {
      const seen = view;
      judgeWorker(c, who.peer.id, worker, seen.status);
      await c.part('R5.60', async () => judgeOwnerView(c, seen, repo, n, { jobs: [...ids], worker }));
    }
    await c.part('R5.59', async () => {
      const texts = [
        ...who.outputs,
        ...(who.facts.commands ?? []).map((x) => ({ command: `gh nibfin ${x.args.join(' ')} (collaborator step)`, text: `${x.stdout}\n${x.stderr}` })),
      ];
      const id = shape?.job;
      if (id !== undefined) texts.push({ command: `the host log of job ${id}`, text: await asPeer(who, () => readHostLog(who.host, id)) });
      judgeSecrets(c, texts, secrets);
    });
    if (shape) judgeLogin(c, issue, who.peer.home, watch.projections.get(shape.container), await commits.get(shape.container), main);
  } catch (error) {
    c.fail('run state', message(error));
  } finally {
    watch?.stop();
    await restore(c, `closing the fixture Issue of ${repo} and ending its containers`, endWork);
  }
  return redactedOutcome(
    c,
    kit,
    `an Issue whose first Assignee is the collaborator was shaped by its own Worker in the Podman of ${PEER_USER}, on main of ${repo} and with its own login volume; only its own App wrote on it; the Owner's Podman ran no agent stage of it, and the Owner's status shows none of the collaborator's jobs; no known secret value is in the collaborator's outputs or the Job's log (that no credential is shared anywhere, and a real AI login, are not shown)`,
  );
}
