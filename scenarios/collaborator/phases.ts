import { join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';
import type { PeerStat } from '../../src/host/peer.ts';
import type { RunContext } from '../../src/types.ts';
import { message as redacted } from '../lib/check.ts';
import { mainDigest } from '../lib/image.ts';
import { runnerCount } from '../lib/github.ts';
import { providerOf, restoreOwnerSlots } from '../lib/runner-env.ts';
import { runnerHostOf, runnerSlot } from '../lib/runners.ts';
import type { SlotGaps } from '../lib/runners.ts';
import { createProber } from './hook.ts';
import type { ProbeResult } from './hook.ts';
import { IMAGE_REFERENCE, parseRegistrationComment, peerImages, pinnedDigest } from './parse.ts';
import type { Compared, Job, PeerImages, RegistrationComment } from './parse.ts';
import {
  comments,
  deployKeys,
  hasLabel,
  jobs,
  message,
  realClock,
  registrations,
  requestIssues,
  runs,
  until,
} from './observe.ts';
import type { Clock, Comment, DeployKey, Issue, Registration, Run } from './observe.ts';

/** One collaborator `runner add` and what GitHub and the host show around it. */
export interface Registered {
  permission: string;
  startedAt: number;
  exitedAt: number;
  command: ExecResult;
  before: Registration[];
  /** Request Issues the collaborator opened since the command started, read after it exited. */
  issues: Issue[];
  comments: Comment[];
  answer?: { comment: Comment; parsed: RegistrationComment };
  run?: Run;
  job?: Job;
  /** Every registration after the command, and the collaborator's new ones. */
  after: Registration[];
  added: Registration[];
  /** New registrations named like an Owner registration listed before the command (see `classify`). */
  collided: Collision[];
  /** Owner registrations listed before the command that now carry the collaborator's label. */
  takenOver: TakeOver[];
  /** The collaborator's local `claude-<n>` slot directories, read right after the command. */
  localSlots: string[];
  /** The added registrations reached online (null when none appeared). */
  online: string | null;
  deployKeys: DeployKey[];
  /** The dedicated deploy key directory of this execution repository on the collaborator's host. */
  deployKeyDir: string;
}

export interface Collision {
  now: Registration;
  owner: Registration;
  /** Whether the Owner registration's id is still listed after the command. */
  ownerListed: boolean;
}

export interface TakeOver {
  before: Registration;
  after: Registration;
}

/**
 * What the collaborator's `runner add` did to GitHub's registrations, from the lists before
 * and after it. An Owner registration is one in `before` without the collaborator's label.
 * `added`: new ids with the collaborator's label (the expected registration).
 * `collided`: new ids, labelled or not, named like an Owner registration; a new id is both
 * added and collided when the runner replaced the Owner's registration with its own.
 * `takenOver`: Owner ids still listed that now carry the collaborator's label.
 */
export function classify(
  before: Registration[],
  after: Registration[],
  label: string,
): { added: Registration[]; collided: Collision[]; takenOver: TakeOver[] } {
  const known = new Set(before.map((x) => x.id));
  const listed = new Set(after.map((x) => x.id));
  const owners = before.filter((x) => !hasLabel(x, label));
  const fresh = after.filter((x) => !known.has(x.id));
  const collided: Collision[] = [];
  for (const now of fresh)
    for (const owner of owners)
      if (owner.name === now.name) collided.push({ now, owner, ownerListed: listed.has(owner.id) });
  const takenOver: TakeOver[] = [];
  for (const owner of owners) {
    const now = after.find((x) => x.id === owner.id);
    if (now && hasLabel(now, label)) takenOver.push({ before: owner, after: now });
  }
  return { added: fresh.filter((x) => hasLabel(x, label)), collided, takenOver };
}

export interface LocalState {
  units: string[];
  runnerDirs: string[];
  hook: PeerStat | undefined;
}

export interface Removed {
  reg: Registered;
  command: ExecResult;
  before: { runners: Registration[]; keys: DeployKey[] };
  after: { runners: Registration[]; keys: DeployKey[] };
  local: LocalState;
  /** Problems deleting the collaborator's stale registrations as the Owner would (setup only). */
  cleanup: string[];
}

export interface PrivateResult {
  reg: Registered;
  visibility: string;
  mainSha: string;
  /** The dedicated deploy key on the host, read after `runner add` and before `runner remove`. */
  keyOnHost: KeyOnHost;
  probe: ProbeResult;
  /** What a refused probe is judged against, read before `runner remove` clears the hook. */
  compared?: Compared;
  remove: ExecResult;
  afterRemove: { runners: Registration[]; keys: DeployKey[] };
  local: LocalState;
  /** Problems deleting the collaborator's stale registrations as the Owner would (setup only). */
  cleanup: string[];
}

export interface KeyOnHost {
  /** Content of `id_ed25519.pub`, or the read error. */
  pub: { text: string } | { error: string };
  file: PeerStat | undefined;
  dir: PeerStat | undefined;
  /** Key files `find` lists under the Runner directories. */
  inRunners: string;
}

/** The dedicated deploy key's files on the collaborator's host (Proposal R5.61). */
export async function keyOnHost(ctx: RunContext, deployKeyDir: string): Promise<KeyOnHost> {
  const peer = ctx.peer();
  const keyFile = join(deployKeyDir, 'id_ed25519');
  let pub: KeyOnHost['pub'];
  try {
    pub = { text: await peer.readPublic(`${keyFile}.pub`) };
  } catch (error) {
    pub = { error: message(error) };
  }
  const inRunners = await peer.run(['find', join(peer.dataHome, 'nibfin', 'runners'), '-name', 'id_ed25519*']);
  return {
    pub,
    file: await peer.stat(keyFile),
    dir: await peer.stat(deployKeyDir),
    inRunners: inRunners.stdout.trim(),
  };
}

interface Memo {
  registration?: Promise<Registered>;
  removal?: Promise<Removed>;
  private?: Promise<PrivateResult>;
  /**
   * The Owner's registrations (those without the collaborator's label) before the run's
   * first collaborator `runner add`; clean-up never deletes one of these ids.
   */
  owner?: Registration[];
}

// Keyed by the run's GitHub client: each scenario gets its own context, the client is the run's.
const memos = new WeakMap<object, Memo>();
const memo = (ctx: RunContext) => {
  let m = memos.get(ctx.github);
  if (!m) memos.set(ctx.github, (m = {}));
  return m;
};

export async function localState(ctx: RunContext): Promise<LocalState> {
  const peer = ctx.peer();
  const nibfin = join(peer.dataHome, 'nibfin');
  return {
    units: (await peer.units()).filter((u) => u.startsWith('nibfin-runner-claude-')),
    runnerDirs: (await peer.list(join(nibfin, 'runners'))).filter((d) => d.startsWith('claude-')),
    hook: await peer.stat(join(nibfin, 'hook')),
  };
}

/** `runner add claude --count 1` from the collaborator's clone, with what it left on GitHub. */
export async function register(ctx: RunContext, clock: Clock = realClock): Promise<Registered> {
  const peer = ctx.peer();
  const gh = ctx.github;
  const repo = ctx.sandbox.execution;
  const label = `nibfin-${peer.id}`;
  const perm = await gh.rest<{ permission?: string }>(
    'GET',
    `/repos/${repo}/collaborators/${encodeURIComponent(peer.login)}/permission`,
  );
  const before = await registrations(gh, repo);
  memo(ctx).owner ??= before.filter((x) => !hasLabel(x, label));
  const startedAt = clock.now();
  // Request Issues already there (an earlier phase's) are not this command's.
  const earlier = new Set((await requestIssues(gh, repo, peer.login, startedAt - 24 * 3600_000)).map((i) => i.number));
  const command = await peer.ghNibfin(['runner', 'add', 'claude', '--count', '1', '--yes']);
  const exitedAt = clock.now();
  ctx.log(`collaborator runner add exited ${command.code}`);
  const localSlots = (await localState(ctx)).runnerDirs;

  const issues = (await requestIssues(gh, repo, peer.login, startedAt)).filter((i) => !earlier.has(i.number));
  const issue = issues[0];
  const all = issue ? await comments(gh, repo, issue.number) : [];
  let answer: Registered['answer'];
  for (const c of all) {
    const parsed = c.user.login === 'github-actions[bot]' ? parseRegistrationComment(c.body) : undefined;
    if (parsed) answer = { comment: c, parsed };
  }

  let run: Run | undefined;
  let job: Job | undefined;
  if (issue) {
    const opened = Date.parse(issue.created_at);
    try {
      run = await until(
        `a completed nibfin-runner-request.yml run for Issue #${issue.number}`,
        async () => {
          const list = (await runs(gh, repo, 'event=issues', opened))
            .filter((x) => x.path.startsWith('.github/workflows/nibfin-runner-request.yml'))
            .filter(
              (x) => Date.parse(x.created_at) >= opened - 5_000 && Date.parse(x.created_at) <= opened + 5 * 60_000,
            )
            .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
          const first = list[0];
          return {
            value: first?.status === 'completed' ? first : undefined,
            state: first ? `run ${first.id} ${first.status}` : 'no run',
          };
        },
        5 * 60_000,
        clock,
      );
      job = (await jobs(gh, repo, run.id))[0];
    } catch (error) {
      ctx.log(message(error));
    }
  }

  let after = await registrations(gh, repo);
  let { added } = classify(before, after, label);
  let online: string | null = null;
  if (added.length) {
    try {
      online = await until(
        `the collaborator's registrations online`,
        async () => {
          after = await registrations(gh, repo);
          added = classify(before, after, label).added;
          const state = added.map((x) => `${x.name} ${x.status}`).join(', ');
          return { value: added.every((x) => x.status === 'online') ? state : undefined, state };
        },
        3 * 60_000,
        clock,
        10_000,
      );
    } catch (error) {
      ctx.log(message(error));
    }
  }
  const { collided, takenOver } = classify(before, after, label);
  if (added.length) await peerOnScripted(ctx, added, clock);
  const [owner, name] = repo.split('/') as [string, string];
  return {
    permission: String(perm.data.permission),
    startedAt,
    exitedAt,
    command,
    before,
    issues,
    comments: all,
    answer,
    run,
    job,
    after,
    added,
    collided,
    takenOver,
    localSlots,
    online,
    deployKeys: await deployKeys(gh, repo),
    deployKeyDir: join(peer.dataHome, 'nibfin', 'deploy-keys', 'github.com', owner, name),
  };
}

/**
 * Writes `NIBFIN_PROVIDER=scripted` into the .env of a slot, keeping every other line and the file's
 * mode (`sed -i`), and prints only the provider line back. `$1` is the .env path.
 */
const PEER_SCRIPTED = [
  'sed -i "/^NIBFIN_PROVIDER=/d" "$1"',
  '{ [ -z "$(tail -c 1 "$1")" ] || echo >> "$1"; }',
  'printf "%s\\n" NIBFIN_PROVIDER=scripted >> "$1"',
  'grep "^NIBFIN_PROVIDER=" "$1"',
].join(' && ');

/**
 * The collaborator's `runner add claude` gives its new slot `NIBFIN_PROVIDER=claude`, and that
 * Runner can take the execution sandbox's fixture Jobs, so the slot is put on the scripted
 * provider (Proposal R8.27) as the collaborator would, through the peer user's own commands:
 * the .env is edited and read back, the service restarted, and the registrations must be
 * online again. Any failure throws as run state naming the slot and its value.
 */
async function peerOnScripted(ctx: RunContext, added: Registration[], clock: Clock): Promise<void> {
  const peer = ctx.peer();
  const runners = join(peer.dataHome, 'nibfin', 'runners');
  const slots = (await localState(ctx)).runnerDirs;
  if (!slots.length)
    throw new Error(
      `run state: the collaborator's runner add registered ${added.map((x) => x.name).join(', ')} but left no claude-<n> directory under ${runners}`,
    );
  for (const slot of slots) {
    const set = await peer.run(['sh', '-c', PEER_SCRIPTED, 'sh', join(runners, slot, '.env')]);
    const value = providerOf(set.stdout);
    if (set.code !== 0 || value !== 'scripted')
      throw new Error(
        `run state: the collaborator's Runner ${slot}'s .env has NIBFIN_PROVIDER=${value ?? 'none'}, expected scripted (Proposal R8.27)${set.code === 0 ? '' : `; setting it exited ${set.code}: ${set.stderr.trim().slice(-300)}`}`,
      );
    const restart = await peer.run(['systemctl', '--user', 'restart', `nibfin-runner-${slot}.service`]);
    if (restart.code !== 0)
      throw new Error(
        `run state: restarting the collaborator's nibfin-runner-${slot}.service exited ${restart.code}: ${restart.stderr.trim().slice(-300)}`,
      );
  }
  const ids = new Set(added.map((x) => x.id));
  await until(
    `the collaborator's registrations online again after moving ${slots.join(', ')} to the scripted provider`,
    async () => {
      const mine = (await registrations(ctx.github, ctx.sandbox.execution)).filter((x) => ids.has(x.id));
      const state = mine.map((x) => `${x.name} ${x.status}`).join(', ') || 'none listed';
      return { value: mine.length === ids.size && mine.every((x) => x.status === 'online') ? true : undefined, state };
    },
    3 * 60_000,
    clock,
    10_000,
  ).catch((error: unknown) => {
    throw new Error(`run state: ${message(error)}`, { cause: error });
  });
  ctx.log(`the collaborator's Runners ${slots.join(', ')} run with NIBFIN_PROVIDER=scripted`);
}

/** The public registration, once per run. */
export const publicRegistration = (ctx: RunContext) => (memo(ctx).registration ??= register(ctx));

/** A registration's labels as a comma list, for reasons. */
export const labelList = (r: Registration) => r.labels.map((l) => l.name).join(',') || 'none';

/**
 * Setup only: deletes the collaborator's registrations as the Owner would in Settings (out
 * of scope), so a later `runner add` meets no registration of the same name and the later
 * Dashboard scenarios (Issue #298) count only the Owner's Runners (see `retire`). An id
 * that was the Owner's before the run's first collaborator `runner add` is never deleted,
 * even when it now carries the collaborator's label (Proposal R5.63: the Owner deletes
 * registrations); it is left in place and named as a problem. Returns what is left.
 */
async function deleteStale(ctx: RunContext, runners: Registration[]): Promise<string[]> {
  const gh = ctx.github;
  const repo = ctx.sandbox.execution;
  const label = `nibfin-${ctx.peer().id}`;
  const owner = new Map((memo(ctx).owner ?? []).map((x) => [x.id, x]));
  const problems: string[] = [];
  const deleted = new Set<number>();
  for (const x of runners.filter((y) => hasLabel(y, label))) {
    const was = owner.get(x.id);
    if (was) {
      problems.push(
        `registration ${x.name} (id ${x.id}) was the Owner's before the collaborator's runner add (labels ${labelList(was)}) and now carries ${label} (labels ${labelList(x)}): the collaborator took over an Owner registration; left in place`,
      );
      continue;
    }
    await gh.rest('DELETE', `/repos/${repo}/actions/runners/${x.id}`, undefined, [404]);
    deleted.add(x.id);
  }
  for (const x of await registrations(gh, repo))
    if (deleted.has(x.id)) problems.push(`registration ${x.name} is still on GitHub after deleting it`);
  return problems;
}

/** The collaborator's `runner remove` after the public registration, once per run. */
export function publicRemoval(ctx: RunContext): Promise<Removed> {
  const m = memo(ctx);
  return (m.removal ??= (async () => {
    const reg = await publicRegistration(ctx);
    const peer = ctx.peer();
    const gh = ctx.github;
    const repo = ctx.sandbox.execution;
    const snapshot = async () => ({ runners: await registrations(gh, repo), keys: await deployKeys(gh, repo) });
    const before = await snapshot();
    const command = await peer.ghNibfin(['runner', 'remove', 'claude', '--yes']);
    const after = await snapshot();
    const local = await localState(ctx);
    // Setup only: the Owner deletes the stale registrations in Settings (out of scope),
    // so a later `runner add` does not meet a registration of the same name.
    const cleanup = await deleteStale(ctx, after.runners);
    return { reg, command, before, after, local, cleanup };
  })());
}

/**
 * What a refusal of the official Job on main is judged against (Proposal R6.8): main's
 * pinned digest (the init digest when main cannot be read), GHCR `:main` now, and the image
 * references in the collaborator's hook directory or `runner add` output. No read throws.
 */
async function compare(
  ctx: RunContext,
  read: (file: string, ref: string) => Promise<string>,
  mainSha: string,
  reg: Registered,
  fetchFn: typeof fetch,
): Promise<Compared> {
  let pinned: Compared['pinned'];
  try {
    pinned = { digest: pinnedDigest(await read('.github/workflows/nibfin-job.yml', mainSha)), source: 'main' };
  } catch (error) {
    const init = ctx.facts('nibfin')?.imageDigest;
    pinned =
      typeof init === 'string'
        ? { digest: init, source: 'init', note: redacted(error) }
        : { error: `reading main's nibfin-job.yml failed: ${redacted(error)}; init recorded no digest` };
  }
  let latest: Compared['latest'];
  try {
    latest = { digest: await mainDigest(fetchFn) };
  } catch (error) {
    latest = { error: redacted(error) };
  }
  const peer = ctx.peer();
  const hookDir = join(peer.dataHome, 'nibfin', 'hook');
  let images: PeerImages;
  try {
    // -o prints only the matched references, never the files' contents.
    images = peerImages(await peer.run(['grep', '-rhoE', IMAGE_REFERENCE, '--', hookDir]), reg.command, hookDir);
  } catch (error) {
    images = { unobserved: redacted(error) };
  }
  return { pinned, latest, peer: images };
}

/** Registration, a hook probe and removal while the execution sandbox is private, once per run. */
export function privatePhase(ctx: RunContext, fetchFn: typeof fetch = fetch): Promise<PrivateResult> {
  const m = memo(ctx);
  return (m.private ??= (async () => {
    if (m.registration) {
      try {
        await publicRemoval(ctx);
      } catch (error) {
        throw new Error(
          `the public registration and removal did not finish, so the private phase cannot start clean: ${message(error)}`,
          { cause: error },
        );
      }
    }
    const gh = ctx.github;
    const repo = ctx.sandbox.execution;
    const peer = ctx.peer();
    return ctx.withExecutionVisibility('private', async () => {
      const reg = await register(ctx);
      const prober = createProber(ctx);
      try {
        const { data } = await gh.rest<{ visibility?: string }>('GET', `/repos/${repo}`);
        const mainSha = (await prober.main()).sha;
        const key = await keyOnHost(ctx, reg.deployKeyDir);
        const probe = await prober.probe('main');
        const compared =
          probe.classified.kind === 'refused' ? await compare(ctx, prober.read, mainSha, reg, fetchFn) : undefined;
        const remove = await peer.ghNibfin(['runner', 'remove', 'claude', '--yes']);
        const afterRemove = { runners: await registrations(gh, repo), keys: await deployKeys(gh, repo) };
        const local = await localState(ctx);
        const cleanup = await deleteStale(ctx, afterRemove.runners);
        return {
          reg,
          visibility: String(data.visibility),
          mainSha,
          keyOnHost: key,
          probe,
          compared,
          remove,
          afterRemove,
          local,
          cleanup,
        };
      } finally {
        await prober.cancelActive();
      }
    });
  })());
}

/** One collaborator `runner add` the run made, named for reasons. */
export interface Made {
  which: 'public' | 'private';
  reg: Registered;
}

/**
 * Why the Owner's Runner slot `slot` was missing or offline after the collaborator scenarios,
 * from what the collaborator's `runner add` commands recorded: a new registration named like
 * the Owner's (a collision, which `--replace` makes replace the Owner's), an Owner id that
 * came to carry the collaborator's label (a take-over), or, when neither was recorded for
 * that slot, that the cause is unknown, with the Owner registrations listed before the run's
 * first collaborator `runner add`.
 */
export function ownerSlotCause(slot: string, made: Made[], owner: Registration[] | undefined): string {
  const causes: string[] = [];
  for (const { which, reg } of made) {
    for (const c of reg.collided)
      if (runnerSlot(c.owner.name) === slot)
        causes.push(
          `the collaborator's runner add (${which} registration) collided with the Owner registration ${c.owner.name} (id ${c.owner.id}, labels ${labelList(c.owner)}): new registration id ${c.now.id} (labels ${labelList(c.now)}), Owner id ${c.owner.id} ${c.ownerListed ? 'still' : 'no longer'} listed`,
        );
    for (const t of reg.takenOver)
      if (runnerSlot(t.before.name) === slot)
        causes.push(
          `the collaborator's runner add (${which} registration) took over the Owner registration ${t.before.name} (id ${t.before.id}): labels ${labelList(t.before)} -> ${labelList(t.after)}`,
        );
  }
  if (causes.length) return causes.join('; ');
  return `cause unknown: no collision or take-over of an Owner registration ending in -${slot} was recorded; Owner registrations before the first collaborator runner add: ${owner?.map((x) => x.name).join(', ') || 'none'}`;
}

/** One note per Owner slot the restore found missing or offline, with its cause; one for extra registrations only. */
function restoreNotes(gaps: SlotGaps, made: Made[], owner: Registration[] | undefined): string[] {
  const notes = [
    ...gaps.missing.map((slot) => `${slot} was missing: ${ownerSlotCause(slot, made, owner)}`),
    ...gaps.offline.map(
      (o) => `${o.slot} was offline (registration ${o.name} is ${o.status}): ${ownerSlotCause(o.slot, made, owner)}`,
    ),
  ];
  if (!notes.length) notes.push(`registrations outside the Owner's slots were listed: ${gaps.extra.join(', ')}`);
  return notes.map((n) => `${n} (listed before the restore: ${gaps.seen})`);
}

/**
 * Setup only, after the last collaborator scenario of a run whatever the selection: once the
 * phases that started have settled, removes the collaborator's local Runners (`no_runners`
 * counts as done) and deletes its registrations as the Owner would, so the later Dashboard
 * scenarios count only the Owner's Runners. Then, through the Owner's own CLI, it restores the
 * Owner's slots claude-1 … claude-<count> when one is missing or offline (`restoreOwnerSlots`),
 * even after a clean-up problem, so the later scenarios start with exactly those Runners.
 * Nothing to do when no phase started. Returns the problems left (a failed restore is one)
 * and a note naming each restored slot's cause.
 */
export async function retire(ctx: RunContext): Promise<{ problems: string[]; notes: string[] }> {
  const m = memos.get(ctx.github);
  const started = [m?.registration, m?.removal, m?.private].filter((p) => p !== undefined);
  if (!m || !started.length) return { problems: [], notes: [] };
  await Promise.allSettled(started);
  const problems: string[] = [];
  const notes: string[] = [];
  const r = await ctx.peer().ghNibfin(['runner', 'remove', 'claude', '--yes']);
  if (r.code !== 0 && !/no_runners/.test(r.stdout + r.stderr))
    problems.push(`runner remove claude --yes exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  problems.push(...(await deleteStale(ctx, await registrations(ctx.github, ctx.sandbox.execution))));
  try {
    const gaps = await restoreOwnerSlots(runnerHostOf(ctx), ctx.ghNibfin, runnerCount(ctx.facts));
    if (gaps) notes.push(...restoreNotes(gaps, await made(m), m.owner));
  } catch (error) {
    problems.push(message(error));
  }
  return { problems, notes };
}

/** The collaborator `runner add` commands of the run that finished, public first. */
async function made(m: Memo): Promise<Made[]> {
  const settled = await Promise.allSettled([
    m.registration ?? Promise.reject(new Error('not started')),
    (m.private ?? Promise.reject(new Error('not started'))).then((p) => p.reg),
  ]);
  const out: Made[] = [];
  const [pub, priv] = settled;
  if (pub?.status === 'fulfilled') out.push({ which: 'public', reg: pub.value });
  if (priv?.status === 'fulfilled') out.push({ which: 'private', reg: priv.value });
  return out;
}
