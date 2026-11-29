import { join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';
import type { PeerStat } from '../../src/host/peer.ts';
import type { RunContext } from '../../src/types.ts';
import { message as redacted } from '../lib/check.ts';
import { mainDigest } from '../lib/image.ts';
import { runnerCount } from '../lib/github.ts';
import { providerOf, restoreOwnerSlots } from '../lib/runner-env.ts';
import { gapText, recordRunnerEvent, runnerHostOf, runnerSlot, slotsOf } from '../lib/runners.ts';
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
  /**
   * Request Issues the collaborator opened since the command started, read after it exited,
   * without those in `leftOut`.
   */
  issues: Issue[];
  /**
   * Request Issues the after-command read returned that are not counted as this command's:
   * one an earlier `runner add` of this run recorded (the public phase's request, which the
   * read's clock-skew allowance can still return), or one already listed before the command.
   */
  leftOut: LeftOut[];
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

/** A request Issue `register` did not count as its command's, and why. */
export interface LeftOut {
  issue: Issue;
  why: 'recorded by the public runner add' | 'listed before the command';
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
  /**
   * The hook probe on main; undefined when the private runner add registered no Runner with the
   * collaborator's label, since no Job could start on it and the probe would only wait out its deadline.
   */
  probe: ProbeResult | undefined;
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
  /** The collaborator scenario running now (see `enterScenario`), for the texts of `checkOwner`. */
  scenario?: string;
  /** Every change to an Owner slot found so far in the run, once per slot and kind. */
  changes: OwnerChange[];
  /** How many of `changes` `takeOwnerChanges` has handed out. */
  reported: number;
}

/** One recorded change of an Owner slot: where it was first found, and the text naming it. */
export interface OwnerChange {
  slot: string;
  kind: SlotChangeKind;
  step: OwnerStep;
  scenario: string;
  text: string;
}

// Keyed by the run's GitHub client: each scenario gets its own context, the client is the run's.
const memos = new WeakMap<object, Memo>();
const memo = (ctx: RunContext) => {
  let m = memos.get(ctx.github);
  if (!m) memos.set(ctx.github, (m = { changes: [], reported: 0 }));
  return m;
};

/** The collaborator steps after which the Owner's Runner set is checked. */
export type OwnerStep =
  | 'public runner add'
  | 'public runner remove'
  | 'private runner add'
  | 'private runner remove'
  | 'retire';

export type SlotChangeKind = 'absent-before' | 'missing' | 'replaced' | 'renamed' | 'offline' | 'taken over';

/** One way an Owner slot differs from the Owner's registrations before the first collaborator `runner add`. */
export interface SlotChange {
  slot: string;
  kind: SlotChangeKind;
  /** The Owner's registration of the slot before; none for `absent-before`. */
  was?: Registration;
  /** What is listed now for it: the same id, or the registrations with its name (`replaced`), or of its slot (`absent-before`). */
  now: Registration[];
}

/**
 * How each Owner slot claude-1 … claude-<count> differs between `owner` (the Owner's
 * registrations before the run's first collaborator `runner add`) and `now`: `missing` when
 * neither its id nor its name is listed, `replaced` when another id has its name, and for the
 * same id `renamed`, `offline` or `taken over` (now carrying the collaborator's `label`). A
 * slot the Owner had no registration for is `absent-before`. A slot can change in several
 * ways; a healthy set gives none.
 */
export function ownerChanges(owner: Registration[], now: Registration[], label: string, count: number): SlotChange[] {
  const out: SlotChange[] = [];
  for (const slot of slotsOf(count)) {
    const was = owner.find((x) => runnerSlot(x.name) === slot);
    if (!was) {
      out.push({ slot, kind: 'absent-before', now: now.filter((x) => runnerSlot(x.name) === slot) });
      continue;
    }
    const same = now.find((x) => x.id === was.id);
    if (!same) {
      const named = now.filter((x) => x.name === was.name);
      out.push({ slot, kind: named.length ? 'replaced' : 'missing', was, now: named });
      continue;
    }
    if (same.name !== was.name) out.push({ slot, kind: 'renamed', was, now: [same] });
    if (same.status !== 'online') out.push({ slot, kind: 'offline', was, now: [same] });
    if (hasLabel(same, label)) out.push({ slot, kind: 'taken over', was, now: [same] });
  }
  return out;
}

const described = (r: Registration) => `${r.name} (id ${r.id}, ${r.status}, labels ${labelList(r)})`;

/** Marks the collaborator scenario that runs now, so a change `checkOwner` finds names it. */
export function enterScenario(ctx: RunContext, id: string): void {
  memo(ctx).scenario = id;
}

/**
 * Compares the execution sandbox's registrations `now`, read after a collaborator step, with
 * the Owner's registrations recorded before the first collaborator `runner add`, and records
 * each change of an Owner slot not recorded before (once per slot and kind) for the running
 * scenario and as a run-wide `lost` Runner event, so a later scenario's Runner precondition
 * can name it. For a remove step, `before` is the list read right before the command: an
 * Owner id listed there and gone after it can only have been deleted by the collaborator's
 * `gh nibfin runner remove`. Does nothing before the first collaborator `runner add`.
 */
function checkOwner(ctx: RunContext, step: OwnerStep, now: Registration[], before?: Registration[]): void {
  const m = memo(ctx);
  if (!m.owner) return;
  const label = `nibfin-${ctx.peer().id}`;
  const scenario = m.scenario ?? 'a collaborator scenario';
  for (const c of ownerChanges(m.owner, now, label, runnerCount(ctx.facts))) {
    if (m.changes.some((x) => x.slot === c.slot && x.kind === c.kind)) continue;
    const listed = c.now.map(described).join(', ') || 'none';
    const head = `${c.slot} after the ${step} in ${scenario}`;
    let text: string;
    if (!c.was) {
      text = `${head}: had no Owner registration before the collaborator's first runner add; now ${listed}`;
    } else {
      const what = {
        missing: 'missing',
        replaced: 'replaced by another id with its name',
        renamed: 'renamed',
        offline: 'not online',
        'taken over': `taken over (carries the collaborator's label ${label})`,
        'absent-before': '',
      }[c.kind];
      const gone = c.kind === 'missing' || c.kind === 'replaced';
      const where =
        step.endsWith('runner remove') && gone && before?.some((x) => x.id === c.was?.id)
          ? `only the collaborator's gh nibfin runner remove ran between these two reads, and the harness deletes no Owner registration; this points to the CLI deleting a GitHub registration (Proposal R5.63), a gh-nibfin defect reported here, not worked around`
          : 'the change appeared since the previous check';
      text = `${head}: ${what}; was ${described(c.was)}; now ${listed}; ${where}`;
    }
    m.changes.push({ slot: c.slot, kind: c.kind, step, scenario, text });
    recordRunnerEvent(ctx.github, { kind: 'lost', text });
  }
}

/** The Owner slot changes found since the last call, for the running collaborator scenario's outcome. */
export function takeOwnerChanges(ctx: RunContext): string[] {
  const m = memos.get(ctx.github);
  if (!m) return [];
  const out = m.changes.slice(m.reported).map((x) => x.text);
  m.reported = m.changes.length;
  return out;
}

export async function localState(ctx: RunContext): Promise<LocalState> {
  const peer = ctx.peer();
  const nibfin = join(peer.dataHome, 'nibfin');
  return {
    units: (await peer.units()).filter((u) => u.startsWith('nibfin-runner-claude-')),
    runnerDirs: (await peer.list(join(nibfin, 'runners'))).filter((d) => d.startsWith('claude-')),
    hook: await peer.stat(join(nibfin, 'hook')),
  };
}

/**
 * `runner add claude --count 1` from the collaborator's clone, with what it left on GitHub.
 * `recorded` holds the request Issue numbers the public `runner add` of this run recorded;
 * they are never counted as this command's, whatever the reads before and after return.
 */
export async function register(
  ctx: RunContext,
  step: OwnerStep,
  clock: Clock = realClock,
  recorded: readonly number[] = [],
): Promise<Registered> {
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

  const issues: Issue[] = [];
  const leftOut: LeftOut[] = [];
  for (const i of await requestIssues(gh, repo, peer.login, startedAt)) {
    if (recorded.includes(i.number)) leftOut.push({ issue: i, why: 'recorded by the public runner add' });
    else if (earlier.has(i.number)) leftOut.push({ issue: i, why: 'listed before the command' });
    else issues.push(i);
  }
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
  checkOwner(ctx, step, after);
  if (added.length) await peerOnScripted(ctx, added, clock);
  const [owner, name] = repo.split('/') as [string, string];
  return {
    permission: String(perm.data.permission),
    startedAt,
    exitedAt,
    command,
    before,
    issues,
    leftOut,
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
export const publicRegistration = (ctx: RunContext) => (memo(ctx).registration ??= register(ctx, 'public runner add'));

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
    checkOwner(ctx, 'public runner remove', after.runners, before.runners);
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

/**
 * Registration, a hook probe and removal while the execution sandbox is private, once per run.
 * The probe is skipped when the registration added no Runner with the collaborator's label;
 * removal, its reads and the clean-up still run.
 */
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
      // The public phase's request can fall inside the after-command read's skew allowance
      // while the read before the command missed it; its memoised result names it.
      const recorded = m.registration ? (await m.registration).issues.map((i) => i.number) : [];
      const reg = await register(ctx, 'private runner add', realClock, recorded);
      const prober = createProber(ctx);
      try {
        const { data } = await gh.rest<{ visibility?: string }>('GET', `/repos/${repo}`);
        const mainSha = (await prober.main()).sha;
        const key = await keyOnHost(ctx, reg.deployKeyDir);
        let probe: ProbeResult | undefined;
        let compared: Compared | undefined;
        if (reg.added.length) {
          probe = await prober.probe('main');
          if (probe.classified.kind === 'refused') compared = await compare(ctx, prober.read, mainSha, reg, fetchFn);
        } else {
          ctx.log(
            `the private runner add registered no Runner with nibfin-${peer.id}, so the hook probe on main is skipped`,
          );
        }
        // Read right before the command, so an Owner id gone after it points at runner remove.
        const beforeRemove = await registrations(gh, repo);
        const remove = await peer.ghNibfin(['runner', 'remove', 'claude', '--yes']);
        const afterRemove = { runners: await registrations(gh, repo), keys: await deployKeys(gh, repo) };
        checkOwner(ctx, 'private runner remove', afterRemove.runners, beforeRemove);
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

/**
 * One note per Owner slot the restore found missing, offline or carrying no Owner routing
 * label, with its cause; one per slot a collaborator step recorded as changed (`changes`) that
 * read healthy before the restore, citing that change; one for extra registrations only when
 * there is nothing else. A slot a collaborator step already changed cites that first step and
 * says the slot was restored, so the note does not read as a new finding.
 */
function restoreNotes(gaps: SlotGaps, made: Made[], owner: Registration[] | undefined, changes: OwnerChange[]): string[] {
  const first = (slot: string) => {
    const c = changes.find((x) => x.slot === slot);
    return c ? ` (first changed after the ${c.step} in ${c.scenario}); restored` : '';
  };
  const notes = [
    ...gaps.missing.map((slot) => `${slot} was missing: ${ownerSlotCause(slot, made, owner)}${first(slot)}`),
    ...gaps.offline.map(
      (o) =>
        `${o.slot} was offline (registration ${o.name} is ${o.status}): ${ownerSlotCause(o.slot, made, owner)}${first(o.slot)}`,
    ),
    ...gaps.foreign.map(
      (x) =>
        `${x.slot} carried labels ${x.labels.join(',') || 'none'} without ${x.want} (registration ${x.name}): ${ownerSlotCause(x.slot, made, owner)}${first(x.slot)}`,
    ),
  ];
  const named = new Set([...gaps.missing, ...gaps.offline.map((o) => o.slot), ...gaps.foreign.map((x) => x.slot)]);
  for (const slot of gaps.recorded) {
    const c = changes.find((x) => x.slot === slot);
    if (!named.has(slot) && c) notes.push(`${slot} had a recorded change: ${c.text}; restored`);
  }
  if (!notes.length) notes.push(`registrations outside the Owner's slots were listed: ${gaps.extra.join(', ')}`);
  return notes.map((n) => `${n} (listed before the restore: ${gaps.seen})`);
}

/**
 * Setup only, after the last collaborator scenario of a run whatever the selection: once the
 * phases that started have settled, removes the collaborator's local Runners (`no_runners`
 * counts as done) and deletes its registrations as the Owner would, so the later Dashboard
 * scenarios count only the Owner's Runners. It then checks the Owner's slots once more on a
 * fresh read (`checkOwner`, so a change by this clean-up is named at `retire`). Then, through
 * the Owner's own CLI, it restores the Owner's slots claude-1 … claude-<count> when one is
 * missing, offline or carries no Owner routing label, or a collaborator step recorded a change
 * of it (`restoreOwnerSlots`), even after a clean-up problem, so the later
 * scenarios start with exactly those Runners, and records whether the restore succeeded for
 * their Runner precondition (`withRunnerHistory`). Nothing to do when no phase started.
 * Returns the problems left (a failed restore is one) and a note naming each restored slot's
 * cause.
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
  checkOwner(ctx, 'retire', await registrations(ctx.github, ctx.sandbox.execution));
  const scenario = m.scenario ?? 'the collaborator scenarios';
  try {
    // Every slot change a collaborator step recorded is restored, not only what a read right after
    // the collaborator's runner remove shows: GitHub can still list a lost Owner slot online then.
    const recorded = m.changes.map((c) => ({ slot: c.slot, text: c.text }));
    const gaps = await restoreOwnerSlots(runnerHostOf(ctx), ctx.ghNibfin, runnerCount(ctx.facts), recorded);
    recordRunnerEvent(ctx.github, {
      kind: 'restored',
      text: `the Owner's slots were restored after ${scenario}${gaps ? `: ${gapText(gaps)}` : ' (nothing was missing)'}`,
    });
    if (gaps) notes.push(...restoreNotes(gaps, await made(m), m.owner, m.changes));
  } catch (error) {
    problems.push(message(error));
    recordRunnerEvent(ctx.github, {
      kind: 'restore-failed',
      text: `restoring the Owner's slots after ${scenario} failed: ${message(error)}`,
    });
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
