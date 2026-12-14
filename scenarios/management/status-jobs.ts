// `gh nibfin status` lists each queued and running job with its Repository, Issue, stage, host and
// waiting reason, also a job left on an offline host (Proposal R5.43).
import type { ExecResult } from '../../src/host/exec.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import type { Outcome, RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, tail } from '../lib/check.ts';
import { containerHistory } from '../lib/containers.ts';
import { TASK_BODY } from '../lib/files.ts';
import { close, openFixture } from '../lib/fixture.ts';
import { nibfinFacts, whoami } from '../lib/github.ts';
import { holdTitle, readHoldJob, startHold } from '../lib/hold.ts';
import type { Hold } from '../lib/hold.ts';
import { commandOutput, otherHostsOnline, readHostStatus } from '../lib/host-status.ts';
import { latestImageCommit, placeAgainstImage } from '../lib/image.ts';
import { changeHostSettings, readSettings, withProviderSlots, withRestoredSettings } from '../lib/runner-env.ts';
import { controlHostUnit, hostUnit, runnerHostOf } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { statusValidator } from '../lib/schema.ts';
import { tryExec } from '../lib/vm.ts';
import { remoteWait } from '../lib/waits.ts';
import { readLiveBuild } from '../lib/worker-live.ts';
import {
  JSON_COMMAND,
  OFFLINE,
  QUEUED,
  RUNNING,
  TEXT_COMMAND,
  entriesOf,
  judgeOffline,
  judgeQueued,
  judgeReadErrors,
  judgeRunning,
  placeUnlisted,
  readWorkerJobs,
} from './status-job-checks.ts';
import type { Seen, TextNames, UnlistedFacts, WantedJob, WorkerJobs } from './status-job-checks.ts';
import { hideOutput, hideRepos } from './status-view-checks.ts';
import type { Read, RepoNames } from './status-view-checks.ts';

const MIN = 60_000;
/** How long the hold keeps the only slot; it covers all three situations and ends by itself. */
const HOLD_SECONDS = 600;
/** How long the second Issue's `route` job, which takes no slot, may take (Proposal R5.70). */
const ROUTE_DEADLINE = 5 * MIN;
/** How long `status` may take to show the queued job with its reason. */
const QUEUED_DEADLINE = 2 * MIN;
/** How long `status` may take to show the stopped host offline and its job waiting. */
const OFFLINE_DEADLINE = 3 * MIN;
const INTERVAL = 10_000;
export const WAITING_TITLE = 'e2e status jobs: wait for a free slot';

/**
 * Runs the scenario on `base`, whose clock tests replace; `fetchFn` reads the Worker's `/live` and
 * GHCR. Every reason and log line leaves through `hideRepos`.
 */
export async function runStatusJobs(
  ctx: RunContext,
  base: RunnerHost = runnerHostOf(ctx),
  // The run's watched fetch, so a used-up Cloudflare quota on `/live` stops the run (Proposal R8.40).
  fetchFn: typeof fetch = ctx.quota?.fetch ?? fetch,
): Promise<ScenarioOutcome> {
  const { execution, peer } = ctx.sandbox;
  const names: RepoNames = {
    owner: execution.split('/')[0] as string,
    nameable: new Set([execution, peer].map((r) => r.toLowerCase())),
    seen: new Set(),
  };
  /** The shared helpers get outputs without other repositories' names, so their messages and log lines have none. */
  const host: RunnerHost = {
    ...base,
    ghNibfin: async (args) => hideOutput(await base.ghNibfin(args), names),
    log: (m) => base.log(hideRepos(m, names)),
  };
  try {
    const out = await checkJobs(ctx, base, host, names, fetchFn);
    return { ...out, reason: hideRepos(out.reason, names) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return { status: 'failed', reason: hideRepos(message(error), names) };
  }
}

async function checkJobs(
  ctx: RunContext,
  base: RunnerHost,
  host: RunnerHost,
  names: RepoNames,
  fetchFn: typeof fetch,
): Promise<ScenarioOutcome> {
  const { execution, peer } = ctx.sandbox;
  const validate = statusValidator(ctx.workPath('gh-nibfin'));
  const me = await whoami(ctx.github);
  const settings = await readSettings(host, me.id);
  const name = settings?.name;
  const worker = settings?.worker;
  if (typeof name !== 'string' || typeof worker !== 'string')
    return precondition(`nibfin-host's settings.json ${settings ? 'names no host or no Worker' : 'does not exist'}`);
  const others = otherHostsOnline(await readHostStatus(host.ghNibfin), names.owner);
  if (others !== undefined) return precondition(`another host could take the jobs: ${others}`);

  const unit = hostUnit(me.id);
  // The restore below restarts nibfin-host, but only after reads and writes that can fail; this
  // leaves it running then too. Starting a running service changes nothing.
  ctx.defer(() => controlHostUnit(base, unit, 'start'));

  const c = new Check();
  const notReached: string[] = [];
  const text: TextNames = { titles: [holdTitle(HOLD_SECONDS), WAITING_TITLE], repos: [execution, peer], host: name };
  const open: { repo: string; issue: number }[] = [];

  /** One status call as printed; a failure quotes the output without other repositories' names. */
  const status = async (args: string[]): Promise<Read<{ result: ExecResult; shown: ExecResult }>> => {
    const command = ['gh nibfin status', ...args].join(' ');
    try {
      const result = await base.ghNibfin(['status', ...args]);
      const shown = hideOutput(result, names);
      return result.code === 0 ? { value: { result, shown } } : { error: `${command} exited ${result.code}: ${commandOutput(shown)}` };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { error: message(error) };
    }
  };
  const readJson = async (): Promise<{ jobs: Read<WorkerJobs>; value?: unknown }> => {
    const r = await status(['--json']);
    if ('error' in r) return { jobs: r };
    let value: unknown;
    try {
      value = JSON.parse(r.value.result.stdout);
    } catch {
      return { jobs: { error: `${JSON_COMMAND} did not print JSON: ${commandOutput(r.value.shown)}` } };
    }
    try {
      return { jobs: { value: readWorkerJobs(r.value.result.stdout, worker) }, value };
    } catch (error) {
      return { jobs: { error: message(error) }, value };
    }
  };
  /** Re-reads `status --json` until `done` holds or the deadline passes; the last read is the one judged. */
  const readUntil = async (deadlineMs: number, done: (jobs: WorkerJobs) => boolean) => {
    const end = host.now() + deadlineMs;
    for (;;) {
      const read = await readJson();
      if (('value' in read.jobs && done(read.jobs.value)) || host.now() >= end) return read;
      await host.sleep(INTERVAL);
    }
  };
  /** The text read beside the judged JSON read, and that read's match with the schema. */
  const observe = async (json: Awaited<ReturnType<typeof readJson>>): Promise<Seen> => {
    if (json.value !== undefined) {
      const errors = validate(json.value);
      c.that(!errors.length, 'R5.43', `${JSON_COMMAND} does not match status.schema.json (Proposal R5.47): ${errors.join('; ')}`);
    }
    const t = await status([]);
    return { json: json.jobs, text: 'error' in t ? t : { value: t.value.result.stdout } };
  };
  const waitsWithReason = (want: WantedJob) => (jobs: WorkerJobs) => entriesOf(jobs, want).some((j) => j.reason !== undefined);

  /** Why the hold does not keep its slot now, or undefined while it runs. */
  const holdProblem = async (hold: Hold): Promise<string | undefined> => {
    try {
      const job = await readHoldJob(host, hold);
      return job.status === 'in_progress' ? undefined : `the hold job of ${hold.repo}#${hold.issue} had ended with ${String(job.conclusion)}`;
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return message(error);
    }
  };
  /** Runs one situation; a step of the harness that fails means the situation was not reached. */
  const situation = async (when: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      notReached.push(`${when}: ${message(error)}`);
    }
  };
  /** A read that explains a missing job list; its failure is a fact to name, not the scenario's end. */
  const fact = async <T>(read: () => Promise<T>): Promise<T | { error: string }> => {
    try {
      return await read();
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { error: message(error) };
    }
  };
  const readImage = async (): Promise<UnlistedFacts['image']> => {
    const digest = await fact(async () => nibfinFacts(ctx).imageDigest);
    if (typeof digest !== 'string') return digest;
    return { digest, ...(await fact(() => latestImageCommit(host.github, digest, fetchFn))) };
  };
  /** The latest image's commit, read at most once a run. */
  let image: Promise<UnlistedFacts['image']> | undefined;
  /** For a judged read whose Worker entry has no job list: the Worker's build against the latest image. */
  const unlistedFacts = async (json: Seen['json']) => {
    if (!('value' in json) || json.value.list !== 'absent') return undefined;
    const build = await fact(async () => ({ commit: await readLiveBuild(fetchFn, { workerUrl: worker }, ctx.signal) }));
    const latest = await (image ??= readImage());
    const place = await placeAgainstImage(host.github, build, latest, ctx.signal);
    return placeUnlisted({ build, image: latest, queue: json.value.queue, ...(place && { place }) });
  };

  /**
   * Judges a situation that existed; of one that did not, only the failed status reads are product
   * facts. A Worker without a job list that is behind the latest image also gives no verdict.
   */
  const conclude = async (when: string, seen: Seen, harness: string | undefined, judge: () => void) => {
    const unlisted = await unlistedFacts(seen.json);
    if (unlisted) seen.unlisted = unlisted.text;
    const behind = unlisted?.behind
      ? `the Worker runs a build behind the latest image, so its status has no job list (run state, not an R5.43 verdict): ${unlisted.text}`
      : undefined;
    const why = harness ?? behind;
    if (why === undefined) return judge();
    judgeReadErrors(c, when, seen);
    notReached.push(`${when}: ${why}`);
  };

  const running = async (hold: Hold, want: WantedJob) => {
    const before = await holdProblem(hold);
    if (before !== undefined) throw new Error(before);
    const seen = await observe(await readJson());
    await conclude(RUNNING, seen, await holdProblem(hold), () => judgeRunning(c, seen, want, text));
  };

  const queued = async (hold: Hold) => {
    const since = host.now() - MIN;
    const issue = await openFixture(host, peer, WAITING_TITLE, TASK_BODY);
    open.push({ repo: peer, issue });
    const containers = async () => (await containerHistory(host.exec, peer, since)).filter((x) => x.issue === issue);
    let seenRoute = 'no route container';
    await remoteWait(host, `the route container of ${peer}#${issue} to end with exit code 0`, ROUTE_DEADLINE, 5000, async () => {
      const routes = (await containers()).filter((x) => x.stage === 'route');
      if (routes.some((x) => x.exitCode === 0)) return true;
      seenRoute = routes.map((x) => `job ${x.job ?? 'unknown'}, exit code ${x.exitCode ?? 'none yet'}`).join('; ') || seenRoute;
      return undefined;
    }).catch((error: unknown) => {
      if (ctx.signal.aborted) throw error;
      throw new Error(`${message(error)}; last seen: ${seenRoute}`, { cause: error });
    });
    const want = { repo: peer, issue, stage: 'shape' };
    const before = await holdProblem(hold);
    if (before !== undefined) throw new Error(before);
    const seen = await observe(await readUntil(QUEUED_DEADLINE, waitsWithReason(want)));
    let why: string | undefined;
    try {
      why = await holdProblem(hold);
      if (why === undefined && (await containers()).some((x) => x.stage === 'shape'))
        why = `${peer}#${issue} had a shape container, so its job did not wait for a slot`;
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      why = message(error);
    }
    await conclude(QUEUED, seen, why, () => judgeQueued(c, seen, want, text));
  };

  const offline = async (hold: Hold, want: WantedJob) => {
    const before = await holdProblem(hold);
    if (before !== undefined) throw new Error(before);
    await controlHostUnit(host, unit, 'stop');
    const argv = ['systemctl', '--user', 'is-active', unit];
    const runtime = userRuntimeDir(host.env);
    const r = await tryExec(host.exec, argv, runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } });
    const state = r.stdout.trim();
    if (!state || state === 'active') throw new Error(`after the stop, ${argv.join(' ')} exited ${r.code} with ${state || tail(r) || 'no output'}`);
    const isOffline = (jobs: WorkerJobs) => jobs.hosts.some((h) => h.name === name && !h.online);
    const seen = await observe(await readUntil(OFFLINE_DEADLINE, (jobs) => isOffline(jobs) && waitsWithReason(want)(jobs)));
    const record =
      'value' in seen.json
        ? seen.json.value.records.find(
            (x) =>
              x.repo.toLowerCase() === want.repo.toLowerCase() &&
              x.issue === want.issue &&
              x.stage === want.stage &&
              Date.parse(x.endedAt) >= Date.parse(hold.startedAt) - MIN,
          )
        : undefined;
    const why = record
      ? `not exercised: the Worker has a finished record of the ${want.stage} job of ${want.repo}#${want.issue} (ended ${record.endedAt}, ${record.result}), so it had ended before the host went offline`
      : undefined;
    await conclude(OFFLINE, seen, why, () => judgeOffline(c, seen, want, text));
  };

  const situations = async (): Promise<Outcome> => {
    let hold: Hold;
    let want: WantedJob;
    try {
      const since = host.now() - MIN;
      hold = await startHold({ ...host, secrets: () => ctx.secretValues() }, execution, HOLD_SECONDS);
      open.push({ repo: execution, issue: hold.issue });
      const { container } = hold;
      const stage = (await containerHistory(host.exec, execution, since)).find((x) => x.container === container)?.stage;
      if (stage === undefined) throw new Error(`podman events names no stage of the hold's container ${container}`);
      want = { repo: execution, issue: hold.issue, stage };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return precondition(`none of the three situations was created: ${message(error)}`);
    }
    await situation(RUNNING, () => running(hold, want));
    await situation(QUEUED, () => queued(hold));
    await situation(OFFLINE, () => offline(hold, want));
    return outcomeOf(
      c,
      notReached,
      `${JSON_COMMAND} and ${TEXT_COMMAND} listed the job running on ${name}, the job waiting for a free slot with its reason and no host, and the job left on the stopped host with that host, shown offline, and its reason; the JSON matched gh-nibfin's schema`,
    );
  };

  /** Closes the fixture Issues, so no later stage starts once the slots are restored; returns what stayed open. */
  const closeFixtures = async (): Promise<string[]> => {
    const left: string[] = [];
    for (const f of open) {
      try {
        await close(host, f.repo, f.issue);
      } catch (error) {
        left.push(`closing ${f.repo}#${f.issue} failed: ${message(error)}`);
      }
    }
    return left;
  };

  return withRestoredSettings(host, async () => {
    await changeHostSettings(host, (s) => withProviderSlots(s, 'scripted', 1));
    let result: { outcome: Outcome } | { error: unknown };
    try {
      result = { outcome: await situations() };
    } catch (error) {
      result = { error };
    }
    const left = await closeFixtures();
    if (!left.length) {
      if ('error' in result) throw result.error;
      return result.outcome;
    }
    const problem = `run state: ${left.join('; ')}`;
    if ('error' in result) throw new Error(`${problem}; the scenario had also failed: ${message(result.error)}`, { cause: result.error });
    const { status: was, reason } = result.outcome;
    return { status: 'failed', reason: `${problem}; the scenario had also ${was === 'passed' ? 'passed' : 'failed'}: ${reason}` };
  });
}

export const statusJobs: Scenario = {
  id: 'status-jobs',
  rules: ['R5.43'],
  platforms: ['linux'],
  requires: ['nibfin'],
  run: (ctx) => runStatusJobs(ctx),
};
