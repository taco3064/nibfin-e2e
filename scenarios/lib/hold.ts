import { redact as redactPatterns } from './check.ts';
import { redact as redactValues } from './checks.ts';
import { containerHistory, runningJobContainers } from './containers.ts';
import type { JobContainer } from './containers.ts';
import { TASK_BODY } from './files.ts';
import { addLabel, close, openFixture } from './fixture.ts';
import { hostText, readHostStatus } from './host-status.ts';
import type { HostStatus } from './host-status.ts';
import { readHostLog } from './issue-jobs.ts';
import { message } from './kit.ts';
import type { Kit } from './kit.ts';
import { isoOf } from './runners.ts';
import type { RunnerHost } from './runners.ts';
import { withScript } from './script.ts';
import { remoteWait } from './waits.ts';

/**
 * One Runner slot kept busy without an AI: a fixture Issue whose `scripted` Shape only waits
 * (Proposal R8.26) and which has `pause`, so no later stage takes the slot again.
 */
export interface Hold {
  repo: string;
  issue: number;
  /** The Nibfin job that holds the slot, and its container. */
  jobId: string;
  container: string;
  /** The name of the nibfin-host that runs it. */
  host: string;
  startedAt: string;
  seconds: number;
  /**
   * When `pause` was added, once the job's host log showed the Shape Author under way. It is on the
   * harness clock, while `startedAt` and a job's `completedAt` are on Podman's.
   */
  pausedAt: string;
}

/** The hold's job as one read saw it. */
export interface HoldJob {
  status: 'in_progress' | 'completed';
  /** Null while it runs, then `success` for exit code 0 and otherwise `exit code <n>`. */
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

const MIN = 60_000;
/** How long the hold's job may take to start: the Issue's route job runs first. */
const START_DEADLINE = 10 * MIN;
/** How long a started job may take until its host log shows the Shape Author under way. */
const UNDER_WAY_DEADLINE = 5 * MIN;
/** How long the job may take beyond its delay. */
const END_GRACE = 10 * MIN;

const iso = (ms: number | undefined) => (ms === undefined ? null : isoOf(ms));

/** The title of a hold's Issue, which `status` may print. */
export const holdTitle = (seconds: number) => `e2e hold: keep one Runner slot busy for ${seconds} s`;

/** The hold as messages name it. */
export const describeHold = (h: Pick<Hold, 'repo' | 'issue' | 'jobId' | 'host'>) =>
  `the hold job ${h.jobId} of ${h.repo}#${h.issue} on ${h.host}`;

/** Whole seconds from `from` to `to`, or undefined when either is missing or not a time. */
export const secondsBetween = (from: string | undefined, to: string | null | undefined) => {
  const a = from ? Date.parse(from) : Number.NaN;
  const b = to ? Date.parse(to) : Number.NaN;
  return Number.isNaN(a) || Number.isNaN(b) ? undefined : Math.round((b - a) / 1000);
};

/**
 * Describes how a completed hold ended before its scripted delay (its container ran for less than
 * `seconds`), or returns undefined when it did not: still running, no known end, or ended after
 * its delay.
 */
export function earlyEnd(hold: Hold, job: HoldJob): string | undefined {
  if (job.status !== 'completed' || !job.completedAt) return undefined;
  const start = Date.parse(hold.startedAt);
  const end = Date.parse(job.completedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end - start >= hold.seconds * 1000) return undefined;
  return `its container started at ${hold.startedAt} and ended (${job.conclusion}) at ${job.completedAt}, so it ran ${secondsBetween(hold.startedAt, job.completedAt)} s of its scripted ${hold.seconds} s; pause was added at ${hold.pausedAt} (harness clock)`;
}

/** Why a hold cannot start: it must never run on a real AI, so every slot has to be on `scripted`. */
export function slotProblem(status: HostStatus): string | undefined {
  const slots = (status.nibfinHost?.slots ?? []).filter((s) => s.total > 0);
  if (slots.length && slots.every((s) => s.provider === 'scripted')) return undefined;
  return `the hold fixture needs every Runner slot on scripted: ${hostText(status)}`;
}

// eslint-disable-next-line no-control-regex -- ANSI escape sequences are control characters
const withoutAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

/**
 * Whether a job's host log names the Shape Author, the role whose scripted run is the delay. The
 * Shape stage names it only after it has checked that it may run, so a `pause` added from then on
 * no longer keeps the delay from happening (Proposal R4.12). Only the role's name counts, not the
 * wording around it.
 */
export const shapeAuthorSeen = (log: string) => /\bshape author\b/i.test(withoutAnsi(log));

/** The last whole lines of a log, at most 5 lines and 600 characters, as a message quotes them. */
function lastLines(log: string): string {
  const lines = log.split(/\r?\n/).filter((l) => l.trim()).slice(-5);
  while (lines.length > 1 && lines.join(' | ').length > 600) lines.shift();
  const text = lines.join(' | ');
  return text.length > 600 ? `…${text.slice(-600)}` : text;
}

/**
 * One read of a job's host log: whether it shows the Shape Author, and what to quote of it. A failed
 * read is described and not thrown. Harness secret values and token patterns are removed before
 * anything is cut.
 */
async function readAuthorLog(host: RunnerHost & Pick<Kit, 'secrets'>, jobId: string): Promise<{ seen: boolean; read: string }> {
  const secrets = host.secrets();
  const hide = (text: string) => redactPatterns(redactValues(text, secrets));
  // Secret values leave the command's output already here, as a failed read cuts it for its message.
  const exec: RunnerHost['exec'] = async (argv, options) => {
    const r = await host.exec(argv, options);
    return { ...r, stdout: redactValues(r.stdout, secrets), stderr: redactValues(r.stderr, secrets) };
  };
  try {
    const log = await readHostLog({ exec, github: host.github, profile: host.profile }, jobId);
    const lines = lastLines(hide(withoutAnsi(log)));
    return { seen: shapeAuthorSeen(log), read: lines ? `host log lines: ${lines}` : 'an empty host log' };
  } catch (error) {
    return { seen: false, read: `the host log could not be read: ${hide(message(error))}` };
  }
}

/**
 * Keeps one slot busy for at least `seconds`: opens a fixture Issue whose Shape delays that long,
 * waits until nibfin-host lists its Shape job as running and its container started, then until the
 * job's host log shows the Shape Author under way, and only then adds `pause`: added earlier, it
 * can keep the Shape stage from being entered, and the job then ends without its delay. It refuses
 * before any write unless every slot is on `scripted`. When a step after opening the Issue fails,
 * also because the job ended first or its log never showed the Shape Author, the Issue is closed and
 * the error names the state last read.
 */
export async function startHold(host: RunnerHost & Pick<Kit, 'secrets'>, repo: string, seconds: number): Promise<Hold> {
  const problem = slotProblem(await readHostStatus(host.ghNibfin));
  if (problem) throw new Error(problem);
  const body = withScript(TASK_BODY, { 'shape-author': { delay: seconds } });
  // A minute earlier, so a small difference between the host's clock and Podman's loses no event.
  const since = host.now() - MIN;
  const issue = await openFixture(host, repo, holdTitle(seconds), body);
  let last = 'nothing was read';
  try {
    const started = await remoteWait(host, `the Shape job of the hold ${repo}#${issue} to start`, START_DEADLINE, 5000, async () => {
      const status = await readHostStatus(host.ghNibfin);
      last = hostText(status);
      const job = status.nibfinHost?.jobs.find((j) => j.repo === repo && j.issue === issue && j.stage === 'shape');
      if (job?.state !== 'running') return undefined;
      const c = (await containerHistory(host.exec, repo, since)).find((x) => x.job === job.id);
      if (c?.exitCode !== undefined) {
        last += `; its container ${c.container} started at ${iso(c.startedAt) ?? 'an unknown time'} and ended at ${iso(c.endedAt) ?? 'an unknown time'}`;
        throw new Error(`the hold job ${job.id} of ${repo}#${issue} ended at once with exit code ${c.exitCode}`);
      }
      if (c?.startedAt === undefined) return undefined;
      return {
        repo,
        issue,
        jobId: job.id,
        container: c.container,
        host: status.nibfinHost?.name ?? 'a nibfin-host without a name',
        startedAt: isoOf(c.startedAt),
        seconds,
      };
      // pausedAt is added below, once the label exists.
    });
    const container = `its container ${started.container}, started at ${started.startedAt}`;
    const what = `the host log of ${describeHold(started)} to show its scripted Shape Author under way (${container}, is still running)`;
    last = 'the host log was not read';
    await remoteWait(host, what, UNDER_WAY_DEADLINE, 5000, async () => {
      const c = (await containerHistory(host.exec, repo, since)).find((x) => x.container === started.container);
      const log = await readAuthorLog(host, started.jobId);
      last = log.read;
      if (c?.exitCode !== undefined)
        throw new Error(
          `${describeHold(started)} ended before its scripted Shape Author was seen under way: ${container}, ended (exit code ${c.exitCode}) at ${iso(c.endedAt) ?? 'an unknown time'}`,
        );
      return log.seen ? true : undefined;
    });
    await addLabel(host, repo, issue, 'pause');
    return { ...started, pausedAt: isoOf(host.now()) };
  } catch (error) {
    const closed = await close(host, repo, issue).then(
      () => '',
      (e: unknown) => `; closing ${repo}#${issue} failed too: ${message(e)}`,
    );
    throw new Error(`${message(error)}; last read: ${last}${closed}`, { cause: error });
  }
}

/** The hold's container in Podman's event log; its `died` event gives the end also after the container was removed. */
async function endOf(host: RunnerHost, hold: Hold): Promise<JobContainer | undefined> {
  const history = await containerHistory(host.exec, hold.repo, Date.parse(hold.startedAt) - MIN);
  return history.find((c) => c.container === hold.container && c.exitCode !== undefined);
}

const completed = (hold: Hold, c: JobContainer): HoldJob => ({
  status: 'completed',
  conclusion: c.exitCode === 0 ? 'success' : `exit code ${String(c.exitCode)}`,
  startedAt: hold.startedAt,
  completedAt: iso(c.endedAt),
});

/** Reads the hold's job once; a job that neither runs nor has an end in the event log throws, as its state is then unknown. */
export async function readHoldJob(host: RunnerHost, hold: Hold): Promise<HoldJob> {
  if ((await runningJobContainers(host.exec, hold.repo)).includes(hold.container))
    return { status: 'in_progress', conclusion: null, startedAt: hold.startedAt, completedAt: null };
  const c = await endOf(host, hold);
  if (c) return completed(hold, c);
  throw new Error(`${describeHold(hold)}: podman ps does not list its container ${hold.container} and podman events has no died event of it`);
}

/**
 * Waits for the hold's job to end and returns its conclusion. Podman is read and not the Worker's
 * records, because removing the last Runner ends this host's access to the records.
 */
export async function finishHold(host: RunnerHost, hold: Hold): Promise<string> {
  const what = `${describeHold(hold)} to end (a died event of its container ${hold.container})`;
  const c = await remoteWait(host, what, hold.seconds * 1000 + END_GRACE, 10_000, () => endOf(host, hold));
  return String(completed(hold, c).conclusion);
}

/** Closes the hold's Issue; repeating it changes nothing. */
export async function removeHold(host: Pick<RunnerHost, 'github'>, hold: Hold): Promise<void> {
  await close(host, hold.repo, hold.issue);
}
