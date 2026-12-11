// The admin's installation of the staging App is the approval of the collaborator's Repository (Proposal
// R5.57, R5.61) and the limit of what it can write (R5.59): while the sandbox is removed from the installation, an Issue assigned to
// the collaborator must get nothing. The same Issue must be picked up once the sandbox is back, which
// shows that the silence came from the withdrawal. In between, the collaborator's `init` on the
// withdrawn sandbox must stop and name the install link (R5.87).
//
// What this cannot show: that the App cannot write to any repository at all outside its installation.
// It looks at one sandbox, before and after, and at the comments and labels Nibfin would write there.
import { STAGING_APP_SLUG } from '../../src/host/config.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { throwIfAborted } from '../../src/abort.ts';
import { markerOf } from '../lib/analysis.ts';
import { Check, message, precondition } from '../lib/check.ts';
import { excerpt } from '../lib/checks.ts';
import { containerHistory } from '../lib/containers.ts';
import type { JobContainer } from '../lib/containers.ts';
import { addLabel, comments } from '../lib/fixture.ts';
import type { Comment } from '../lib/fixture.ts';
import { removeLabel, repoRefs } from '../lib/github.ts';
import { commandOutput } from '../lib/host-status.ts';
import { initWrites } from '../lib/init.ts';
import { approveApp, withdrawApp } from '../lib/installation.ts';
import { describeJob, readIssueJobs } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { readSettings, settingsChanges } from './register.ts';
import { asPeer, awaitIssue, botOf, collaboratorOf, openForCollaborator, redactedOutcome, ownerInstallation, readIssue, restore, startQuiet, workEnder } from './support.ts';
import type { Collaborator } from './support.ts';

/** How long nothing may happen on the Issue while the App is not installed. */
export const QUIET_MS = 5 * 60_000;
const QUIET_INTERVAL_MS = 15_000;

/** What Nibfin did on the Issue, each thing once by its key, as text. */
export interface Activity {
  /** Comments and labels: writes to a repository where the App is not installed. */
  writes: Map<string, string>;
  /** The collaborator's jobs, job records and containers. */
  runs: Map<string, string>;
}

/** What a read of the Issue or of the collaborator's side gave; a source it did not read is absent. */
export interface QuietRead {
  labels?: string[];
  comments?: Comment[];
  jobs?: IssueJob[];
  containers?: JobContainer[];
}

/** Whether a comment is Nibfin's: it has Nibfin's marker, or the staging App wrote it. */
const byNibfin = (slug: string) => (x: Comment) => markerOf(x.body) !== undefined || x.user?.login === botOf(slug);

/** Adds what one read shows. The fixture was filed with `scope` only, so any other label was added. */
export function collect(seen: Activity, read: QuietRead, slug: string, secrets: string[]): void {
  for (const l of read.labels ?? []) if (l !== 'scope') seen.writes.set(`label ${l}`, `the label ${l}`);
  for (const x of (read.comments ?? []).filter(byNibfin(slug)))
    seen.writes.set(`comment ${x.user?.login} ${x.body}`, `a comment by ${x.user?.login ?? 'nobody'}: ${excerpt(x.body, 500, secrets)}`);
  for (const j of read.jobs ?? []) seen.runs.set(`job ${j.id ?? `${j.stage} ${j.startedAt}`}`, describeJob(j));
  for (const x of read.containers ?? [])
    seen.runs.set(`container ${x.container}`, `the ${x.stage ?? 'unnamed'} container ${x.container.slice(0, 12)} of job ${x.job ?? 'unknown'}`);
}

/** Judges what happened on the Issue while the App was not installed. */
export function judgeQuiet(c: Check, issue: string, { writes, runs }: Activity): void {
  const while_ = `while the staging App was not installed on the sandbox, ${issue}`;
  c.that(!writes.size, 'R5.59, R5.61', `${while_} got ${[...writes.values()].join('; ')}`);
  c.that(!runs.size, 'R5.61', `${while_} still ran on the collaborator's host: ${[...runs.values()].join('; ')}`);
}

/**
 * Watches the Issue for the whole quiet time and adds everything that happened to `seen` as soon as it
 * is read, so the caller still has it when this throws. A source that cannot be read throws, after the
 * other sources of the same round were read.
 */
async function watchQuiet(kit: Kit, who: Collaborator, n: number, slug: string, since: number, seen: Activity): Promise<void> {
  const repo = kit.sandbox.peer;
  const secrets = kit.secrets();
  const end = kit.now() + QUIET_MS;
  for (;;) {
    throwIfAborted(kit.signal);
    let state = 'open';
    const sources: (() => Promise<QuietRead>)[] = [
      async () => {
        const issue = await readIssue(kit.github, repo, n);
        state = issue.state;
        return { labels: issue.labels };
      },
      async () => ({ comments: await comments(kit, repo, n) }),
      async () => {
        const { jobs } = await asPeer(who, () => readIssueJobs(who.kit, [repo], since, who.peer.login));
        return { jobs: jobs.filter((j) => j.repo === repo && j.issue === n) };
      },
      async () => {
        const containers = await asPeer(who, () => containerHistory(who.kit.exec, repo, since));
        return { containers: containers.filter((x) => x.issue === n) };
      },
    ];
    // A set, because reading the jobs reads the containers too, so one cause can fail both.
    const problems = new Set<string>();
    for (const source of sources) {
      try {
        collect(seen, await source(), slug, secrets);
      } catch (error) {
        problems.add(message(error));
      }
    }
    if (state !== 'open') problems.add(`${repo}#${n} is ${state} while the App is not installed, so its silence proves nothing`);
    if (problems.size) throw new Error([...problems].join('; '));
    if (kit.now() >= end) return;
    await kit.sleep(QUIET_INTERVAL_MS);
  }
}

/** The install link of the staging App, which a non-admin's `init` prints when the App is missing (Proposal R5.87). */
export const INSTALL_LINK = `https://github.com/apps/${STAGING_APP_SLUG}/installations/new`;

/**
 * Judges the collaborator's `init` on a Repository the App was removed from: it stops before any
 * write with `app_not_installed`, prints the one install link and asks an admin to install it.
 */
export function judgeWithdrawnInit(c: Check, command: string, r: ExecResult, changes: string[]): void {
  const out = commandOutput(r);
  c.that(r.code !== 0 && out.includes('app_not_installed'), 'R5.87', `${command} must exit non-zero with app_not_installed; it exited ${r.code}: ${out}`);
  const links = `${r.stdout}\n${r.stderr}`.split(INSTALL_LINK).length - 1;
  c.that(links === 1, 'R5.87', `${command} printed ${links} copies of ${INSTALL_LINK}, expected one: ${out}`);
  c.that(/ask an admin/i.test(out), 'R5.87', `${command} does not ask an admin to install the App: ${out}`);
  c.that(!changes.length, 'R5.87', `${command} ${changes.join('; ')} although the App is not installed`);
}

export function collaboratorWithdraw(kitFor: KitFor): Scenario {
  return {
    id: 'collaborator-withdraw',
    rules: ['R5.59', 'R5.61', 'R5.87'],
    platforms: ['linux'],
    requires: ['collaborator'],
    run: (ctx) => run(ctx, kitFor(ctx)),
  };
}

async function run(ctx: RunContext, kit: Kit): Promise<ScenarioOutcome> {
  const c = new Check();
  const who = collaboratorOf(ctx, kit);
  const repo = kit.sandbox.peer;

  const slug = STAGING_APP_SLUG;
  let installation: number;
  try {
    installation = await ownerInstallation(kit, await ctx.ownerLogin());
    await startQuiet(kit, who);
  } catch (error) {
    if (kit.signal.aborted) throw error;
    return precondition(message(error));
  }

  let installed = false;
  const approve = async () => {
    if (installed) return;
    await approveApp(kit.github, installation, repo);
    installed = true;
  };
  // Only for a scenario that is cut off: the approval below reports a failure, this one cannot.
  ctx.defer(approve);
  const endWork = workEnder(ctx, who);
  try {
    // The private sandbox may be the installation's only repository; a refused removal fails with its next step.
    await withdrawApp(kit.github, installation, repo);
    // A minute earlier, so no start is lost to a clock that differs a little.
    const since = kit.now() - 60_000;
    const n = await openForCollaborator(kit, who, 'Nibfin e2e: an Issue while the App is not installed');
    const issue = `${repo}#${n}`;
    const seen: Activity = { writes: new Map(), runs: new Map() };
    try {
      await watchQuiet(kit, who, n, slug, since, seen);
    } finally {
      // Also when the watch ended early: what it saw until then is judged beside the reason it ended.
      judgeQuiet(c, issue, seen);
    }

    // Still withdrawn: the collaborator's init must stop and name the install link, and write nothing.
    await c.part('R5.87', async () => {
      const command = `gh nibfin init -R ${repo} --yes as ${who.peer.login}`;
      const settings = await readSettings(kit.github, repo);
      const { result, changes } = await initWrites(kit.github, repo, await repoRefs(kit.github, repo), () =>
        asPeer(who, () => who.kit.ghNibfin(['init', '-R', repo, '--yes'])),
      );
      judgeWithdrawnInit(c, command, result, [...settingsChanges(settings, await readSettings(kit.github, repo)), ...changes]);
    });

    await approve();
    // A new event for the same Issue: the one of its opening is gone.
    await removeLabel(kit.github, repo, n, 'scope');
    await addLabel(kit, repo, n, 'scope');
    try {
      await awaitIssue(kit, who, n, `a comment by ${botOf(slug)} on ${issue} after the App was installed again`, async () =>
        (await comments(kit, repo, n)).some((x) => x.user?.login === botOf(slug)) ? true : undefined,
      );
    } catch (error) {
      throw new Error(
        `${issue} was not picked up after the App was installed again either, so the silence before proves nothing for R5.59 and R5.61: ${message(error)}`,
        { cause: error },
      );
    }
  } catch (error) {
    c.fail('run state', message(error));
  } finally {
    await restore(c, `installing the staging App on ${repo} again`, approve);
    await restore(c, `closing the fixture Issue of ${repo} and ending its containers`, endWork);
  }
  return redactedOutcome(
    c,
    kit,
    `while the admin had removed ${repo} from the installation of the staging App, an Issue assigned to the collaborator got no comment, label, job or container for ${QUIET_MS / 60_000} minutes, and the collaborator's init stopped with the install link and wrote nothing; after the App was installed again the same Issue was picked up (other repositories outside the installation are not shown)`,
  );
}
