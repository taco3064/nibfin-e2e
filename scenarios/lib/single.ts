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
  /** Set only with `onRun`: the commit checked out in the Job's container, when it could be read. */
  commit?: string;
}

/** The commit of a Job's checkout, or why it could not be read. */
export interface CommitRead {
  commit?: string;
  error?: string;
}

/** The first Job as `onRun` reports it, while it may still run. */
export interface JobPin extends CommitRead {
  job?: JobRef;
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
 *
 * With `onRun` the commit the Job works on is read once from its container as soon as it started
 * (no record, label or log names it), and `onRun` is then called once with the Job and that commit,
 * or with why the commit could not be read. The commit is also returned as `commit`.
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
    /** Called once, while the container's end is awaited, with the first Job and its commit or why that could not be read. */
    onRun?: (pin: JobPin) => void;
  },
): Promise<FirstJob> {
  if (opts.pause && opts.pauseWhenShaped) throw new Error('runFirstJob: pause and pauseWhenShaped cannot be combined');
  const issue = await openFixture(kit, repo, opts.title, TASK_BODY);
  opts.onOpen?.(issue);
  let commit: Promise<CommitRead> | undefined;
  const watch = watchJobContainers(kit, repo, issue, async (e, index) => {
    if (index !== 0) return;
    // Started before anything else: a Job that is refused ends within moments, and its container with it.
    if (opts.onRun) commit = readCommit(kit, e.id);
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
    const { onRun } = opts;
    // With onRun the Job is pinned while it may still run; the container's end is awaited alongside.
    const pinned = onRun
      ? (commit as Promise<CommitRead>).then((read) => (onRun({ ...(job ? { job } : {}), ...read }), read))
      : undefined;
    // Marked handled at once, as `shaped` is; Promise.all below still sees a rejection.
    pinned?.catch(() => {});
    const [, seen, read] = await Promise.all([
      watch.died(1, opts.deadlineMs, `the ${opts.stage} Job container of ${repo}#${issue} to end`),
      shaped,
      pinned,
    ]);
    const out: FirstJob = { issue, projection };
    if (seen) out.shaped = seen;
    if (read?.commit) out.commit = read.commit;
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

/**
 * The commit checked out in a running Job container. nibfin-host clones the repository before the
 * container starts, so a later write to main does not change it. Only a full commit id is taken
 * from the output, which the Job's own programs could influence. It never rejects.
 */
export async function readCommit(kit: Kit, container: string): Promise<CommitRead> {
  const argv = ['podman', 'exec', container, 'git', '-C', '/workspace', 'rev-parse', 'HEAD'];
  const r = await tryExec(kit.exec, argv);
  if (r.code !== 0) return { error: `the commit of the Job could not be read: ${argv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}` };
  const commit = r.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) return { error: `the commit of the Job could not be read: ${argv.join(' ')} did not print a 40-digit commit id` };
  return { commit };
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
