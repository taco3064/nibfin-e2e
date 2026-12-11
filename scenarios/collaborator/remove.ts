// The collaborator's `station remove` ends only its own station (Proposal R5.61, R5.75). It runs
// last of the collaborator scenarios and leaves that host removed, which the teardown of the
// `collaborator` step accepts.
import { PEER_RUNNER_COUNT } from '../../src/host/config.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { readOwner, requireOwnerUnchanged } from '../../src/host/peer.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, precondition } from '../lib/check.ts';
import { commandOutput, downProblem, errorLine, hostText, listsRepo, readHostStatus, slotTotal, workerOfOwner } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { slotsToClaude } from '../lib/runner-env.ts';
import { waitForIdleRunners } from '../lib/runners.ts';
import { asPeer, collaboratorOf, redactedOutcome } from './support.ts';

/** The branches with their commits, so a moved, added or removed one shows. */
const refsOf = async (gh: GitHub, repo: string): Promise<string[]> =>
  (await gh.list<{ name: string; commit?: { sha?: string } }>(`/repos/${repo}/branches`)).map(
    (b) => `${b.name} ${b.commit?.sha ?? 'without a commit'}`,
  );

/**
 * The repositories of `repos` the Owner's registration with the staging Worker does not list; a list that
 * could not be read throws. The Worker is shared, so the Owner's installation entry is the one read.
 */
export function unregistered(status: HostStatus, repos: string[], owner: string): string[] {
  const worker = workerOfOwner(status, owner);
  if (!worker) throw new Error(`gh nibfin status --json lists no Nibfin Worker of ${owner}, the Owner's installation`);
  if (worker.reposError) throw new Error(`the repositories registered with ${worker.url} could not be read: ${errorLine(worker.reposError)}`);
  return repos.filter((repo) => !listsRepo(worker, repo));
}

/**
 * Why a status does not say which slots nibfin-host has and whether its service runs, or undefined
 * when it does. Such a status lists no slot and may name no service, which looks like a finished
 * removal. A removed host keeps its settings and is reported without an error.
 */
function unknownHost(status: HostStatus): string | undefined {
  const h = status.nibfinHost;
  const e = h?.error ?? status.hostError;
  if (e) return errorLine(e);
  if (!h) return status.host === 'absent' ? undefined : `status reports no nibfin-host and the host as ${status.host}`;
  if (h.installed === null) return 'status does not know whether it is installed';
  // Status says `unknown` when systemctl gave no state.
  if (h.service === 'unknown' || (h.installed && !h.service)) return 'the state of its service is not known';
  return undefined;
}

/** Judges the command and what it left of the collaborator's own nibfin-host. */
export function judgeRemoval(c: Check, command: string, r: ExecResult, after: HostStatus): void {
  c.that(r.code === 0, 'R5.61', `${command} exited ${r.code}: ${commandOutput(r)}`);
  const h = after.nibfinHost;
  const unknown = unknownHost(after);
  if (unknown !== undefined)
    c.fail('R5.61', `the collaborator's nibfin-host could not be read with gh nibfin status --json after ${command}: ${unknown}; ${hostText(after)}`);
  else
    c.that(
      slotTotal(after) === 0 && h?.service !== 'active',
      'R5.61',
      `after ${command} the collaborator's nibfin-host must have no slot and not run; ${hostText(after)}`,
    );
}

export function collaboratorRemove(kitFor: KitFor): Scenario {
  return {
    id: 'collaborator-remove',
    rules: ['R5.61', 'R5.75'],
    platforms: ['linux'],
    requires: ['collaborator'],
    run: (ctx) => run(ctx, kitFor(ctx)),
  };
}

async function run(ctx: RunContext, kit: Kit): Promise<ScenarioOutcome> {
  const c = new Check();
  const who = collaboratorOf(ctx, kit);
  const { peer } = kit.sandbox;

  const owner = await readOwner(kit);
  const down = downProblem(owner.status);
  if (down !== undefined) return precondition(`the Owner's nibfin-host does not serve before the collaborator's removal: ${down}; ${hostText(owner.status)}`);
  const ownerLogin = await ctx.ownerLogin();
  const missing = unregistered(owner.status, [peer], ownerLogin);
  if (missing.length) return precondition(`the Owner's Worker does not list ${missing.join(' and ')} before the collaborator's removal`);
  const refs = await refsOf(kit.github, peer);
  // `station remove` waits without a limit for running work, so nothing may run.
  try {
    await asPeer(who, () => waitForIdleRunners(who.host, PEER_RUNNER_COUNT));
  } catch (error) {
    if (kit.signal.aborted) throw error;
    return precondition(message(error));
  }

  const command = `gh nibfin station remove claude --yes as ${who.peer.login}`;
  await asPeer(who, () => slotsToClaude(who.host));
  const result = await asPeer(who, () => who.kit.ghNibfin(['station', 'remove', 'claude', '--yes']));
  await c.part('R5.61', async () => judgeRemoval(c, command, result, await asPeer(who, () => readHostStatus(who.kit.ghNibfin))));

  await c.part('R5.75', async () => {
    const status = await requireOwnerUnchanged(kit, owner.state, "the collaborator's station remove");
    const now = downProblem(status);
    c.that(now === undefined, 'R5.75', `the Owner's nibfin-host no longer serves after ${command}: ${now}; ${hostText(status)}`);
  });
  await c.part('R5.61', async () => {
    const gone = unregistered(await readHostStatus(kit.ghNibfin), [peer], ownerLogin);
    c.that(!gone.length, 'R5.61', `after ${command} the Owner's Worker no longer lists ${gone.join(' and ')}`);
  });
  await c.part('R5.61', async () => {
    const now = await refsOf(kit.github, peer);
    const changed = [...refs.filter((r) => !now.includes(r)).map((r) => `lost ${r}`), ...now.filter((r) => !refs.includes(r)).map((r) => `gained ${r}`)];
    c.that(!changed.length, 'R5.61', `${command} changed the branches of ${peer}: ${changed.join(', ')}`);
  });
  return redactedOutcome(
    c,
    kit,
    `the collaborator's station remove left its own station without a slot and stopped; the Owner's station is unchanged and connected, the Owner's registration with the staging Worker still lists the private sandbox, and the branches of ${peer} are the same`,
  );
}
