import { untilAborted } from '../../src/abort.ts';
import type { ExecResult, Running } from '../../src/host/exec.ts';
import { tail } from './check.ts';
import { watchJobContainers } from './containers.ts';
import type { Projection } from './containers.ts';
import { TASK_BODY } from './files.ts';
import { addLabel, comments, issueState, labels, openFixture } from './fixture.ts';
import type { Comment } from './fixture.ts';
import { jobLog, jobRefOf } from './joblog.ts';
import type { JobLog, JobRef } from './joblog.ts';
import { message } from './kit.ts';
import type { Kit } from './kit.ts';
import { tryExec } from './vm.ts';
import { DEADLINE, remoteWait } from './waits.ts';

/** What the published-Shape wait saw when the Issue first showed `shaped`. */
export interface ShapedSeen {
  /** kit.now() when the labels showing `shaped` were read. */
  at: number;
  /** The labels of that read. */
  labels: string[];
  /** The Issue's comments, read together with adding `pause`; undefined when that read failed. */
  comments?: Comment[];
  /** Why that comments read failed, when it did. */
  commentsError?: string;
}

export interface FirstJob {
  issue: number;
  /** The projection taken when the container started; undefined when it was already gone. */
  projection?: Projection;
  /** The first Job, from the labels of its container's `start` event; undefined when they named no job. */
  job?: JobRef;
  log?: JobLog;
  /** Why the log could not be read, when it could not. */
  logError?: string;
  /** Set only with pauseWhenShaped: what the wait saw when the Issue showed `shaped`. */
  shaped?: ShapedSeen;
}

/** The commit of a Job's checkout, or why it could not be read. */
export interface CommitRead {
  commit?: string;
  error?: string;
  /** Set with `error` when git found no workspace in the container, as in a Job that clones nothing. */
  noWorkspace?: true;
}

/** How long after the Shape Job container ended `shaped` may still appear: the bound for a Job's results showing on GitHub. */
export const SHAPED_GRACE = DEADLINE.jobLog;

/** How often the published-Shape wait re-reads the Issue's labels. */
const SHAPED_INTERVAL = 10_000;

/**
 * Opens a fixture Issue and waits, on container events, for its first Job container to
 * start and end, then reads that Job's log. The Job's id comes from the labels of the container's
 * `start` event, so it is known also when the container was gone before it could be inspected. With `pause`, `pause` is added as soon as the
 * container starts, so no later stage follows. With `pauseWhenShaped`, no `pause` is added
 * while the Shape runs: once the container started, the Issue's labels are re-read until it
 * shows `shaped` (the Shape was published), and only then is `pause` added, so no later
 * stage follows; the labels of that read and the comments read with adding `pause` are
 * returned as `shaped`, so checks can judge the Issue as published, not as it is later. That
 * wait fails early when the Issue gets `pending`, or when the container
 * ended and no `shaped` followed within SHAPED_GRACE. The two options cannot be combined.
 */
export async function runFirstJob(
  kit: Kit,
  repo: string,
  opts: {
    title: string;
    file: string;
    deadlineMs: number;
    stage: string;
    pause?: boolean;
    pauseWhenShaped?: boolean;
    onOpen?: (issue: number) => void;
    /** Called once when the first Job container started (after `pause` was added, with `pause`). */
    onStarted?: () => void;
  },
): Promise<FirstJob> {
  if (opts.pause && opts.pauseWhenShaped) throw new Error('runFirstJob: pause and pauseWhenShaped cannot be combined');
  const issue = await openFixture(kit, repo, opts.title, TASK_BODY);
  opts.onOpen?.(issue);
  const watch = watchJobContainers(kit, repo, issue, async (_e, index) => {
    if (index !== 0) return;
    if (opts.pause) await addLabel(kit, repo, issue, 'pause');
    opts.onStarted?.();
  });
  let over = false;
  try {
    const start = await watch.started(
      1,
      opts.deadlineMs,
      `the ${opts.stage} Job container of ${repo}#${issue} to start`,
    );
    const ended = () => watch.events.some((e) => e.kind === 'died' && e.id === start.id);
    const shaped = opts.pauseWhenShaped
      ? pauseWhenShaped(kit, repo, issue, opts.deadlineMs, ended, () => over)
      : undefined;
    // Marked handled at once, so a rejection while the projection is read is not unhandled; Promise.all below still sees it.
    shaped?.catch(() => {});
    const projection = await watch.projection(start.id);
    const job = jobRefOf(start, repo, issue);
    const [, seen] = await Promise.all([
      watch.died(1, opts.deadlineMs, `the ${opts.stage} Job container of ${repo}#${issue} to end`),
      shaped,
    ]);
    const out: FirstJob = { issue, projection };
    if (seen) out.shaped = seen;
    if (!job) out.logError = `the labels of the Job container ${start.id} name no job id, so its host log is not reachable`;
    else {
      out.job = job;
      try {
        out.log = await jobLog(kit, job, `${opts.file}-${issue}`);
      } catch (error) {
        out.logError = message(error);
      }
    }
    return out;
  } catch (error) {
    throw new Error(`${message(error)}; ${await issueState(kit, repo, issue)}`, { cause: error });
  } finally {
    over = true;
    watch.stop();
  }
}

/** What bounds a commit read, and the stoppable child process it runs as. */
export interface CommitBound {
  timeoutMs: number;
  start: (argv: string[]) => Running;
  /** Ends the read at once, as `kit.signal` does. */
  signal?: AbortSignal;
}

const FULL_ID = /^[0-9a-f]{40}$/;
const unread = (why: string): CommitRead => ({ error: `the commit of the Job could not be read: ${why}` });

/** What git prints, with exit code 128, when `/workspace` holds no checkout or does not exist. */
const NO_WORKSPACE = /not a git repository|cannot change to '\/workspace'/;

/** Judges what the read's command left: only an output that is exactly one full commit id is taken. */
function judgeCommit(argv: string[], r: ExecResult): CommitRead {
  if (r.code !== 0) {
    const out = unread(`${argv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}`);
    if (r.code === 128 && NO_WORKSPACE.test(r.stderr + r.stdout)) out.noWorkspace = true;
    return out;
  }
  const commit = r.stdout.trim();
  if (!FULL_ID.test(commit)) return unread(`${argv.join(' ')} did not print a 40-digit commit id`);
  return { commit };
}

/**
 * The commit checked out in a running Job container. Where nibfin-host cloned the repository before
 * the container started, a later write to main does not change it; a container without a checkout
 * gives an error marked `noWorkspace`. Only a full commit id is taken
 * from the output, which the Job's own programs could influence. It never rejects. Without `bound`
 * the read waits as long as the command runs. With it, the command runs as a child that is stopped
 * once it ended, once `timeoutMs` passed, or at once when `kit.signal` or `bound.signal` aborts; a
 * read ended by the time or by an abort gives an error naming the command and how long it waited.
 */
export async function readCommit(kit: Kit, container: string, bound?: CommitBound): Promise<CommitRead> {
  const argv = ['podman', 'exec', container, 'git', '-C', '/workspace', 'rev-parse', 'HEAD'];
  if (!bound) return judgeCommit(argv, await tryExec(kit.exec, argv));
  try {
    return await boundedRead(kit, argv, bound);
  } catch (error) {
    return unread(`${argv.join(' ')}: ${message(error)}`);
  }
}

async function boundedRead(kit: Kit, argv: string[], { timeoutMs, start, signal }: CommitBound): Promise<CommitRead> {
  const abort = AbortSignal.any(signal ? [kit.signal, signal] : [kit.signal]);
  const began = kit.now();
  if (abort.aborted) return unread(`${argv.join(' ')} was not started: ${message(abort.reason)}`);
  const timeout = AbortSignal.timeout(timeoutMs);
  const child = start(argv);
  // A pattern that never matches: the wait ends only when the child does (or could not run). Its own
  // timeout is set past `timeout`, which is what bounds the read.
  const ended = child.waitFor(/(?!)/, timeoutMs + 1000).then(
    () => '',
    (error: unknown) => message(error),
  );
  ended.catch(() => {});
  let how = '';
  try {
    how = await untilAborted(ended, AbortSignal.any([abort, timeout]));
  } catch {
    // Timed out or aborted; the signals say which.
  }
  const stopped = abort.aborted || timeout.aborted;
  const r = await child.stop();
  if (!stopped) return how.startsWith('cannot run ') ? unread(`${argv.join(' ')}: ${how}`) : judgeCommit(argv, r);
  // A child stopped right after it printed the whole id still counts.
  const commit = r.stdout.trim();
  if (FULL_ID.test(commit)) return { commit };
  if (abort.aborted)
    return unread(`${argv.join(' ')} was stopped after ${Math.round((kit.now() - began) / 1000)} s: ${message(abort.reason)}`);
  return unread(`${argv.join(' ')} printed no commit within ${Math.round(timeoutMs / 1000)} s`);
}

/**
 * Re-reads the Issue's labels until it shows `shaped`, then adds `pause` at once, reading the
 * comments together with it, and returns that read's labels, its time and those comments. A
 * failed comments read is recorded as `commentsError` and does not fail the wait. Fails at once on
 * `pending`, when the Shape Job ended (`ended`) and no `shaped` followed within SHAPED_GRACE,
 * or when the call that started the wait is over (`over`). Its bound is the Shape deadline
 * plus the grace, so it never runs until the harness's stall check.
 */
async function pauseWhenShaped(
  kit: Kit,
  repo: string,
  issue: number,
  deadlineMs: number,
  ended: () => boolean,
  over: () => boolean,
): Promise<ShapedSeen> {
  let endedAt: number | undefined;
  return remoteWait<ShapedSeen>(
    kit,
    `the Shape of ${repo}#${issue} to be published (shaped)`,
    deadlineMs + SHAPED_GRACE,
    SHAPED_INTERVAL,
    async () => {
      if (over()) throw new Error(`the wait for the Shape of ${repo}#${issue} ended with its run`);
      const l = await labels(kit, repo, issue);
      if (l.includes('pending')) throw new Error(`the Shape of ${repo}#${issue} ended with pending`);
      if (l.includes('shaped')) {
        const seen: ShapedSeen = { at: kit.now(), labels: l };
        // `pause` is requested before any other read; the comments are read alongside it.
        const [, read] = await Promise.all([
          addLabel(kit, repo, issue, 'pause'),
          comments(kit, repo, issue).then(
            (cs) => ({ cs }),
            (error: unknown) => ({ error: message(error) }),
          ),
        ]);
        if ('cs' in read) seen.comments = read.cs;
        else seen.commentsError = read.error;
        return seen;
      }
      if (ended()) {
        endedAt ??= kit.now();
        if (kit.now() - endedAt > SHAPED_GRACE)
          throw new Error(
            `the Shape Job of ${repo}#${issue} ended and no shaped followed within ${Math.round(SHAPED_GRACE / 1000)} s`,
          );
      }
      return undefined;
    },
  );
}
