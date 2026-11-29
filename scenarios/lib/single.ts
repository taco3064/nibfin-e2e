import { AGENT_STAGES, parseStageTitle, stageRuns } from './analysis.ts';
import type { Run } from './analysis.ts';
import { watchJobContainers } from './containers.ts';
import type { Projection } from './containers.ts';
import { TASK_BODY } from './files.ts';
import { addLabel, comments, issueState, labels, openFixture } from './fixture.ts';
import type { Comment } from './fixture.ts';
import { jobLog, localStageJobs } from './joblog.ts';
import type { StageJob } from './joblog.ts';
import { message } from './kit.ts';
import type { Kit } from './kit.ts';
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

/** Where a first Job's run was learned: its container's projection, or the Issue's stage runs. */
export interface FirstRun {
  id: string;
  repo: string;
  from: 'container' | 'issue runs';
}

export interface FirstJob {
  issue: number;
  /** The projection taken when the container started; undefined when it was already gone. */
  projection?: Projection;
  /**
   * The first Job's run: from the projection when it names a run id whose title names an agent
   * stage of this Issue, otherwise looked up from the Issue's stage runs (findStageRun);
   * undefined when neither gave one.
   */
  run?: FirstRun;
  log?: { job: StageJob; text: string; secretFound: boolean };
  /** Why the log could not be read, when it could not. */
  logError?: string;
  /** Set only with pauseWhenShaped: what the wait saw when the Issue showed `shaped`. */
  shaped?: ShapedSeen;
}

/** How long after the Shape Job container ended `shaped` may still appear: the bound for a Job's results showing on GitHub. */
export const SHAPED_GRACE = DEADLINE.jobLog;

/** How often the published-Shape wait re-reads the Issue's labels. */
const SHAPED_INTERVAL = 10_000;

/**
 * Opens a fixture Issue and waits, on container events, for its first Job container to
 * start and end, then reads that Job's log. The Job's run comes from the container's
 * projection when the run's title names an agent stage of this Issue; when the container was
 * gone before it could be inspected, or its run is titled for another Issue or no agent stage
 * (or its title cannot be read), it is looked up from the Issue's stage runs (findStageRun). With `pause`, `pause` is added as soon as the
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
    const [, seen] = await Promise.all([
      watch.died(1, opts.deadlineMs, `the ${opts.stage} Job container of ${repo}#${issue} to end`),
      shaped,
    ]);
    const out: FirstJob = { issue, projection };
    if (seen) out.shaped = seen;
    const runRepo = projection?.runRepo ?? kit.sandbox.execution;
    // Why the container's run is not used: undefined when it names an agent stage run of this Issue.
    const notOwn = projection?.runId
      ? await notOwnRun(kit, runRepo, projection.runId, repo, issue)
      : 'the container was gone before it could be inspected';
    if (projection?.runId && notOwn === undefined) out.run = { id: projection.runId, repo: runRepo, from: 'container' };
    else {
      // A short Job can end before its container is inspected, and a run id read from a container is used only for its own Issue.
      try {
        out.run = { ...(await findStageRun(kit, repo, issue)), from: 'issue runs' };
      } catch (error) {
        out.logError = `${notOwn}, and its run could not be found from the Issue's runs: ${message(error)}`;
      }
    }
    if (out.run) {
      try {
        out.log = await jobLog(kit, out.run.repo, out.run.id, `${opts.file}-${issue}`);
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
 * Why the run a Job container reported is not the run of an agent stage of `issueRepo#issue`,
 * read from the run's title; undefined when it is. A failed read is a reason too.
 */
async function notOwnRun(
  kit: Kit,
  runRepo: string,
  runId: string,
  issueRepo: string,
  issue: number,
): Promise<string | undefined> {
  let title: string;
  try {
    const { data } = await kit.github.rest<{ display_title?: string }>(
      'GET',
      `/repos/${runRepo}/actions/runs/${encodeURIComponent(runId)}`,
    );
    title = String(data.display_title ?? '');
  } catch (error) {
    return `the title of the container's run ${runId} could not be read (${message(error)})`;
  }
  const t = parseStageTitle(title);
  if (t && t.repo === issueRepo && t.issue === issue && AGENT_STAGES.includes(t.stage)) return undefined;
  return `the container's run ${runId} is titled ${JSON.stringify(title)}, not an agent stage of ${issueRepo}#${issue}`;
}

/** How often findStageRun re-lists the execution repository's runs. */
const RUN_LOOKUP_INTERVAL = 10_000;

/** GitHub's `created` filter takes whole seconds. */
const filterTime = (iso: string) => new Date(Date.parse(iso)).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * The first agent stage run of `issueRepo#issue` with its stage Job, for a Job whose container
 * ended before it could be inspected or reported another Issue's run. Lists the execution
 * repository's runs created at or after the Issue's `created_at` (GitHub's own time, so the
 * host clock does not matter) and keeps only the agent stage runs titled for this repository and
 * Issue (route and finish runs and every other Issue's runs are left out). Walking them oldest
 * first, it returns the first whose Jobs list exactly one Job on a local Runner. Re-lists every
 * RUN_LOOKUP_INTERVAL up to DEADLINE.jobLog, since a run, or its stage Job, can show late; then
 * throws naming the Issue, every run seen by id and title, and the Jobs last read for each of
 * this Issue's runs. It only reads.
 */
export async function findStageRun(kit: Kit, issueRepo: string, issue: number): Promise<{ id: string; repo: string }> {
  const exec = kit.sandbox.execution;
  const { data } = await kit.github.rest<{ created_at?: string }>('GET', `/repos/${issueRepo}/issues/${issue}`);
  if (!data.created_at || Number.isNaN(Date.parse(data.created_at)))
    throw new Error(`${issueRepo}#${issue} names no creation time`);
  const created = encodeURIComponent('>=' + filterTime(data.created_at));
  let seen: { id: number; display_title: string }[] = [];
  /** The Jobs last read for each of this Issue's runs, by run id. */
  const jobsSeen = new Map<number, string>();
  try {
    return await remoteWait(
      kit,
      `a stage run of ${issueRepo}#${issue} in ${exec}`,
      DEADLINE.jobLog,
      RUN_LOOKUP_INTERVAL,
      async () => {
        const runs = await kit.github.list<Omit<Run, 'repo'>>(`/repos/${exec}/actions/runs?created=${created}`, 'workflow_runs');
        seen = runs;
        const mine = stageRuns(
          runs.map((r) => ({ ...r, repo: exec })),
          exec,
          issueRepo,
          issue,
          AGENT_STAGES,
        );
        for (const r of mine) {
          // A failed Jobs read of one run does not end the lookup; it is named if nothing is found.
          const read = await localStageJobs(kit, exec, String(r.id)).catch((error: unknown) => ({
            local: [],
            seen: `Jobs could not be read (${message(error)})`,
          }));
          jobsSeen.set(r.id, read.seen);
          if (read.local.length === 1) return { id: String(r.id), repo: exec };
        }
        return undefined;
      },
    );
  } catch (error) {
    const each = seen.map((r) => {
      const jobs = jobsSeen.get(r.id);
      return `run ${r.id} ${JSON.stringify(r.display_title)}${jobs === undefined ? '' : `: ${jobs}`}`;
    });
    throw new Error(`${message(error)}; runs seen: ${each.join(', ') || 'none'}`, { cause: error });
  }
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
