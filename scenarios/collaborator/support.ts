// What the collaborator scenarios share: the collaborator's side of the machine, the App its `init`
// names, a fixture Issue assigned to it, and the waits on that Issue.
import type { PeerFacts, PeerHandle } from '../../src/host/peer.ts';
import { PEER_RUNNER_COUNT, PEER_USER } from '../../src/host/config.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { Outcome, RunContext } from '../../src/types.ts';
import { message } from '../lib/check.ts';
import type { Check } from '../lib/check.ts';
import { redact } from '../lib/checks.ts';
import { TASK_BODY } from '../lib/files.ts';
import { issueState, openFixture, quiesceSandbox } from '../lib/fixture.ts';
import { hostText, readHostStatus } from '../lib/host-status.ts';
import type { HostJob, HostStatus } from '../lib/host-status.ts';
import type { Kit } from '../lib/kit.ts';
import { requireProvider } from '../lib/runner-env.ts';
import { waitForIdleRunners } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { withScript } from '../lib/script.ts';
import { remoteWait } from '../lib/waits.ts';

const MIN = 60_000;

/** How long the collaborator's Worker may take to act on an Issue: the consent comment, or the published Shape. */
export const PICKUP_MS = 20 * MIN;
/** How often an Issue and the collaborator's host are read again. */
export const INTERVAL_MS = 10_000;

/** One account's side of the shared machine. */
export interface Collaborator {
  peer: PeerHandle;
  /** Its nibfin-host for the Runner helpers and the host log. */
  host: RunnerHost;
  /** The scenario's kit whose commands run as the collaborator; GitHub stays the Owner's. */
  kit: Kit;
  /** What the `collaborator` step ran as the collaborator. */
  facts: PeerFacts;
  /** The output of every `gh nibfin` command run through `host` and `kit`, with the command. */
  outputs: { command: string; text: string }[];
}

export function collaboratorOf(ctx: RunContext, kit: Kit): Collaborator {
  const peer = ctx.peer();
  const outputs: Collaborator['outputs'] = [];
  const recorded = (run: Kit['ghNibfin']): Kit['ghNibfin'] => async (args) => {
    const r = await run(args);
    outputs.push({ command: `gh nibfin ${args.join(' ')}`, text: `${r.stdout}\n${r.stderr}` });
    return r;
  };
  const host = peer.runnerHost(kit);
  const own = peer.kit(kit);
  return {
    peer,
    host: { ...host, ghNibfin: recorded(host.ghNibfin) },
    kit: { ...own, ghNibfin: recorded(own.ghNibfin) },
    facts: (ctx.facts('collaborator') ?? {}) as PeerFacts,
    outputs,
  };
}

/** Runs a read or command of the collaborator; a failure names the account (Proposal R1.14). */
export async function asPeer<T>(who: Collaborator, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw new Error(`as ${who.peer.login} (${PEER_USER}): ${message(error)}`, { cause: error });
  }
}

/** The result of the checks, with no secret value in its reason. */
export function redactedOutcome(c: Check, kit: Kit, passed: string): Outcome {
  const { status, reason } = c.outcome(passed);
  return { status, reason: redact(reason, kit.secrets()) };
}

/** Puts shared state back. A failure is a problem of the scenario, beside every problem found before it. */
export async function restore(c: Check, what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    c.fail('run state', `${what} failed: ${message(error)}`);
  }
}

/** The slugs of the Apps whose install link a text has, each once. */
export function installSlugs(text: string): string[] {
  const links = text.matchAll(/https:\/\/github\.com\/apps\/([a-z0-9][a-z0-9_-]*)\/installations\/new(?![\w/-])/gi);
  return [...new Set([...links].map((m) => m[1] as string))];
}

/**
 * Requires GitHub to name the collaborator as the owner of the App. Its own account reads the App,
 * so an App that is not public is readable too.
 */
export async function requireOwnApp(who: Collaborator, slug: string): Promise<void> {
  const path = `/apps/${slug}`;
  const { data } = await asPeer(who, () =>
    who.peer.github.rest<{ owner?: { id?: unknown; login?: unknown } | null }>('GET', path),
  );
  if (data.owner?.id !== who.peer.id)
    throw new Error(
      `GitHub GET ${path} names ${String(data.owner?.login ?? 'no owner')} (id ${String(data.owner?.id ?? 'none')}) as the App's owner, expected ${who.peer.login} (id ${who.peer.id})`,
    );
}

/** The collaborator's App, from the install link its `init` printed during the `collaborator` step. */
export async function ownApp(who: Collaborator): Promise<string> {
  const inits = (who.facts.commands ?? []).filter((x) => x.args[0] === 'init');
  const slugs = installSlugs(inits.map((x) => `${x.stdout}\n${x.stderr}`).join('\n'));
  const [slug] = slugs;
  if (slug === undefined || slugs.length > 1)
    throw new Error(
      `the collaborator's App is not known: its init commands in the collaborator step printed ${slugs.length ? `install links of ${slugs.join(', ')}` : 'no App install link'}, expected one App`,
    );
  await requireOwnApp(who, slug);
  return slug;
}

/** The GitHub login an App writes with. */
export const botOf = (slug: string): string => `${slug}[bot]`;

/**
 * Ends the work both accounts left on the execution sandbox, and requires the collaborator's one slot
 * to be idle and on `scripted` (Proposal R8.27).
 */
export async function startQuiet(kit: Kit, who: Collaborator): Promise<void> {
  const repo = kit.sandbox.execution;
  await quiesceSandbox(kit, repo);
  await asPeer(who, async () => {
    await quiesceSandbox(who.kit, repo);
    await waitForIdleRunners(who.host, PEER_RUNNER_COUNT);
    await requireProvider(who.host, 'scripted', PEER_RUNNER_COUNT);
  });
}

/**
 * Returns what ends a scenario's work: it closes the sandbox's Issues with the Owner's access and ends
 * the collaborator's Job containers; once it succeeded, a repeat does nothing. It is also registered
 * as the fallback of a scenario that is cut off, so call this before the fixture Issue is opened.
 */
export function workEnder(ctx: RunContext, who: Collaborator): () => Promise<void> {
  let ended = false;
  const end = async () => {
    if (ended) return;
    await asPeer(who, () => quiesceSandbox(who.kit, who.kit.sandbox.execution));
    ended = true;
  };
  ctx.defer(end);
  return end;
}

export interface IssueRead {
  state: string;
  labels: string[];
  assignees: string[];
}

export async function readIssue(gh: GitHub, repo: string, n: number): Promise<IssueRead> {
  const { data } = await gh.rest<{ state: string; labels: { name: string }[]; assignees?: { login: string }[] }>(
    'GET',
    `/repos/${repo}/issues/${n}`,
  );
  return { state: data.state, labels: data.labels.map((l) => l.name), assignees: (data.assignees ?? []).map((a) => a.login) };
}

/**
 * Opens a fixture Issue whose only Assignee is the collaborator. Its Shape takes a minute, so the
 * container can be read while it runs. GitHub drops an Assignee without access silently, so the
 * Assignee is read back.
 */
export async function openForCollaborator(kit: Kit, who: Collaborator, title: string): Promise<number> {
  const repo = kit.sandbox.execution;
  const body = withScript(TASK_BODY, { 'shape-author': { delay: 60 } });
  const n = await openFixture(kit, repo, title, body, who.peer.login);
  const { assignees } = await readIssue(kit.github, repo, n);
  if (assignees.length !== 1 || assignees[0] !== who.peer.login)
    throw new Error(`${repo}#${n} reads back the Assignees [${assignees.join(', ')}], expected only ${who.peer.login}`);
  return n;
}

/** The jobs of the Issue nibfin-host runs or holds. */
export const jobsOn = (status: HostStatus, repo: string, n: number): HostJob[] =>
  (status.nibfinHost?.jobs ?? []).filter((j) => j.repo === repo && j.issue === n);

/** Throws when the collaborator's nibfin-host holds a job of the Issue: it goes no further by itself. */
export function refuseHeld(status: HostStatus, repo: string, n: number): void {
  const held = jobsOn(status, repo, n).find((j) => j.state === 'held');
  if (held)
    throw new Error(`the collaborator's nibfin-host holds the ${held.stage} job ${held.id} of ${repo}#${n} with ${held.code ?? 'no code'}`);
}

/**
 * Re-reads the Issue until `until` gives a value. A closed Issue, `pending` and a job the
 * collaborator's host holds end the wait at once. Every failure names the Issue's labels, its latest
 * comment and the host as last read.
 */
export async function awaitIssue<T>(
  kit: Kit,
  who: Collaborator,
  n: number,
  what: string,
  until: (issue: IssueRead) => Promise<T | undefined>,
): Promise<T> {
  const repo = kit.sandbox.execution;
  let host = 'the host of the collaborator was not read';
  try {
    return await remoteWait(kit, what, PICKUP_MS, INTERVAL_MS, async () => {
      const issue = await readIssue(kit.github, repo, n);
      const got = await until(issue);
      if (got !== undefined) return got;
      if (issue.state !== 'open') throw new Error(`${repo}#${n} is ${issue.state} while waiting for ${what}`);
      if (issue.labels.includes('pending')) throw new Error(`${repo}#${n} has pending while waiting for ${what}`);
      const status = await asPeer(who, () => readHostStatus(who.kit.ghNibfin));
      host = hostText(status);
      refuseHeld(status, repo, n);
      return undefined;
    });
  } catch (error) {
    if (kit.signal.aborted) throw error;
    throw new Error(`${message(error)}; ${await issueState(kit, repo, n)}; ${host}`, { cause: error });
  }
}
