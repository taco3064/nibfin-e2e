// A Nibfin run that stopped because its Issue was closed is shown by `gh nibfin status` and the
// Dashboard as the neutral 「已停止：Issue 已關閉」, without failure colour or wording, and is not
// counted as a failure (Proposal R9.76). The run is made without a real AI: a fixture Issue whose
// scripted Shape only waits is closed while that job runs, so the Worker records it as
// `ISSUE_CLOSED` (R4.64). A record with another result means the condition was not created.
import type { Page } from 'playwright-core';
import type { RunContext } from '../../src/types.ts';
import { throwIfAborted } from '../../src/abort.ts';
import { Check, message, outcomeOf, precondition, withNote } from '../lib/check.ts';
import { addLabel, close, reopen } from '../lib/fixture.ts';
import { finishHold, holdTitle, readHoldJob, startHold } from '../lib/hold.ts';
import type { Hold } from '../lib/hold.ts';
import { readFinishedJobs } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import type { Kit } from '../lib/kit.ts';
import { isoOf, runnerHostOf } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { readStatusSchema, schemaHasField, statusSchemaPath } from '../lib/schema.ts';
import { remoteReads, remoteWait } from '../lib/waits.ts';
import { hideOutput, hideRepos } from '../management/status-view-checks.ts';
import type { RepoNames } from '../management/status-view-checks.ts';
import { drawnRead, expectedLights, LIGHT_LOADING, lightProblem, settledRunStats } from './checks.ts';
import { until } from './github.ts';
import { colourProblem, failedCount, shownProblem, stoppedStatusLines } from './issue-closed-checks.ts';
import { drawnColours, failedColours } from './issue-closed-colours.ts';
import { namesStoppedRun, STOPPED_RESULT } from './stopped-run.ts';
import {
  closeDialog,
  defineScenario,
  gotoView,
  issueElement,
  openDashboard,
  openIssue,
  openPage,
  reaches,
  selectRepo,
  servedReads,
  startDashboard,
  watchStatusReads,
} from './support.ts';
import type { Dashboard, Secrets } from './support.ts';
import {
  lightLoaded,
  lightText,
  readStrips,
  renderedIssues,
  runConclusion,
  runListShown,
  runRowParts,
  runStrip,
  searchSet,
  stripNotRead,
  summaryTile,
} from './views.ts';
import { inPage } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

const MIN = 60_000;
/** How long the fixture's scripted Shape waits; no other fixture uses this length, so its title is its own. */
export const HOLD_SECONDS = 240;
/** How long the Worker may take to list the record of the job after its container ended. */
const RECORD_DEADLINE = 5 * MIN;
/** How long `status` may take to list the opened-again Issue with its run. */
const STATUS_DEADLINE = 2 * MIN;
/** How long GitHub's search, which the person view lists from, may take to return the opened-again Issue. */
const SEARCH_WAIT_MS = 2 * MIN;
/** How long the person view may take to draw the Issue. */
const ISSUE_WAIT_MS = 90_000;
/** How long a light or a bar may take to be drawn and loaded. */
const DRAW_WAIT_MS = 10_000;

export type StoppedRunHost = RunnerHost & Pick<Kit, 'secrets'>;

/** The fixture job whose Issue was closed while it ran, and when the close returned (harness clock). */
export interface StoppedRun {
  hold: Hold;
  closedAt: string;
}

/**
 * Starts a job that only waits and closes its Issue while it runs. Throws when the job could not be
 * started or no longer ran after the close, as the condition for R9.76 was then not created.
 * `defer` gets the Issue's close at once, so a run cut off later leaves the Issue closed.
 */
export async function closeWhileRunning(
  host: StoppedRunHost,
  repo: string,
  defer: RunContext['defer'],
): Promise<StoppedRun> {
  const hold = await startHold(host, repo, HOLD_SECONDS);
  defer(() => close(host, repo, hold.issue));
  await close(host, repo, hold.issue);
  const closedAt = isoOf(host.now());
  const job = await readHoldJob(host, hold);
  if (job.status !== 'in_progress')
    throw new Error(
      `the Shape job ${hold.jobId} of ${repo}#${hold.issue} no longer ran after its Issue was closed at ${closedAt} (harness clock): it ended (${String(job.conclusion)}) at ${job.completedAt ?? 'an unknown time'}`,
    );
  return { hold, closedAt };
}

/**
 * Waits for the job to end and for the Worker's record of it, matched by its job id, or by
 * Repository, Issue and stage when the record carries none. Throws when no record appears in time or
 * its result is not `ISSUE_CLOSED`, naming the recorded result, the close and the end.
 */
export async function stoppedRecord(host: StoppedRunHost, { hold, closedAt }: StoppedRun): Promise<IssueJob> {
  await finishHold(host, hold);
  const job = `the Shape job ${hold.jobId} of ${hold.repo}#${hold.issue}`;
  const since = Date.parse(hold.startedAt) - MIN;
  let last = 'the Worker lists no record of it';
  const record = await remoteWait(host, `the Worker's record of ${job}`, RECORD_DEADLINE, 10_000, async () => {
    try {
      const jobs = await readFinishedJobs(host, [hold.repo], since);
      return jobs.find(
        (j) =>
          j.repo.toLowerCase() === hold.repo.toLowerCase() &&
          j.issue === hold.issue &&
          j.stage === 'shape' &&
          (j.id === undefined || j.id === hold.jobId),
      );
    } catch (error) {
      throwIfAborted(host.signal);
      last = message(error);
      return undefined;
    }
  }).catch((error: unknown) => {
    throwIfAborted(host.signal);
    throw new Error(
      `${message(error)}; last read: ${last}; its Issue was closed at ${closedAt} (harness clock)`,
      { cause: error },
    );
  });
  if (record.result !== STOPPED_RESULT)
    throw new Error(
      `the Worker recorded ${job} as ${record.result ?? 'no result'}, not ${STOPPED_RESULT}; its Issue was closed at ${closedAt} (harness clock) and the job ended at ${record.endedAt ?? 'an unknown time'}`,
    );
  return record;
}

/** Opens the fixture Issue again with `pause` on it, so no stage starts, and reads back that it is open. */
export async function openAgain(host: Pick<RunnerHost, 'github'>, repo: string, issue: number): Promise<void> {
  const labels = await host.github.list<{ name: string }>(`/repos/${repo}/issues/${issue}/labels`);
  if (!labels.some((l) => l.name === 'pause')) await addLabel(host, repo, issue, 'pause');
  await reopen(host, repo, issue);
  const { data } = await host.github.rest<{ state: string }>('GET', `/repos/${repo}/issues/${issue}`);
  if (data.state !== 'open') throw new Error(`${repo}#${issue} reads ${data.state} after it was opened again`);
}

/** A bar's accessible name: its label, else its title, else the text it shows. */
const barName = inPage((e, _a: unknown, read) => {
  const el = e as ReadElement;
  return el.getAttribute('aria-label') || el.getAttribute('title') || read.text(el);
});

interface LastJob {
  issue?: number;
  stage?: string;
  result?: string;
  endedAt?: string;
}

const lastJobOf = (doc: unknown) => (doc as { lastJob?: LastJob } | null | undefined)?.lastJob;

/** Runs the scenario; the returned text is the passed reason, and anything else is thrown. */
async function runIssueClosed(ctx: RunContext, secrets: Secrets): Promise<string> {
  const { execution: repo, peer } = ctx.sandbox;
  const names: RepoNames = {
    owner: repo.split('/')[0] as string,
    nameable: new Set([repo, peer].map((r) => r.toLowerCase())),
    seen: new Set(),
  };
  const base = runnerHostOf(ctx);
  /** The shared helpers get outputs without other repositories' names, so their messages and log lines have none. */
  const host: StoppedRunHost = {
    ...base,
    ghNibfin: async (args) => hideOutput(await base.ghNibfin(args), names),
    log: (m) => base.log(hideRepos(m, names)),
    secrets: () => ctx.secretValues(),
  };
  const notMet = (error: unknown) => {
    throwIfAborted(ctx.signal);
    return new Error(hideRepos(precondition(message(error)).reason, names), { cause: error });
  };

  let run: StoppedRun;
  try {
    run = await closeWhileRunning(host, repo, ctx.defer);
  } catch (error) {
    throw notMet(error);
  }
  const { issue } = run.hold;
  const title = holdTitle(HOLD_SECONDS);

  const c = new Check();
  const notReached: string[] = [];
  /** What was drawn of the run, compared with the "Failed" colour once that is read. */
  const drawn: { what: string; colours: string[] }[] = [];
  let note: string | undefined;
  let lightJudged = false;
  let dash: Dashboard | undefined;

  /** One part of the scenario; a throw means that part was not reached, and the others still run. */
  const part = async (what: string, body: () => Promise<void>): Promise<boolean> => {
    try {
      await body();
      return true;
    } catch (error) {
      throwIfAborted(ctx.signal);
      notReached.push(`${what}: ${message(error)}`);
      return false;
    }
  };
  const judge = (problem: string | undefined) => {
    if (problem !== undefined) c.fail('R9.76', problem);
  };
  const openFreshDashboard = async (): Promise<Page> => {
    await dash?.stop();
    dash = await startDashboard(ctx, secrets);
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    return page;
  };

  const statusJson = async (): Promise<unknown> => {
    const r = await host.ghNibfin(['status', '-R', repo, '--json']);
    if (r.code !== 0) throw new Error(`gh nibfin status -R ${repo} --json exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-600)}`);
    return JSON.parse(r.stdout);
  };

  /** The repo view's Nibfin run light, judged only while the job is still the repository's latest one. */
  const light = async (page: Page, record: IssueJob) => {
    const isThisJob = (doc: unknown) => {
      const j = lastJobOf(doc);
      return j?.issue === issue && j.stage === 'shape' && j.endedAt === record.endedAt;
    };
    const otherJob = (from: string, doc: unknown) => {
      const j = lastJobOf(doc);
      return `light not exercised: ${from} gives as latest job ${j ? `the ${j.stage} job of #${j.issue} (${j.result}, ended ${j.endedAt})` : 'none'}`;
    };
    const first = await statusJson();
    if (!isThisJob(first)) {
      note = otherJob('status -R --json', first);
      return;
    }
    const watch = watchStatusReads(page, repo);
    let text: string;
    let colours: string[];
    let served: ReturnType<typeof drawnRead>;
    let waitedMs: number;
    try {
      await gotoView(page, 'repo');
      await selectRepo(page, repo);
      const started = Date.now();
      const region = page.getByRole('region', { name: /^\s*nibfin (runs?|flow)\s*$/i }).last();
      if (!(await reaches(region, 'attached', DRAW_WAIT_MS))) throw new Error('the repo view shows no Nibfin run light');
      await lightLoaded(region, started + DRAW_WAIT_MS);
      text = await lightText(region);
      waitedMs = Date.now() - started;
      colours = await drawnColours(region);
      served = drawnRead(await servedReads(watch.list, Date.now() + DRAW_WAIT_MS, DRAW_WAIT_MS), repo);
    } finally {
      watch.stop();
    }
    if (!served || 'unreadable' in served) {
      note = `light not exercised: ${served?.unreadable ?? 'what the Dashboard drew it from is not known'}`;
      return;
    }
    if (!isThisJob(served.doc)) {
      note = otherJob("the Dashboard's status read", served.doc);
      return;
    }
    const second = await statusJson();
    if (!isThisJob(second)) {
      note = otherJob('status -R --json after the view', second);
      return;
    }
    const schemaPath = statusSchemaPath(ctx.workPath('gh-nibfin'));
    const schema = readStatusSchema(ctx.workPath('gh-nibfin'));
    const expected = expectedLights((path) => schemaHasField(schema, path), served.doc).nibfinRun;
    const problem = lightProblem('nibfinRun', text, expected, { schemaPath, waitedMs });
    // A light the schema or its fields cannot judge, or one still loading, is missing rather than wrong.
    if ('missing' in expected || 'unreadable' in expected || LIGHT_LOADING.test(text)) throw new Error(String(problem));
    lightJudged = true;
    judge(problem);
    drawn.push({ what: `the Nibfin run light of the repo view`, colours });
  };

  const statusText = async () => {
    const command = `gh nibfin status -R ${repo}`;
    const reads = await remoteReads(
      host,
      STATUS_DEADLINE,
      10_000,
      async () => {
        const r = await host.ghNibfin(['status', '-R', repo]);
        return r.code === 0
          ? { lines: stoppedStatusLines(r.stdout, issue) }
          : { error: `${command} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-600)}` };
      },
      (v) => v.lines !== undefined && v.lines.jobs.length > 0,
    );
    const read = reads.at(-1)?.value;
    if (!read?.lines) throw new Error(read?.error ?? 'nothing was read');
    const { jobs, last } = read.lines;
    for (const line of jobs) judge(shownProblem(`the job line of #${issue} in ${command}`, line));
    if (last !== undefined) judge(shownProblem(`the last job line of ${command}`, last));
    if (!jobs.length) throw new Error(`${command} lists no shape job line under #${issue}`);
  };

  /** The person view: the run's bar, its run list row and the Runs tile's failed count. */
  const personView = async () => {
    const url = `https://github.com/${repo}/issues/${issue}`.toLowerCase();
    const found = await until(
      () => searchSet(ctx),
      (l) => l.issues.some((i) => i.html_url.toLowerCase() === url),
      SEARCH_WAIT_MS,
      5000,
    );
    if (!found.issues.some((i) => i.html_url.toLowerCase() === url))
      throw new Error(`GitHub's search did not return ${repo}#${issue} within ${SEARCH_WAIT_MS / 1000} s`);
    const page = await openFreshDashboard();
    await gotoView(page, 'person');
    await openIssue(page, title, ISSUE_WAIT_MS);
    const el = issueElement(page, title);
    if (!(await el.count())) throw new Error(`the person view draws no element of ${repo}#${issue}`);
    const strip = await runStrip(el);
    // Read while no dialog is open (a modal one hides the page from role queries) and outside the
    // run list part, so a problem there does not leave the colour unread.
    let failed = await failedColours(page, DRAW_WAIT_MS);

    await part('the run strip', async () => {
      const bars = el.first().getByRole('img', { name: /\bshape\b/i });
      await reaches(bars.first(), 'attached', DRAW_WAIT_MS);
      const count = await bars.count();
      if (!count) throw new Error(`no bar of the run strip of #${issue} is named after its shape run`);
      for (let i = 0; i < count; i++) {
        const what = `the run strip bar of #${issue}`;
        judge(shownProblem(what, await bars.nth(i).evaluate(barName)));
        drawn.push({ what, colours: await drawnColours(bars.nth(i)) });
      }
    });

    /** How many rows of the stopped run read as a failure, so they are no real failures of the count. */
    let stoppedFailures = 0;
    await part('the run list', async () => {
      const not = stripNotRead(strip);
      if (not !== undefined || !strip.strip) throw new Error(not ?? 'the run strip cannot be opened');
      await strip.strip.click();
      const rows = await runListShown(page);
      let seen = 0;
      for (const [i, parts] of (await runRowParts(rows)).entries()) {
        const text = parts.join(' ').replace(/\s+/g, ' ').trim();
        if (!/\bshape\b/i.test(text) && !namesStoppedRun(text)) continue;
        seen++;
        if (runConclusion(parts) === 'failure') stoppedFailures++;
        const what = `the run list row of the shape run of #${issue}`;
        judge(shownProblem(what, text));
        drawn.push({ what, colours: await drawnColours(rows.nth(i)) });
      }
      await closeDialog(page);
      await page.keyboard.press('Escape');
      if (!seen) throw new Error(`the run list of #${issue} has no row of its shape run`);
    });

    await part('the failed count of the run statistics', async () => {
      await closeDialog(page);
      const listed = await renderedIssues(page, ctx);
      for (const i of listed) names.seen.add(i.repo.toLowerCase());
      const { reads, tile } = await settledRunStats(
        () => summaryTile(page, 'Runs', /^runs?\b/i),
        () => readStrips(page, listed),
      );
      const fixture = listed.find((i) => i.html_url.toLowerCase() === url);
      const count = failedCount(tile, reads, `${fixture?.repo ?? repo}#${issue}`, stoppedFailures);
      judge(count.problem);
      if (count.unread !== undefined) throw new Error(count.unread);
    });

    if (!failed.length) {
      // The runs may have finished loading only after the waits above ended.
      await closeDialog(page);
      failed = await failedColours(page);
    }
    if (!failed.length)
      throw new Error('the page gives no colour to "Failed" in a "Run colors" list, so no colour was compared');
    for (const d of drawn) judge(colourProblem(d.what, d.colours, failed));
  };

  const judgeAll = async (): Promise<string> => {
    let page: Page | undefined;
    // Opened while the job still runs, so the light can be read as soon as the job has ended.
    await part('the Dashboard before the job ended', async () => {
      page = await openFreshDashboard();
    });
    let record: IssueJob;
    try {
      record = await stoppedRecord(host, run);
    } catch (error) {
      throw notMet(error);
    }
    // Before the Issue is opened again, as each change of the Issue starts a job that replaces the latest one.
    const open = page;
    if (open) await part('the Nibfin run light', () => light(open, record));
    if (await part('opening the Issue again', () => openAgain(host, repo, issue))) {
      await part('gh nibfin status', statusText);
      await part('the Dashboard person view', personView);
    }
    const summary = `the Shape job of ${repo}#${issue}, whose Issue was closed while it ran, is recorded as ${STOPPED_RESULT}; gh nibfin status -R and the Dashboard's run strip and run list show it as stopped because the Issue was closed, without failure wording or the "Failed" colour, and the Runs tile does not count it as failed${lightJudged ? '; the Nibfin run light is neutral' : ''}`;
    const outcome = withNote(outcomeOf(c, notReached, summary), note);
    const reason = hideRepos(outcome.reason, names);
    if (outcome.status !== 'passed') throw new Error(reason);
    return reason;
  };

  let result: { reason: string } | { error: unknown };
  try {
    result = { reason: await judgeAll() };
  } catch (error) {
    result = { error };
  }
  await dash?.stop().catch(() => {});
  const left = await close(host, repo, issue).then(
    () => undefined,
    (error: unknown) => `run state: closing ${repo}#${issue} failed: ${message(error)}`,
  );
  if ('error' in result) {
    if (left === undefined || ctx.signal.aborted) throw result.error;
    throw new Error(`${left}; the scenario had also failed: ${hideRepos(message(result.error), names)}`, { cause: result.error });
  }
  if (left !== undefined) throw new Error(`${left}; the scenario had also passed: ${result.reason}`);
  return result.reason;
}

export const issueClosedRun = defineScenario({
  id: 'issue-closed-run',
  rules: ['R9.76'],
  requires: ['nibfin'],
  run: runIssueClosed,
});
