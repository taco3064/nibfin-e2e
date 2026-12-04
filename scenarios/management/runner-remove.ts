import type { ExecResult } from '../../src/host/exec.ts';
import { MINUTE_MS } from '../../src/host/github.ts';
import { readHostState, readTask } from '../../src/host/hoststate.ts';
import type { HostRun } from '../../src/host/hoststate.ts';
import { describeLimit, readCoreLimit, waitForCoreLimit } from '../../src/host/ratelimit.ts';
import type { CoreLimit, CoreLimitWaited } from '../../src/host/ratelimit.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, tail } from '../lib/check.ts';
import { parseRemaining } from '../lib/gh.ts';
import { nibfinFacts, whoami } from '../lib/github.ts';
import type { StartTaskRecord, TaskSeen } from '../lib/github.ts';
import { describeHold, finishHold, readHoldJob, removeHold, startHold } from '../lib/hold.ts';
import type { Hold, HoldJob } from '../lib/hold.ts';
import { hostText, readHostStatus, slotTotal } from '../lib/host-status.ts';
import { slotsToClaude } from '../lib/runner-env.ts';
import { hostContainer, hostUnit, runnerHostOf, waitForIdleRunners, withRunnerHistory } from '../lib/runners.ts';
import { startsMachine } from '../lib/start-task.ts';
import { tryExec } from '../lib/vm.ts';
import { sleep } from '../lib/wait.ts';
import { readWorkerLive } from '../lib/worker-live.ts';
import type { LiveHosts } from '../lib/worker-live.ts';
import { ghNibfinWithoutCloudflare, readWorkerGist } from '../lib/worker-gist.ts';
import { checkNoCloudflareLogin, checkWorkerOfGist, hostRun, newTasks, workerListing, wslconfigChanges } from './runner-add-setup.ts';

/**
 * How long the hold's Job runs. It must still run when the second removal starts, so it spans the
 * first removal with its restart of nibfin-host and the reads between the two.
 */
const HOLD_SECONDS = 300;

/** Each task's actions and trigger kinds; a failed read is kept on that task and the others are still read. */
async function seen(run: HostRun, tasks: string[]): Promise<TaskSeen[]> {
  const out: TaskSeen[] = [];
  for (const name of tasks) {
    try {
      const d = await readTask(run, name);
      out.push({ name, actions: d.actions, triggers: d.triggers });
    } catch (error) {
      out.push({ name, error: message(error) });
    }
  }
  return out;
}

/** The task runs `podman machine start`, by the same match as the R5.12 and R5.13 scenarios. */
const isStart = (t: TaskSeen) => !!t.actions && t.actions.some(startsMachine);

export type StartTasks = { tasks: string[] } | { missing: 'unrecorded' | 'gone' | 'none' };

/**
 * The start tasks whose removal R5.16 checks: the one recorded right after runner add when
 * it is still `present`, first, then every other start task new since before runner add
 * (`fresh`), since the last removal must remove each of them. When there is none, it names
 * why: the recorded task is `gone`, the record found none (`unrecorded`), or there is no
 * usable record (`none`: no record, or only its read error).
 */
export function startTasksToCheck(o: { record?: StartTaskRecord; present: string[]; fresh: TaskSeen[] }): StartTasks {
  const tasks: string[] = [];
  const recorded = o.record?.task?.name;
  if (recorded !== undefined && o.present.includes(recorded)) tasks.push(recorded);
  for (const t of o.fresh) if (isStart(t) && !tasks.includes(t.name)) tasks.push(t.name);
  if (tasks.length) return { tasks };
  if (recorded !== undefined) return { missing: 'gone' };
  if (o.record && o.record.error === undefined) return { missing: 'unrecorded' };
  return { missing: 'none' };
}

/** A task for a reason: its name and actions (`execute arguments`), or its read error. */
export function describeTask(t: TaskSeen): string {
  if (t.error !== undefined) return `${t.name} (read error: ${t.error})`;
  const actions = (t.actions ?? []).map((a) => `${a.execute} ${a.arguments}`.trim());
  return `${t.name} (actions: ${actions.join('; ') || 'none'})`;
}

const describeAll = (ts: TaskSeen[]) => ts.map(describeTask).join(', ') || 'none';

/**
 * The R5.16 reason when no start task can be checked: which case it is and what was seen,
 * right after runner add (the record) and when runner-remove started (`fresh`, and the
 * podman-named tasks that existed before runner add, `older`).
 */
export function noStartTaskReason(o: {
  record?: StartTaskRecord;
  missing: 'unrecorded' | 'gone' | 'none';
  fresh: TaskSeen[];
  older: TaskSeen[];
}): string {
  const parts: string[] = [];
  const r = o.record;
  if (o.missing === 'gone' && r?.task)
    parts.push(
      `the recorded task ${describeTask(r.task)} was gone when runner-remove started; an earlier Runner removal may have removed it — file a new request to decide whether that is allowed (R5.16)`,
    );
  else if (o.missing === 'unrecorded')
    parts.push(`the record right after runner add found no such task (new tasks then: ${describeAll(r?.tasks ?? [])})`);
  else
    parts.push(
      r?.error !== undefined
        ? `the record right after runner add could not read the scheduled tasks: ${r.error}`
        : 'the nibfin provisioning step left no record of the tasks right after runner add',
    );
  for (const t of o.older.filter(isStart))
    parts.push(`a start task ${describeTask(t)} is present but existed before runner add, so it was not recorded or not new`);
  parts.push(`new since before runner add at runner-remove start: ${describeAll(o.fresh)}`);
  return `runner add's scheduled task that runs podman machine start cannot be checked for removal: ${parts.join('; ')}`;
}

/** Checks the command's own read-back of the remaining slots, added up over all providers (Proposal R5.32). */
export function checkRemaining(c: Check, stdout: string, expected: number, what: string): void {
  const r = parseRemaining(stdout);
  if ('error' in r) {
    c.fail('R5.32', `${what}: the remaining-count read-back is ${r.error}`);
    return;
  }
  const left = Object.entries(r.counts);
  c.that(
    left.reduce((n, [, count]) => n + count, 0) === expected,
    'R5.32',
    `${what} reads back remaining: ${left.map(([p, n]) => `${p} ${n}`).join(', ') || 'no provider'}, expected ${expected} in all`,
  );
}

/** A `runner remove` that exited non-zero, with the core limit read right after it (or that read's error). */
export interface RemoveFailure {
  result: ExecResult;
  limit?: CoreLimit;
  limitError?: string;
  /** How many times the command ran; 2 after the one rerun. */
  tries: number;
}

/**
 * One `runner remove` command: `ok` when it exited 0 (`retried` keeps the rate-limited
 * first try when only the rerun passed), `rateLimited` when it failed under a GitHub rate
 * limit (its output names one, or the core limit read right after shows none left), and
 * `failed` otherwise.
 */
export type RemoveResult =
  | { ok: ExecResult; retried?: RemoveFailure }
  | { rateLimited: RemoveFailure }
  | { failed: RemoveFailure };

export interface RemoveDeps {
  /** `limitWaited`: the caller already waited for the core limit, so the command does not wait again. */
  ghNibfin(args: string[], opts?: { limitWaited?: boolean }): Promise<ExecResult>;
  readLimit(): Promise<CoreLimit>;
  /** Waits for the core reset when little is left; reports how long it waited. */
  waitForLimit(): Promise<{ waitedMs: number }>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

async function classify(deps: RemoveDeps, result: ExecResult, tries: number): Promise<RemoveResult> {
  if (result.code === 0) return { ok: result };
  const f: RemoveFailure = { result, tries };
  try {
    f.limit = await deps.readLimit();
  } catch (error) {
    f.limitError = message(error);
  }
  const limited = /rate limit/i.test(`${result.stdout}\n${result.stderr}`) || f.limit?.remaining === 0;
  return limited ? { rateLimited: f } : { failed: f };
}

/**
 * Runs one `runner remove` and classifies it. With `rerun`, a rate-limited try is run once
 * more after waiting: for the core reset when little is left, otherwise one minute, since
 * the limit hit was then a secondary one. Only a command that is safe to repeat after a
 * partial removal may set `rerun`. `limitWaited` applies to the first try only: the caller
 * waited for the limit right before it; a rerun waits through `waitForLimit` and runs normally.
 */
export async function removeStep(
  deps: RemoveDeps,
  args: string[],
  rerun: boolean,
  opts: { limitWaited?: boolean } = {},
): Promise<RemoveResult> {
  const first = await classify(deps, await deps.ghNibfin(args, opts.limitWaited ? { limitWaited: true } : undefined), 1);
  if (!rerun || !('rateLimited' in first)) return first;
  deps.log(`gh nibfin ${args.join(' ')} failed under a GitHub rate limit; waiting for the limit, then running it once more`);
  if ((await deps.waitForLimit()).waitedMs === 0) await deps.sleep(MINUTE_MS);
  const second = await classify(deps, await deps.ghNibfin(args), 2);
  return 'ok' in second ? { ok: second.ok, retried: first.rateLimited } : second;
}

const limitText = (f: RemoveFailure) =>
  f.limit ? describeLimit(f.limit) : `the limit could not be read (${f.limitError ?? 'no read'})`;

/**
 * The one not-reached entry for the checks that depend on a failed `runner remove`: the
 * command's own failure, the limit read right after it, and the checks left out.
 */
export function notReachedEntry(command: string, r: Exclude<RemoveResult, { ok: ExecResult }>, left: string[]): string {
  const f = 'rateLimited' in r ? r.rateLimited : r.failed;
  const tries = f.tries > 1 ? ` (on its rerun after a rate-limited try)` : '';
  const why =
    'rateLimited' in r
      ? `failed under a GitHub rate limit${tries}, exiting ${f.result.code}: ${tail(f.result, 400)}`
      : `failed${tries} while the limit had room, exiting ${f.result.code} (the R5.31 failure)`;
  return `${command} ${why}; limit read after it: ${limitText(f)}; so these checks were not reached: ${left.join(', ')}`;
}

/** One read of the hold's job, or that read's error. */
export type HoldRead = HoldJob | { error: string };

const describeHoldRead = (r: HoldRead) =>
  'error' in r
    ? `could not be read (${r.error})`
    : `${r.status}${r.conclusion === null ? '' : ` with ${r.conclusion}`} (started_at ${r.startedAt ?? 'none'}, completed_at ${r.completedAt ?? 'none'})`;

const inProgress = (r: HoldRead | undefined) => r !== undefined && !('error' in r) && r.status === 'in_progress';

/** The result of a Job that ended in any other way than by finishing its work; undefined for every other read. */
const stoppedWith = (r: HoldRead): string | undefined =>
  !('error' in r) && r.status === 'completed' && r.conclusion !== 'success' ? (r.conclusion ?? 'no result') : undefined;

/**
 * Whether the removal of the last slot waited for the busy Job (Proposal R5.32). `before` has the
 * hold's job right before each try of the command, and `after` right after the last one. The Job
 * must have been running when the command that removed the slot started; otherwise there was
 * nothing to wait for, and that is never a pass.
 */
export function judgeBusyLast(o: {
  hold: Pick<Hold, 'repo' | 'issue' | 'jobId' | 'host'>;
  before: HoldRead[];
  after: HoldRead;
  command: string;
}): { finished: true } | { problem: string } | { entry: string } {
  const { after, command } = o;
  const hold = describeHold(o.hold);
  const entry = (why: string) => ({ entry: `${hold} ${why}; so this check was not reached: the busy Job finishes before its slot is removed (R5.32)` });
  if (!inProgress(o.before[0])) return entry(`was not running right before ${command}: ${o.before[0] ? describeHoldRead(o.before[0]) : 'it was not read'}`);
  const stopped = stoppedWith(after);
  if (stopped !== undefined)
    return { problem: `${command} stopped the busy Job instead of waiting for it: ${hold} ended with ${stopped}, expected success` };
  if (inProgress(after)) return { problem: `${command} returned without waiting for the busy Job: ${hold} is still ${describeHoldRead(after)}` };
  if ('error' in after) return entry(`could not be read right after ${command} (${after.error})`);
  const last = o.before.at(-1) as HoldRead;
  if (!inProgress(last)) return entry(`ended before the rerun of ${command} that removed the slot: ${describeHoldRead(last)}`);
  return { finished: true };
}

/** One read of the Worker's host counts, or that read's error. */
export type LiveRead = LiveHosts | { error: string };

/**
 * Whether the Worker has exactly this one host fewer than before the last removal (Proposal R5.32,
 * R6.33). The counts are read without the host's key, which no longer works after its revocation.
 * `listed` says that the Worker had this host before, without which a lower count proves nothing.
 */
export function judgeRevoked(o: {
  name: string;
  worker: string;
  listed: boolean;
  listing: string;
  before: LiveRead;
  after: LiveRead;
}): { revoked: true } | { problem: string } | { entry: string } {
  const entry = (why: string) => ({ entry: `${why}; so this check was not reached: the Worker ${o.worker} has the host ${o.name} no more (R5.32, R6.33)` });
  if (!o.listed) return entry(`before the last removal ${o.listing}`);
  if ('error' in o.before) return entry(`before the last removal, ${o.before.error}`);
  if ('error' in o.after) return entry(`after the last removal, ${o.after.error}`);
  if (o.after.total === o.before.total - 1) return { revoked: true };
  return {
    problem: `the Worker ${o.worker} had ${o.before.total} registered host(s) before the last removal and has ${o.after.total} after it, expected ${o.before.total - 1} without the revoked host ${o.name}`,
  };
}

/** Whether the output confirms the revocation of this host's key: `[confirmed] revoke host key <name>: …`. */
export const confirmsRevocation = (output: string, name: string): boolean =>
  output.split(/\r?\n/).some((l) => `${l.trim()}:`.startsWith(`[confirmed] revoke host key ${name}:`));

/** The core-limit wait made before the hold started, as a reason names it. */
function describeHoldWait(w: CoreLimitWaited): string {
  if (!w.read) return `before the hold the core REST limit could not be read (${w.readError ?? 'no read'}), so it did not wait`;
  if (w.waitedMs > 0)
    return `before the hold it waited ${Math.ceil(w.waitedMs / 1000)} s for the core REST limit (read: ${describeLimit(w.read)})`;
  return `before the hold it did not wait for the core REST limit (read: ${describeLimit(w.read)})`;
}

/**
 * Whether the hold's Job was busy for the whole first `runner remove`: its reads right
 * before and right after the command both show `in_progress`, so the two reads bracket the
 * remove without comparing Podman's clock with the harness's. Otherwise the idle-first checks
 * (`left`) mean nothing, since every slot was then idle, and the one entry names
 * the hold's job and its host, the job at each read, when the remove ran, the limit wait
 * before the hold, and that the remove itself did not wait. It carries no rule id, so
 * `outcomeOf` reports it as a precondition not reached.
 */
export function holdAcrossRemove(o: {
  hold: Pick<Hold, 'repo' | 'issue' | 'jobId' | 'host'>;
  before: HoldRead;
  after: HoldRead;
  removeStartedAt: string;
  removeEndedAt: string;
  limit: CoreLimitWaited;
  command: string;
  left: string[];
}): { across: true } | { entry: string } {
  if (inProgress(o.before) && inProgress(o.after)) return { across: true };
  return {
    entry:
      `${describeHold(o.hold)} was not seen busy for the whole ${o.command}: ` +
      `right before it the job was ${describeHoldRead(o.before)}, right after it ${describeHoldRead(o.after)}; ` +
      `the remove ran from ${o.removeStartedAt} to ${o.removeEndedAt}; ${describeHoldWait(o.limit)}; ` +
      `the remove itself did not wait for the limit; so these checks were not reached: ${o.left.join(', ')}`,
  };
}

/**
 * Destructive: removes every slot of nibfin-host and the login volume, so it runs last. The
 * `nibfin` teardown then finds no slot left.
 *
 * The hold needs every slot on `scripted`, and `runner remove` takes only `claude` slots, because no
 * option offers `scripted` (Proposal R8.26). So once the hold runs, the idle slots are moved to
 * `claude` in nibfin-host's settings, and after their removal the last one too. The running
 * nibfin-host keeps the slots it loaded until the command restarts it, and the Job runs on.
 */

export const runnerRemove: Scenario = {
  id: 'runner-remove',
  rules: ['R5.31', 'R5.32', 'R5.16', 'R5.89', 'R6.23', 'R6.33'],
  platforms: ['linux', 'windows'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const gh = ctx.github;
    const { execution } = ctx.sandbox;
    const facts = nibfinFacts(ctx);
    const run = hostRun(ctx);

    // The host after runner add, read before anything is removed. R5.16 names only
    // Windows here (scheduled task removed, .wslconfig kept); it names nothing on Linux.
    const windows = ctx.target.platform === 'windows';
    const setup = windows ? await readHostState(run, ctx.target.platform) : undefined;
    const before = facts.hostBefore.platform === 'windows' ? facts.hostBefore : undefined;
    const fresh = setup?.platform === 'windows' && before ? await seen(run, newTasks(before, setup)) : [];
    const found = startTasksToCheck({
      record: facts.startTask,
      present: setup?.platform === 'windows' ? setup.tasks : [],
      fresh,
    });
    // Diagnosis only, when nothing can be checked: start tasks that existed before runner add.
    // Filtered by name, since reading every scheduled task's detail is one host call per task.
    const older =
      'missing' in found && setup?.platform === 'windows' && before
        ? await seen(
            run,
            before.tasks.filter((t) => /podman/i.test(t) && setup.tasks.includes(t)),
          )
        : [];

    const notReached: string[] = [];
    let retriedNote = '';
    const deps: RemoveDeps = {
      // Every try runs with no Cloudflare credential and is judged, also one that fails (R5.89).
      ghNibfin: async (args, opts) => {
        const { result } = await ghNibfinWithoutCloudflare(ctx, args, opts);
        checkNoCloudflareLogin(c, args.join(' '), result);
        return result;
      },
      readLimit: () => readCoreLimit(gh),
      waitForLimit: () => waitForCoreLimit(gh, { log: ctx.log, what: 'running gh nibfin runner remove again' }),
      sleep,
      log: ctx.log,
    };
    const host = runnerHostOf(ctx);
    const { id } = await whoami(gh);
    await withRunnerHistory(gh, () => waitForIdleRunners(host));
    // Read before the hold, so it takes no time from the held Job. An error is judged with the Worker below.
    const gist = await readWorkerGist(gh).then(
      ({ record }) => ({ record }),
      (error: unknown) => ({ error: message(error) }),
    );
    // The only limit wait for both removals happens here, before the hold's Job starts: a wait
    // between the Job's start and a removal could outlast the Job and leave every slot idle
    // (R5.32). 1000 calls, twice the per-command default, leave room for the hold's Issue and its
    // status reads (one each 5 s for up to 10 min) plus the removals, which then run without
    // waiting again.
    const holdWait = await waitForCoreLimit(gh, {
      log: ctx.log,
      what: 'the busy hold Job and gh nibfin runner remove',
      minRemaining: 1000,
    });

    const hold = await startHold(host, execution, HOLD_SECONDS);
    try {
      const readJob = async (): Promise<HoldRead> => {
        try {
          return await readHoldJob(host, hold);
        } catch (error) {
          return { error: message(error) };
        }
      };
      // Every slot but one is removed while one is busy: the idle ones go first (R5.32), so the busy one is left.
      // Not rerun: after a partial removal, the same --count could take the busy slot.
      const idle = String(facts.runnerCount - 1);
      const oneCmd = `runner remove claude --count ${idle} --yes`;
      await slotsToClaude(host, 1);
      const jobBefore = await readJob();
      const removeStartedAt = new Date().toISOString();
      const one = await removeStep(deps, ['runner', 'remove', 'claude', '--count', idle, '--yes'], false, {
        limitWaited: true,
      });
      const removeEndedAt = new Date().toISOString();
      const jobAfter = await readJob();
      const idleFirst = 'the idle slots removed first while the busy one keeps its Job (R5.32)';
      const stopped = inProgress(jobBefore) ? stoppedWith(jobAfter) : undefined;
      if (stopped !== undefined)
        c.fail('R5.32', `${describeHold(hold)} ended with ${stopped} during ${oneCmd}, which must remove only idle slots`);
      if ('ok' in one) {
        checkRemaining(c, one.ok.stdout, 1, oneCmd);
        await c.part('R5.32', async () => {
          const status = await readHostStatus(host.ghNibfin);
          c.that(
            slotTotal(status) === 1,
            'R5.32',
            `after removing ${idle} of ${facts.runnerCount} slots while ${describeHold(hold)} was running, status reports ${slotTotal(status)} slot(s), expected the 1 busy one; ${hostText(status)}`,
          );
        });
        const holdState = holdAcrossRemove({
          hold,
          before: jobBefore,
          after: jobAfter,
          removeStartedAt,
          removeEndedAt,
          limit: holdWait,
          command: oneCmd,
          left: [idleFirst],
        });
        if ('entry' in holdState && stopped === undefined) notReached.push(holdState.entry);
      } else {
        if ('failed' in one) c.fail('R5.31', `${oneCmd} exited ${one.failed.result.code}: ${tail(one.failed.result)}`);
        notReached.push(notReachedEntry(oneCmd, one, ['its read-back of 1 remaining slot (R5.32)', idleFirst]));
      }

      // Removes every slot that is left, so it and its checks do not depend on the first removal.
      const allCmd = 'runner remove claude --delete-login --yes';
      await slotsToClaude(host);
      let worker = facts.nibfinHost?.worker ?? '';
      let listing: ReturnType<typeof workerListing>;
      try {
        const status = await readHostStatus(host.ghNibfin);
        checkWorkerOfGist(c, { command: allCmd, worker: status.nibfinHost?.worker, gist });
        worker = status.nibfinHost?.worker ?? worker;
        listing = workerListing(status);
      } catch (error) {
        const source = 'the Worker the nibfin step recorded (status could not be read before this command)';
        checkWorkerOfGist(c, { command: allCmd, worker, source, gist });
        listing = { text: `the Worker's hosts could not be read: ${message(error)}` };
      }
      const readLive = async (): Promise<LiveRead> => {
        try {
          return await readWorkerLive(fetch, { workerUrl: worker, ownerId: id }, ctx.signal);
        } catch (error) {
          return { error: message(error) };
        }
      };
      const liveBefore = await readLive();
      // Safe to run again after a partial removal, so a rate-limited try is rerun once. The hold is
      // read right before each try: during the wait for the limit its Job may end by itself.
      const jobsBefore: HoldRead[] = [];
      const all = await removeStep(
        {
          ...deps,
          ghNibfin: async (args, opts) => {
            jobsBefore.push(await readJob());
            return deps.ghNibfin(args, opts);
          },
        },
        ['runner', 'remove', 'claude', '--delete-login', '--yes'],
        true,
        { limitWaited: true },
      );
      if (!('ok' in all)) {
        if ('failed' in all) c.fail('R5.31', `${allCmd} exited ${all.failed.result.code}: ${tail(all.failed.result)}`);
        // Nothing below runs: every remaining check needs the removal to have succeeded.
        notReached.push(
          notReachedEntry(allCmd, all, [
            'its read-back of 0 remaining slots and the busy Job finished first (R5.32)',
            'no slot left (R5.31)',
            'nibfin-host stopped (R5.32) and its host key revoked (R5.32, R6.33)',
            'the login volume deleted (R6.23)',
            ...(windows ? ['the start task removed and .wslconfig kept (R5.16)'] : []),
          ]),
        );
        return outcomeOf(c, notReached, '');
      }
      if (all.retried) retriedNote = `; ${allCmd} passed on its rerun after one rate-limited try`;
      // The last removal may stop the podman machine, and the reads below need it.
      if (windows) await ctx.exec(['podman', 'machine', 'start']);
      const jobEnd = await readJob();
      const busy = judgeBusyLast({ hold, before: jobsBefore, after: jobEnd, command: allCmd });
      if ('problem' in busy) c.fail('R5.32', busy.problem);
      if ('entry' in busy) notReached.push(busy.entry);
      checkRemaining(c, all.ok.stdout, 0, allCmd);

      await c.part('R5.31', async () => {
        const status = await readHostStatus(host.ghNibfin);
        const h = status.nibfinHost;
        c.that(
          h !== undefined && h.installed !== null && slotTotal(status) === 0,
          'R5.31',
          `after ${allCmd}, status must report nibfin-host with 0 slots; it reports ${slotTotal(status)}; ${hostText(status)}`,
        );
        c.that(h?.service !== 'active', 'R5.32', `after the last slot was removed, ${hostUnit(id)} is ${h?.service}, expected it stopped; ${hostText(status)}`);
      });
      await c.part('R5.32', async () => {
        const argv = ['podman', 'container', 'exists', hostContainer(id)];
        const r = await tryExec(host.exec, argv);
        // Podman exits 1 for no such container, and with another code when it cannot tell.
        if (r.code !== 1)
          c.fail('R5.32', r.code === 0 ? `after the last slot was removed, the container ${hostContainer(id)} still exists` : `${argv.join(' ')} exited ${r.code}: ${tail(r, 300)}`);
      });
      // A rate-limited first try may have revoked the key already, and the rerun then has nothing to confirm.
      const output = [all.retried?.result, all.ok].map((r) => (r ? `${r.stdout}\n${r.stderr}` : '')).join('\n');
      c.that(
        confirmsRevocation(output, hold.host),
        'R6.33',
        `${allCmd} printed no line "[confirmed] revoke host key ${hold.host}": ${tail(all.ok)}`,
      );
      const revoked = judgeRevoked({
        name: hold.host,
        worker,
        listed: listing.online !== undefined,
        listing: listing.text,
        before: liveBefore,
        after: await readLive(),
      });
      if ('problem' in revoked) c.fail('R6.33', revoked.problem);
      if ('entry' in revoked) notReached.push(revoked.entry);

      const vols = await ctx.exec(['podman', 'volume', 'ls', '--format', '{{.Name}}']);
      c.that(
        vols.code === 0 &&
          !vols.stdout
            .split('\n')
            .map((s) => s.trim())
            .includes('nibfin-home-claude'),
        'R6.23',
        `the login volume nibfin-home-claude ${vols.code === 0 ? 'still exists' : `cannot be listed (${tail(vols, 200)})`} after --delete-login`,
      );

      if (windows) {
        const now = await readHostState(run, ctx.target.platform);
        if (setup?.platform !== 'windows' || now.platform !== 'windows')
          c.fail('R5.16', 'the Windows host state could not be read to check the last removal');
        else {
          if ('tasks' in found) {
            const still = found.tasks.filter((t) => now.tasks.includes(t));
            c.that(!still.length, 'R5.16', `the last Runner's removal left the scheduled task ${still.join(', ')}`);
          } else c.fail('R5.16', noStartTaskReason({ record: facts.startTask, missing: found.missing, fresh, older }));
          const w = wslconfigChanges(setup.wslconfig, now.wslconfig);
          c.that(
            !w.changed.length,
            'R5.16',
            `the last Runner's removal changed or removed .wslconfig keys (kept unchanged since runner add): ${w.changed.join(', ')}`,
          );
          c.that(
            !w.added.length,
            'R5.16',
            `the last Runner's removal added .wslconfig keys (kept unchanged since runner add): ${w.added.join(', ')}`,
          );
        }
      }
      // Already a failure above; waited for only so that no Job is left running.
      if (inProgress(jobEnd)) await c.part('R5.32', async () => void (await finishHold(host, hold)));
    } finally {
      await removeHold(host, hold);
    }
    const extra = windows ? ', removed the podman machine start scheduled task and kept .wslconfig unchanged' : '';
    return outcomeOf(
      c,
      notReached,
      `runner remove took the ${facts.runnerCount - 1} idle slot(s) first, waited for the busy one, read back 1 then 0, stopped nibfin-host, revoked its host key at the Worker the owner's gist names and deleted the login volume, with no Cloudflare login${extra}${retriedNote}`,
    );
  },
};
