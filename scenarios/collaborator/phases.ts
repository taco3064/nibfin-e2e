import { join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';
import type { PeerStat } from '../../src/host/peer.ts';
import type { RunContext } from '../../src/types.ts';
import { message as redacted } from '../lib/check.ts';
import { mainDigest } from '../lib/image.ts';
import { providerOf } from '../lib/runner-env.ts';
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
  /** The added registrations reached online (null when none appeared). */
  online: string | null;
  deployKeys: DeployKey[];
  /** The dedicated deploy key directory of this execution repository on the collaborator's host. */
  deployKeyDir: string;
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
  const startedAt = clock.now();
  // Request Issues already there (an earlier phase's) are not this command's.
  const earlier = new Set((await requestIssues(gh, repo, peer.login, startedAt - 24 * 3600_000)).map((i) => i.number));
  const command = await peer.ghNibfin(['runner', 'add', 'claude', '--count', '1', '--yes']);
  const exitedAt = clock.now();
  ctx.log(`collaborator runner add exited ${command.code}`);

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

  const known = new Set(before.map((x) => x.id));
  let after = await registrations(gh, repo);
  let added = after.filter((x) => !known.has(x.id) && hasLabel(x, label));
  let online: string | null = null;
  if (added.length) {
    try {
      online = await until(
        `the collaborator's registrations online`,
        async () => {
          after = await registrations(gh, repo);
          added = after.filter((x) => !known.has(x.id) && hasLabel(x, label));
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

/**
 * Setup only: deletes the collaborator's registrations as the Owner would in Settings (out
 * of scope), so a later `runner add` meets no registration of the same name and the later
 * Dashboard scenarios (Issue #298) count only the Owner's Runners (see `retire`). Returns what is left.
 */
async function deleteStale(ctx: RunContext, runners: Registration[]): Promise<string[]> {
  const gh = ctx.github;
  const repo = ctx.sandbox.execution;
  const label = `nibfin-${ctx.peer().id}`;
  for (const x of runners.filter((y) => hasLabel(y, label)))
    await gh.rest('DELETE', `/repos/${repo}/actions/runners/${x.id}`, undefined, [404]);
  return (await registrations(gh, repo))
    .filter((y) => hasLabel(y, label))
    .map((x) => `registration ${x.name} is still on GitHub after deleting it`);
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

/**
 * Setup only, after the last collaborator scenario of a run whatever the selection: once the
 * phases that started have settled, removes the collaborator's local Runners (`no_runners`
 * counts as done) and deletes its registrations as the Owner would, so the later Dashboard
 * scenarios (Issue #298) count only the Owner's Runners. Nothing to do when no phase started.
 * Returns the problems left.
 */
export async function retire(ctx: RunContext): Promise<string[]> {
  const m = memos.get(ctx.github);
  const started = [m?.registration, m?.removal, m?.private].filter((p) => p !== undefined);
  if (!started.length) return [];
  await Promise.allSettled(started);
  const problems: string[] = [];
  const r = await ctx.peer().ghNibfin(['runner', 'remove', 'claude', '--yes']);
  if (r.code !== 0 && !/no_runners/.test(r.stdout + r.stderr))
    problems.push(`runner remove claude --yes exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  problems.push(...(await deleteStale(ctx, await registrations(ctx.github, ctx.sandbox.execution))));
  return problems;
}
