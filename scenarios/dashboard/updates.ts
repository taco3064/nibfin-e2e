// Proposal R9.23, R9.24, R9.5, R9.8 and R9.34: how the Dashboard keeps its data current.
import type { Page } from 'playwright-core';
import type { RunContext } from '../../src/types.ts';
import {
  afterManualRefresh,
  FIXTURE_E,
  check,
  describePauseView,
  fail,
  fixtureTitle,
  issueNotListed,
  liveMissDiagnosis,
  MANUAL_PAUSE_POLL_MS,
  MANUAL_PAUSE_REFRESHES,
  MANUAL_PAUSE_WAIT_MS,
  MANUAL_REFRESH_ATTEMPTS,
  MANUAL_REFRESH_POLL_MS,
  MANUAL_REFRESH_WAIT_MS,
  manualPauseMissed,
  pauseAfterManualRefresh,
  pauseAppeared,
  pausePreconditionProblem,
  quote,
} from './checks.ts';
import type { ManualRefresh, LiveMissReads, PauseView, Read, ShownIssue, StatusIssueRead } from './checks.ts';
import {
  agentContainers,
  describeContainer,
  describeContainers,
  endedEarly,
  firstLogLines,
  issueRef,
  jobStartMissing,
  logProblem,
  rowsWithin,
  RUNNER_ROW,
  runnerExcerpt,
  runnerIssueMissing,
  runnerPushMissed,
  shownPeak,
  stationBusy,
  stationIdle,
} from './runner-checks.ts';
import type { EJobs, JudgeRead, RunnerRead } from './runner-checks.ts';
import {
  assertQuietSandboxes,
  FIXTURE_BODY,
  createIssue,
  ensureFixtures,
  findByTitle,
  me,
  openIssues,
  readIssue,
  sleep,
  until,
} from './github.ts';
import { tail } from '../lib/check.ts';
import { containerHistory } from '../lib/containers.ts';
import type { JobContainer } from '../lib/containers.ts';
import { json, labelsOf, runnerCount } from '../lib/github.ts';
import { hostText, jobListProblem, readHostStatus } from '../lib/host-status.ts';
import { readHostLog, readIssueJobs } from '../lib/issue-jobs.ts';
import { requireProvider } from '../lib/runner-env.ts';
import { runnerHostOf, waitForIdleRunners, withRunnerHistory } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { withScript } from '../lib/script.ts';
import { remoteWait } from '../lib/waits.ts';
import type { Issue } from './github.ts';
import { leftoverStarted } from './leftover-start.ts';
import type { LeftoverWatch } from './leftover-start.ts';
import {
  bodyText,
  button,
  closeDialog,
  dialog,
  portClosed,
  defineScenario,
  gotoView,
  issueElement,
  openDashboard,
  openPage,
  reaches,
  readChartText,
  readRunnerRows,
  readRunningItems,
  readStationNow,
  readUpdateMarker,
  RUNNING_JOBS,
  sameDocument,
  selectRepo,
  startDashboard,
} from './support.ts';
import type { Secrets, View } from './support.ts';
import { inPage, visibleText, visibleTexts } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';
import { issueFeatures } from './views.ts';

/** R9.24 checks every 30–60 s; the tolerance covers the push to the browser and rendering. */
const POLL_MS = 60_000;
const TOLERANCE_MS = 30_000;
/**
 * How long a check waits for the page to draw what an action should make it show before it
 * judges what the page holds; the page's default action timeout (`openPage`).
 */
const DRAW_MS = 15_000;

/** `re` with the global flag, so every match counts. */
const everyMatch = (re: RegExp) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);

/**
 * The matches of `re` in `text` after whitespace runs are folded to one space, the way the
 * visible-text reader behind `bodyText` folds them, so text from any source counts alike.
 */
export function countMatches(text: string, re: RegExp): number {
  return text.replace(/\s+/g, ' ').match(everyMatch(re))?.length ?? 0;
}

/**
 * Waits up to `ms` for `bodyText` to hold more than `after` matches of `re`, so text that was
 * already there before an action does not end the wait, then returns the `bodyText` read that
 * ended it: the text the checks judge, read once the match appeared or at the deadline. Callers
 * take `after` from `countMatches(await bodyText(page), re)`, so the baseline and the wait count
 * one reading of the page alike. Polls from Node every 250 ms, so it also runs while the page
 * clock is installed. Never throws on a timeout.
 */
export async function awaitText(page: Page, re: RegExp, ms: number, after = 0): Promise<string> {
  return until(
    () => bodyText(page),
    (t) => countMatches(t, re) > after,
    ms,
    250,
  );
}

/**
 * A manual refresh. The page's own Refresh control when it has one; otherwise a fresh
 * server and page on the same view, since reloading would re-send a spent one-time proof (R9.26).
 * Returns the page to read and which of the two was used.
 */
async function refreshedBy(
  ctx: RunContext,
  secrets: Secrets,
  page: Page,
  view: View,
  repo?: string,
): Promise<{ page: Page; method: ManualRefresh['method'] }> {
  const r = await button(page, /refresh/i);
  if (r) {
    // No pause after the click: every caller waits for, or re-reads, the view until its own deadline.
    await r.click();
    return { page, method: 'Refresh control' };
  }
  return { page: await freshView(ctx, secrets, view, repo), method: 'fresh view' };
}

/** The visible text of the view's header, or of `main` when there is none; empty when unreadable. */
async function headerText(page: Page): Promise<string> {
  const header = page.locator('header, [role="banner"]');
  const scope = (await header.count().catch(() => 0)) ? header : page.locator('main');
  return visibleTexts(scope)
    .then((t) => t.join(' '))
    .catch(() => '');
}

/**
 * The Issues a view shows: each GitHub Issue link's number and the text of the nearest Issue
 * element holding it (the candidates `issueElement` uses), once per number; undefined when
 * the page cannot be read.
 */
async function shownIssues(page: Page): Promise<ShownIssue[] | undefined> {
  return page
    .locator('a[href]')
    .evaluateAll(
      inPage((els, _arg: unknown, read) => {
        const SEL = 'li, article, [role="listitem"], [role="row"], [role="article"]';
        const ISSUE = /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/issues\/(\d+)(?=$|[?#])/;
        const seen = new Map<number, string>();
        for (const a of els as unknown as (ReadElement & { href: string })[]) {
          const m = ISSUE.exec(a.href ?? '');
          if (!m) continue;
          const n = Number(m[1]);
          if (seen.has(n)) continue;
          const item = a.closest(SEL);
          seen.set(n, (item ? read.text(item) : '') || read.text(a));
        }
        return Array.from(seen, ([number, title]) => ({ number, title }));
      }),
    )
    .catch(() => undefined);
}

/**
 * A new server and page opened on a view, with `stop` closing the page and stopping the server;
 * `stop` never throws. When opening fails, whatever was started is stopped and the error is rethrown.
 */
async function openFreshView(
  ctx: RunContext,
  secrets: Secrets,
  view: View,
  repo?: string,
): Promise<{ page: Page; stop: () => Promise<void> }> {
  const dash = await startDashboard(ctx, secrets);
  let close = async () => {};
  const stop = async () => {
    await close().catch(() => {});
    await dash.stop().catch(() => {});
  };
  try {
    const opened = await openPage(ctx);
    close = opened.close;
    await openDashboard(opened.page, dash);
    await gotoView(opened.page, view);
    if (repo) await selectRepo(opened.page, repo);
    return { page: opened.page, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** A new server and page opened on a view; both are stopped when the scenario ends. */
async function freshView(ctx: RunContext, secrets: Secrets, view: View, repo?: string): Promise<Page> {
  const { page, stop } = await openFreshView(ctx, secrets, view, repo);
  ctx.defer(stop);
  return page;
}

/**
 * One read of the Station view for a failed check: its Concurrent jobs card and the items of its
 * Running jobs list (with `issueUrl`, whether each links to that Issue) and, when there is no item, the
 * part of the view's text around `#n` and the busy count; or the reason it could not be read. Never throws.
 */
async function runnerRead(p: Page, n: number, issueUrl?: string): Promise<RunnerRead> {
  const at = Date.now();
  try {
    const rows = await readRunningItems(p, issueUrl);
    const { count } = await readStationNow(p);
    const shown = count === undefined ? {} : { count };
    return rows.length ? { at, ...shown, rows } : { at, ...shown, rows, excerpt: runnerExcerpt(await bodyText(p), n) };
  } catch (e) {
    return { at, rows: undefined, error: (e as Error).message };
  }
}

/** The jobs of Issue `n` that nibfin-host and its Worker know since `since`; never throws. */
async function readEJobs(host: RunnerHost, n: number, since: number): Promise<EJobs> {
  try {
    const { jobs } = await readIssueJobs(host, [host.sandbox.execution], since);
    return { issue: n, jobs: jobs.filter((j) => j.repo === host.sandbox.execution && j.issue === n) };
  } catch (e) {
    return { issue: n, jobs: [], error: (e as Error).message };
  }
}

/** nibfin-host as status reports it now, or why that could not be read; never throws. */
const hostNow = (host: RunnerHost) => readHostStatus(host.ghNibfin).then(hostText, (e: Error) => `unread: ${e.message}`);

/** Checks `seen` at least once and until `ms` passed, without navigating; returns the elapsed ms or undefined. */
async function seenWithin(page: Page, seen: () => Promise<boolean>, ms: number): Promise<number | undefined> {
  const from = Date.now();
  for (;;) {
    if (await seen()) return Date.now() - from;
    if (Date.now() - from > ms) return undefined;
    await sleep(1000);
  }
}

/** What D's element shows about pause in a view, without navigating (R9.2, R9.19). */
async function pauseView(p: Page, title: string): Promise<PauseView> {
  const missing: PauseView = { present: false, text: '', pauseControls: 0, resumeControls: 0 };
  const el = issueElement(p, title);
  if (!(await el.count().catch(() => 0))) return missing;
  const text = await visibleText(el).catch(() => undefined);
  if (text === undefined) return missing;
  const count = (name: RegExp) =>
    el
      .getByRole('button', { name })
      .count()
      .catch(() => 0);
  return { present: true, text, pauseControls: await count(/^pause\b/i), resumeControls: await count(/^resume\b/i) };
}

/** Removes the pause added to D and reads D back, so later steps find it with pending and without pause (R9.34). */
async function unpauseD(ctx: RunContext, exec: string, number: number): Promise<void> {
  const gh = ctx.github;
  await gh.rest('DELETE', `/repos/${exec}/issues/${number}/labels/pause`, undefined, [404]);
  const D = await until(
    () => readIssue(gh, exec, number),
    (i) => !i.labels.includes('pause'),
    60_000,
    2000,
  );
  if (D.labels.includes('pause') || !D.labels.includes('pending'))
    throw new Error(`harness: fixture D (#${number}) still has [${D.labels.join(', ')}] after removing pause`);
}

/** How long the diagnosis of a missed Live pause waits for a fresh page to show D's pause. */
const FRESH_READ_MS = DRAW_MS;

/** Runs `read`, turning a thrown error into an unreadable read. */
async function attempt<T>(read: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/**
 * Issue `number` as `gh nibfin status --json` lists it: in the person view under the execution
 * repository's entry, in the repo view (`-R exec`) at the top level. A non-zero exit or output
 * that is not JSON is an unreadable read. Never throws.
 */
async function statusIssue(ctx: RunContext, view: View, exec: string, number: number): Promise<Read<StatusIssueRead>> {
  type Listed = { number: number; labels: string[] | null; pause: boolean; pending: boolean };
  return attempt(async () => {
    const args = view === 'repo' ? ['status', '-R', exec, '--json'] : ['status', '--json'];
    const r = await ctx.ghNibfin(args);
    if (r.code !== 0) throw new Error(`gh nibfin ${args.join(' ')} exited ${r.code}: ${tail(r)}`);
    const out = json<{ issues?: Listed[] | null; repos?: { repo: string; issues: Listed[] | null }[] | null }>(
      r.stdout,
      'status --json',
    );
    const issues = view === 'repo' ? out.issues : (out.repos ?? []).find((x) => x.repo === exec)?.issues;
    const i = (issues ?? []).find((x) => x.number === number);
    return i ? { listed: true, labels: i.labels ?? [], pause: i.pause, pending: i.pending } : { listed: false };
  });
}

/**
 * After a view marked Live missed D's pause (R9.24), gathers the reads that name the stage that
 * lost it (R1.14): D's labels on GitHub and in `gh nibfin status --json`; D in a new server and
 * page on the same view, read for a short bounded wait and then stopped (a page load reads status
 * afresh, and the Live page's own server cannot be opened again, R9.26); then the Live page's
 * update marker, whether its document was kept, and D there as the last read. Runs only after
 * the window failed, so it never extends or loosens that check. Never throws.
 */
async function diagnoseLiveMiss(
  ctx: RunContext,
  secrets: Secrets,
  name: View,
  page: Page,
  before: PauseView,
  D: { number: number; title: string },
): Promise<LiveMissReads> {
  const exec = ctx.sandbox.execution;
  const github = await attempt(async () => ({ labels: (await readIssue(ctx.github, exec, D.number)).labels }));
  const status = await statusIssue(ctx, name, exec, D.number);
  const fresh = await attempt(async () => {
    const opened = await openFreshView(ctx, secrets, name, name === 'repo' ? exec : undefined);
    try {
      return await until(
        () => pauseView(opened.page, D.title),
        (v) => pauseAppeared(before, v),
        FRESH_READ_MS,
        2000,
      );
    } finally {
      await opened.stop();
    }
  });
  const liveMarker = await attempt(() => readUpdateMarker(page));
  const liveSameDocument = await attempt(() => sameDocument(page));
  const live = await attempt(() => pauseView(page, D.title));
  return { github, status, fresh, liveMarker, liveSameDocument, live, before };
}

async function remoteChange(ctx: RunContext, secrets: Secrets, markers: Record<string, string>, notes: string[]) {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  const f = await ensureFixtures(gh, ctx.sandbox);
  const dashP = await startDashboard(ctx, secrets);
  const dashR = await startDashboard(ctx, secrets);
  try {
    const person = (await openPage(ctx)).page;
    await openDashboard(person, dashP);
    await gotoView(person, 'person');
    markers.person = await readUpdateMarker(person);
    const repo = (await openPage(ctx)).page;
    await openDashboard(repo, dashR);
    await gotoView(repo, 'repo');
    await selectRepo(repo, exec);
    markers.repo = await readUpdateMarker(repo);
    const views = [
      ['person', person],
      ['repo', repo],
    ] as const;

    // D must be listed with a Pause or Resume control and no pause marker before the edit. As a
    // pending Issue it may offer only Resume (R9.55, R5.51), so the edit can only show up as a
    // new pause marker or a Resume control it did not have before.
    const before: Record<string, PauseView> = {};
    for (const [name, page] of views) {
      const v = await until(
        () => pauseView(page, f.D.title),
        (x) => pausePreconditionProblem(x) === undefined,
        POLL_MS + TOLERANCE_MS,
        2000,
      );
      const problem = pausePreconditionProblem(v);
      if (problem !== undefined) {
        throw new Error(
          `precondition: fixture D is not ready for the edit in the ${name} view (${problem}; saw: ${describePauseView(v)}); nothing was edited and nothing is asserted about R9.24`,
        );
      }
      before[name] = v;
    }

    const D = await readIssue(gh, exec, f.D.number);
    check(
      D.labels.includes('pending'),
      'R9.24',
      'fixture D to keep pending (so the label event dispatches nothing)',
      `[${D.labels.join(', ')}]`,
    );
    let pauseAdded = false;
    let failed = false;
    let error: unknown;
    try {
      pauseAdded = true;
      await gh.rest('POST', `/repos/${exec}/issues/${D.number}/labels`, { labels: ['pause'] });
      // Every view's window starts at the edit, not when its own check starts.
      const changedAt = Date.now();
      let liveSeen = 0;
      for (const [name, page] of views) {
        const shown = (after: PauseView) =>
          `before the edit: ${describePauseView(before[name] as PauseView)}; after: ${describePauseView(after)}`;
        if (markers[name] === 'live') {
          const ms = await seenWithin(
            page,
            async () => pauseAppeared(before[name] as PauseView, await pauseView(page, D.title)),
            Math.max(0, POLL_MS + TOLERANCE_MS - (Date.now() - changedAt)),
          );
          if (ms === undefined) {
            // The window has already failed; these reads only name where the pause was lost.
            const reads = await diagnoseLiveMiss(ctx, secrets, name, page, before[name] as PauseView, D);
            const after = reads.live.ok
              ? shown(reads.live.value)
              : `before the edit: ${describePauseView(before[name] as PauseView)}; after: unreadable (${reads.live.error})`;
            fail(
              'R9.24',
              `the ${name} view (marked Live) to show D's pause (added on GitHub) within ${(POLL_MS + TOLERANCE_MS) / 1000} s of the edit, without navigation`,
              `not shown; ${after}; diagnosis: ${liveMissDiagnosis(reads).text}`,
            );
          }
          check(await sameDocument(page), 'R9.24', `no reload of the ${name} view`, 'the document was reloaded');
          notes.push(
            `${name} view showed a pause added on GitHub ${Math.round((Date.now() - changedAt) / 1000)} s after the edit`,
          );
          liveSeen++;
        } else {
          // Read D again after each manual refresh until the pause shows or the bound passes.
          // The one retry uses the same method, so a Refresh control that does not re-read
          // GitHub still fails here instead of being masked by a fresh view.
          let current = page;
          const outcome = await pauseAfterManualRefresh({
            before: before[name] as PauseView,
            refresh: async () => {
              const r = await refreshedBy(ctx, secrets, current, name, name === 'repo' ? exec : undefined);
              current = r.page;
              return r.method;
            },
            read: () => pauseView(current, D.title),
            since: changedAt,
            boundMs: MANUAL_PAUSE_WAIT_MS,
            everyMs: MANUAL_PAUSE_POLL_MS,
            attempts: MANUAL_PAUSE_REFRESHES,
            now: Date.now,
            sleep,
          });
          if (!outcome.seen) {
            const marker = await readUpdateMarker(current).catch((e: Error) => `unreadable (${e.message})`);
            fail(
              'R9.8',
              `the ${name} view (marked manual) to show D's pause within ${MANUAL_PAUSE_WAIT_MS / 1000} s of a manual refresh (one more refresh allowed)`,
              manualPauseMissed({
                outcome,
                before: before[name] as PauseView,
                boundMs: MANUAL_PAUSE_WAIT_MS,
                marker,
                header: await headerText(current),
              }),
            );
          }
          const k = outcome.refreshes.length;
          const lastRefresh = outcome.refreshes[k - 1] as ManualRefresh;
          notes.push(
            `${name} view is manual and showed the pause ${Math.round((Date.now() - changedAt - lastRefresh.atMs) / 1000)} s after refresh ${k} (${lastRefresh.method})`,
          );
        }
      }
      check(
        liveSeen > 0,
        'R9.24',
        'the server to push changes made elsewhere to at least one view marked Live',
        'neither the person nor the repo view is Live',
      );
    } catch (e) {
      failed = true;
      error = e;
    }
    // Always remove the pause again; an earlier failure keeps its own message and a
    // clean-up failure is then only logged.
    if (pauseAdded) {
      try {
        await unpauseD(ctx, exec, D.number);
      } catch (e) {
        if (!failed) {
          failed = true;
          error = e;
        } else {
          ctx.log(`removing pause from fixture D failed: ${(e as Error).message}`);
        }
      }
    }
    if (failed) throw error;
  } finally {
    await dashP.stop();
    await dashR.stop();
  }
}

/** How long fixture E's Shape delays: long enough for the checks of a busy station, after which the job ends by itself. */
const E_DELAY_S = 8 * 60;
/** How long E's container may take to end, from its start: the delay and what the stage does around it. */
const E_END_MS = E_DELAY_S * 1000 + 10 * 60_000;
/** How long E's job may take to start: the Issue's route job runs first. */
const E_START_MS = 20 * 60_000;
/** The Dashboard shows a change nibfin-host pushes within 20 s of the container event (Proposal R9.23). */
const PUSH_MS = 20_000;

/** Fixture E's body: its script (Proposal R8.26) keeps E's one local Job busy in Shape for `E_DELAY_S`. */
export const FIXTURE_E_BODY = withScript(FIXTURE_BODY, { 'shape-author': { delay: E_DELAY_S } });

/**
 * dashboard-updates' Runner precondition: every provisioned slot is idle and on the `scripted`
 * provider before fixture E is created, so E's job runs its script and no AI (Proposal R8.27). The
 * failure names nibfin-host as status reports it. After an earlier scenario recorded a Runner change,
 * the failure is run state naming that change, any restore after it and the next step
 * (`withRunnerHistory`).
 */
export async function localRunnerPrecondition(host: RunnerHost): Promise<void> {
  await withRunnerHistory(host.github, async () => {
    try {
      await waitForIdleRunners(host);
      await requireProvider(host, 'scripted');
    } catch (error) {
      if (host.signal.aborted) throw error;
      throw new Error(
        `precondition: fixture E needs every Runner slot idle on scripted: ${(error as Error).message}; nothing was created and nothing is asserted about the product`,
        { cause: error },
      );
    }
  });
}

/** The container history of the execution repository since `since`. */
const eHistory = (host: RunnerHost, since: number) => containerHistory(host.exec, host.sandbox.execution, since);

/**
 * Waits for the first agent-stage container of Issue `n`. The harness reads Podman's event log every
 * 2 s, so the checks of the 20 s window after the start begin early in it.
 */
export async function waitForEStart(host: RunnerHost, n: number, since: number, timeoutMs = E_START_MS) {
  const from = host.now();
  let history: JobContainer[] = [];
  const start = await remoteWait(host, `an agent-stage container of #${n}`, timeoutMs, 2000, async () => {
    history = await eHistory(host, since);
    return agentContainers(history, n)[0];
  }).catch((error: unknown) => {
    if (host.signal.aborted || !/^timed out after/.test((error as Error).message)) throw error;
    return undefined;
  });
  if (start) return start;
  return fail(
    'R9.23',
    `a local Nibfin Job container for fixture E (#${n}) with an agent stage to start`,
    jobStartMissing({ issue: n, waitedMs: host.now() - from, containers: history, jobs: await readEJobs(host, n, since) }),
  );
}

/** Waits for the end of E's container, whose `died` event gives the time. */
async function waitForEEnd(host: RunnerHost, c: JobContainer, since: number): Promise<JobContainer & { endedAt: number }> {
  const bound = Math.max(0, (c.startedAt ?? host.now()) + E_END_MS - host.now());
  return remoteWait(host, `the end of E's ${describeContainer(c)}`, bound, 2000, async () => {
    const now = (await eHistory(host, since)).find((x) => x.container === c.container);
    return now?.endedAt === undefined ? undefined : { ...now, endedAt: now.endedAt };
  });
}

/** A failure that does not stop the checks after it and is reported when they are done. */
type Late = string[];

/**
 * The single local Job for fixture E, pushed by nibfin-host to the Station view without navigation
 * (Proposal R9.23, R9.5): busy with its local log and a 24-hour peak of at least 1, then back to
 * 0 busy once the job ended by itself.
 */
async function localJob(
  ctx: RunContext,
  secrets: Secrets,
  markers: Record<string, string>,
  notes: string[],
  late: Late,
  quiet: { watch?: LeftoverWatch },
) {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  const host = runnerHostOf(ctx);
  await localRunnerPrecondition(host);
  if (await findByTitle(gh, exec, fixtureTitle('E')))
    throw new Error(
      'precondition: fixture E already exists in this run; nothing was created and nothing is asserted about the product',
    );
  quiet.watch = await assertQuietSandboxes({ github: gh, sandboxes: ctx.sandbox, host });
  const total = runnerCount(ctx.facts);

  const dashP = await startDashboard(ctx, secrets);
  const dashR = await startDashboard(ctx, secrets);
  let E: Issue | undefined;
  let ended = false;
  let since = 0;
  /** When E's container has to have ended, once it started. */
  let endBy: number | undefined;
  try {
    // The run strip is read in the execution repo view, which lists every open Issue
    // without native search (R5.49), so E can appear there without the search index lag.
    // A manual refresh may replace this page with a fresh view on the same repository.
    let repoPage = (await openPage(ctx)).page;
    await openDashboard(repoPage, dashP);
    await gotoView(repoPage, 'repo');
    await selectRepo(repoPage, exec);
    // Read before E exists, so an unreadable marker (R9.8) fails with nothing created.
    markers.repoLocal = await readUpdateMarker(repoPage);
    const runner = (await openPage(ctx)).page;
    await openDashboard(runner, dashR);
    await gotoView(runner, 'station');
    markers.station = await readUpdateMarker(runner);
    check(
      markers.station === 'live',
      'R9.23',
      'the Station view marked Live, because nibfin-host pushes its changes',
      `marked ${markers.station}; header: "${(await headerText(runner)).slice(0, 200)}"; status: ${await hostNow(host)}`,
    );

    // A minute earlier, so a small difference between this clock and Podman's loses no event.
    since = Date.now() - 60_000;
    E = await createIssue(gh, exec, fixtureTitle('E'), FIXTURE_E.labels, await me(gh), FIXTURE_E_BODY);
    const createdAt = Date.now();
    const issue = E;
    const n = issue.number;
    const start = await waitForEStart(host, n, since);
    const jobStart = start.startedAt;
    endBy = jobStart + E_END_MS;
    const readStation = () => readStationNow(runner);
    const runnerDiagnosis = async () => ({
      last: await runnerRead(runner, n),
      jobs: await readEJobs(host, n, since),
      host: await hostNow(host),
    });
    // The checks below need E's job to run. When it ended meanwhile, their failure says nothing about the product.
    const whileBusy = async <T>(checks: () => Promise<T>): Promise<T> => {
      const ended = async () => {
        const at = Date.now();
        const c = (await eHistory(host, since)).find((x) => x.container === start.container);
        const early = c && endedEarly(c, at);
        if (early !== undefined) throw new Error(early);
      };
      let value: T;
      try {
        value = await checks();
      } catch (error) {
        // An unreadable event log must not hide the check's own failure.
        await ended().catch((e: Error) => {
          if (e.message.startsWith('harness: ')) throw e;
        });
        throw error;
      }
      await ended();
      return value;
    };

    // The 20 s count from the container start alone, so the Station view is watched while the repo view
    // waits for E to be listed. When the window ends unseen, the view, E's jobs and status are read at
    // once, so a failure shows what the page held then and not after the repo-view checks (R1.14).
    const busyReads: JudgeRead[] = [];
    const busySeen = rowsWithin({
      read: readStation,
      judge: (read) => stationBusy(read, n),
      deadline: jobStart + PUSH_MS,
      everyMs: 1000,
      reads: busyReads,
      now: Date.now,
      sleep,
    }).then(async (at) => ({ at, missed: at === undefined ? await runnerDiagnosis() : undefined }));
    const { stripMs, repoLive } = await whileBusy(async () => {
      const r = await eInRepoView(ctx, secrets, { issue, createdAt, jobStart, page: repoPage, marker: markers.repoLocal as string, notes });
      repoPage = r.page;
      return r;
    });

    await whileBusy(async () => {
      const busy = await busySeen;
      const reloaded = busy.at !== undefined && !(await sameDocument(runner));
      if (busy.at === undefined || reloaded)
        fail(
          'R9.23',
          `a Running jobs item for #${n} with its stage and a time, and at least 1 busy in the count, within ${PUSH_MS / 1000} s of the Job container start, without navigation`,
          runnerPushMissed({
            issue: n,
            container: start,
            event: 'the container start',
            eventAt: jobStart,
            windowMs: PUSH_MS,
            reads: busyReads,
            ...(busy.missed ?? (await runnerDiagnosis())),
            reloaded,
          }),
        );
      const status = await readHostStatus(host.ghNibfin);
      const job = status.nibfinHost?.jobs.find((j) => j.id === start.job);
      check(
        job?.state === 'running' && job.issue === n && job.repo === exec,
        'R9.5',
        `status to list the job the Running jobs item shows (job ${start.job ?? 'unknown'} of #${n})`,
        () => hostText(status),
      );
      await localLog(host, runner, n, start.job as string, ctx.secretValues());
      await peakWhileRunning(runner);
      check(await sameDocument(runner), 'R9.23', 'no reload of the Station view', 'the document was reloaded');
    });

    // R9.2 is judged last and reported last: its failure must not keep the checks after it from running.
    try {
      await whileBusy(() => sameIssueElement(host, runner, repoPage, issue, since));
    } catch (error) {
      const text = (error as Error).message;
      if (!text.startsWith('R9.2:')) throw error;
      late.push(text);
    }

    // The job ends by itself; pause keeps E from starting another one.
    await gh.rest('POST', `/repos/${exec}/issues/${n}/labels`, { labels: ['pause'] });
    const end = await waitForEEnd(host, start, since);
    ended = true;
    const idleReads: JudgeRead[] = [];
    const idleAt = await rowsWithin({
      read: readStation,
      judge: (read) => stationIdle(read, n, total),
      deadline: end.endedAt + PUSH_MS,
      everyMs: 1000,
      reads: idleReads,
      now: Date.now,
      sleep,
    });
    const reloaded = idleAt !== undefined && !(await sameDocument(runner));
    if (idleAt === undefined || reloaded)
      fail(
        'R9.23',
        `0 busy of ${total} concurrent jobs and no Running jobs item with #${n} within ${PUSH_MS / 1000} s of the Job container end, without navigation`,
        runnerPushMissed({
          issue: n,
          container: end,
          event: 'the container end',
          eventAt: end.endedAt,
          windowMs: PUSH_MS,
          reads: idleReads,
          ...(await runnerDiagnosis()),
          reloaded,
        }),
      );
    const history = await eHistory(host, since);
    const mine = agentContainers(history, n);
    if (mine.length !== 1) {
      const open = (await openIssues(gh, exec)).map((i) => `#${i.number} [${i.labels.join(', ')}]`);
      fail(
        'R9.23',
        'exactly one local Job with an agent stage, for fixture E',
        `${mine.length} started: ${describeContainers(mine)}; open Issues: ${open.join('; ')}; other Job containers: ${describeContainers(history.filter((c) => !mine.some((m) => m.container === c.container)))}`,
      );
    }
    notes.push(
      `E's Job: run strip in progress after ${Math.round(stripMs / 1000)} s${repoLive ? '' : ' (manual repo view, after a refresh)'}, station busy with its local log and a 24-hour peak of at least 1, then 0 busy ${Math.round((idleAt - end.endedAt) / 1000)} s after the job ended, one local Job`,
    );
  } finally {
    await dashP.stop();
    await dashR.stop();
    if (E && !ended) await settleE(host, E, since, endBy && Math.max(60_000, endBy - Date.now())).catch((e: Error) => ctx.log(`settling fixture E failed: ${e.message}`));
  }
}

/**
 * E in the repo view while its job runs: listed (Proposal R9.24 when the view is Live, else R9.8 after a
 * manual refresh), and its run strip in progress within 20 s of the later of the job start and E's first
 * appearance (R9.23), or after a manual refresh (R9.2). Returns the page it ended on.
 */
async function eInRepoView(
  ctx: RunContext,
  secrets: Secrets,
  o: { issue: Issue; createdAt: number; jobStart: number; page: Page; marker: string; notes: string[] },
): Promise<{ stripMs: number; repoLive: boolean; page: Page }> {
  const { issue, createdAt, jobStart, marker, notes } = o;
  const exec = ctx.sandbox.execution;
  let page = o.page;
  const listedNow = async () => (await issueElement(page, issue.title).count().catch(() => 0)) > 0;
  // What the view showed when E is missing, naming its marker and timing (R1.14).
  // A manual view passes what its last read showed; a Live view's Issues are read here.
  const notListed = async (manual?: {
    refreshes: ManualRefresh[];
    waitedMs: number;
    boundMs: number;
    shown: ShownIssue[] | undefined;
  }) =>
    issueNotListed({
      ...manual,
      marker: marker,
      markerAfter: await readUpdateMarker(page).catch((e: Error) => `unreadable (${e.message})`),
      header: await headerText(page),
      shown: manual ? manual.shown : await shownIssues(page),
      sinceCreatedMs: Date.now() - createdAt,
      sinceJobStartMs: Date.now() - jobStart,
    });
  const repoLive = marker === 'live';
  // One manual refresh-and-read sequence on the repo view, keeping the page it ends on.
  const refreshRepoUntil = <T>(read: () => Promise<T>, seen: (v: T) => boolean, initial: T, attempts: number) =>
    afterManualRefresh({
      refresh: async () => {
        const r = await refreshedBy(ctx, secrets, page, 'repo', exec);
        page = r.page;
        return r.method;
      },
      read,
      seen,
      initial,
      since: createdAt,
      boundMs: MANUAL_REFRESH_WAIT_MS,
      everyMs: MANUAL_REFRESH_POLL_MS,
      attempts,
      now: Date.now,
      sleep,
    });
  if (repoLive) {
    // E reaches a Live repo view through GitHub (R9.24), without navigation.
    const listed = await seenWithin(page, listedNow, POLL_MS + TOLERANCE_MS);
    if (listed === undefined)
      fail(
        'R9.24',
        `E listed in the repo view (marked Live) within ${(POLL_MS + TOLERANCE_MS) / 1000} s, without navigation`,
        await notListed(),
      );
  } else {
    // A manual view is not expected to change without navigation (R9.8): refresh it first.
    // The one retry uses the same method, so a Refresh control that does not re-read GitHub
    // still fails here instead of being masked by a fresh view.
    const outcome = await refreshRepoUntil(
      async () => ({ listed: await listedNow(), shown: await shownIssues(page) }),
      (v) => v.listed,
      { listed: false, shown: undefined as ShownIssue[] | undefined },
      MANUAL_REFRESH_ATTEMPTS,
    );
    if (!outcome.seen)
      fail(
        'R9.8',
        `E listed in the repo view (marked manual) within ${MANUAL_REFRESH_WAIT_MS / 1000} s of a manual refresh (one more refresh allowed)`,
        await notListed({
          refreshes: outcome.refreshes,
          waitedMs: outcome.waitedMs,
          boundMs: MANUAL_REFRESH_WAIT_MS,
          shown: outcome.last.shown,
        }),
      );
    const k = outcome.refreshes.length;
    const lastRefresh = outcome.refreshes[k - 1] as ManualRefresh;
    notes.push(
      `repo view is manual and listed E ${Math.round((Date.now() - createdAt - lastRefresh.atMs) / 1000)} s after refresh ${k} (${lastRefresh.method})`,
    );
  }
  // E was just seen, so now is E's first appearance; its strip counts 20 s from the later
  // of the Job start and that appearance, since an unlisted Issue cannot show a strip.
  const startedAt = Math.max(jobStart, Date.now());
  const elementText = async (p: Page) =>
    `${await visibleText(issueElement(p, issue.title)).catch(() => '')} ${await issueElement(p, issue.title)
      .locator('[aria-label]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).join(' '))
      .catch(() => '')}`;
  const inProgress = async (p: Page) => /in progress|running|queued/i.test(await elementText(p));
  let stripMs: number;
  if (repoLive) {
    const ms = await seenWithin(page, () => inProgress(page), Math.max(0, 20_000 - (Date.now() - startedAt)));
    check(
      ms !== undefined && (await sameDocument(page)),
      'R9.23',
      "E's run strip to show an in-progress run within 20 s of the Job start (or of E's first appearance, if later), without navigation",
      'not shown',
    );
    stripMs = ms as number;
  } else if (await inProgress(page)) {
    stripMs = Date.now() - startedAt;
  } else {
    // The just-refreshed manual page may predate the run; one more refresh with the same
    // method is allowed. Judged under R9.2 after a refresh, not as an update without navigation.
    const strip = await refreshRepoUntil(() => inProgress(page), (v) => v, false, 1);
    if (!strip.seen) {
      const r = strip.refreshes[0] as ManualRefresh;
      const t = (await elementText(page)).replace(/\s+/g, ' ').trim();
      fail(
        'R9.2',
        "E's run strip to show an in-progress run after a manual refresh of the repo view (marked manual)",
        `not shown after ${r.method} at +${Math.round(r.atMs / 1000)} s after E was created and ${Math.round(strip.waitedMs / 1000)} s of reads; E's element: "${t.length > 200 ? `${t.slice(0, 200)}…` : t}"`,
      );
    }
    stripMs = Date.now() - startedAt;
  }
  return { stripMs, repoLive, page };
}

/** How long the log dialog may take to show the log, and nibfin-host to have its first line. */
const LOG_MS = 30_000;

/**
 * The local log of a running job (Proposal R9.5, R4.59), opened from the job's own item of the Running
 * jobs list: the dialog must show the first lines nibfin-host's log command returned for the same job
 * id just before. `secrets` are removed from what a failure quotes of either log.
 */
export async function localLog(
  host: Pick<RunnerHost, 'exec' | 'github'>,
  page: Page,
  n: number,
  jobId: string,
  secrets: string[],
  { logMs, drawMs } = { logMs: LOG_MS, drawMs: DRAW_MS },
): Promise<void> {
  const expected = await until(async () => firstLogLines(await readHostLog(host, jobId)), Boolean, logMs, 2000);
  if (!expected)
    throw new Error(
      `R9.5: the local log of job ${jobId} could not be judged: nibfin-host's log command returned no whole line in ${logMs / 1000} s`,
    );
  const find = async () => {
    const list = page.getByRole('list', { name: RUNNING_JOBS }).first();
    const all = (await list.count()) ? await readRunnerRows(list) : [];
    const at = all.findIndex((r) => (r.within === undefined || r.within < 0) && issueRef(n).test(r.text));
    if (at < 0) return { rows: all };
    // The item is found by its position among the list's items: Playwright's own text filter joins
    // adjacent elements without a space ("Scripted 1Busyo/r#7"), so a word is not found in it.
    const row = list.locator(RUNNER_ROW).nth(at);
    const open = row.getByRole('button', { name: /\blog\b/i }).or(row.getByRole('link', { name: /\blog\b/i })).first();
    return { rows: all, slot: all[at], open: (await open.isVisible()) ? open : undefined };
  };
  const { rows, slot, open } = await until(find, (f) => f.open !== undefined, drawMs, 250);
  if (!open) {
    const shown = rows.filter((r) => r.within === undefined || r.within < 0).map((r) => quote(r.text)).join(' | ') || 'none';
    return fail(
      'R9.5',
      `a control that opens the local log on the Running jobs item of #${n}`,
      slot ? `none; the item: ${quote(slot.text)}` : `no such item; the Running jobs items: ${shown}`,
    );
  }
  await open.click();
  const d = await dialog(page);
  const shown = await until(
    () => visibleText(d).catch((e: Error) => `(unreadable: ${e.message})`),
    (t) => logProblem(expected, t, secrets) === undefined,
    logMs,
    500,
  );
  const problem = logProblem(expected, shown, secrets);
  if (problem !== undefined) fail('R9.5', `the local log of job ${jobId} (#${n}) in its dialog`, problem);
  await closeDialog(page);
}

/**
 * That the Last 24 hours card of the Station view counts the running job: a peak of at least 1 job at
 * once while E's job runs (Proposal R9.5). The card is drawn from the Worker's records and the running
 * jobs, so a card that says its records are unavailable is only the local state and is not judged here.
 */
async function peakWhileRunning(page: Page): Promise<void> {
  const chart = await until(() => readChartText(page), (t) => (shownPeak(t) ?? 0) >= 1 || /not available/i.test(t ?? ''), DRAW_MS, 500);
  if ((shownPeak(chart) ?? 0) >= 1 || /not available/i.test(chart ?? '')) return;
  fail('R9.5', "a Last 24 hours peak of at least 1 job at once while E's job runs", chart === undefined ? 'no Last 24 hours card' : quote(chart));
}

/** The same Issue element for E in the Station view, while the station is busy with it, as in the repo view (Proposal R9.2). */
async function sameIssueElement(host: RunnerHost, runner: Page, repoPage: Page, issue: Issue, since: number): Promise<void> {
  const inRunner = issueElement(runner, issue.title);
  const from = Date.now();
  if (!(await reaches(inRunner.first(), 'attached', DRAW_MS))) {
    const waitedMs = Date.now() - from;
    fail(
      'R9.2',
      "E's Issue element in the Station view while busy",
      runnerIssueMissing({
        issue: issue.number,
        title: issue.title,
        url: issue.html_url,
        read: await runnerRead(runner, issue.number, issue.html_url),
        waitedMs,
        boundMs: DRAW_MS,
        jobs: await readEJobs(host, issue.number, since),
      }),
    );
  }
  const runnerFeatures = await issueFeatures(inRunner, issue);
  const repoFeatures = await issueFeatures(issueElement(repoPage, issue.title), issue);
  check(
    JSON.stringify(runnerFeatures) === JSON.stringify(repoFeatures),
    'R9.2',
    'the same Issue element in the repo and Station views',
    JSON.stringify({ repoFeatures, runnerFeatures }),
  );
}

/**
 * After a failure while E's job could still run or start: adds `pause` to E and waits until no
 * container of E runs and nibfin-host lists no job of it, so no Job outlives the scenario.
 */
export async function settleE(host: RunnerHost, E: Pick<Issue, 'number'>, since: number, boundMs = E_END_MS): Promise<void> {
  const exec = host.sandbox.execution;
  const labels = await labelsOf(host.github, exec, E.number);
  if (!labels.includes('pause')) await host.github.rest('POST', `/repos/${exec}/issues/${E.number}/labels`, { labels: ['pause'] });
  let last = 'nothing was read';
  try {
    await remoteWait(host, `every job of fixture E (#${E.number}) to end`, boundMs, 10_000, async () => {
      const running = (await eHistory(host, since)).filter((c) => c.issue === E.number && c.endedAt === undefined);
      const status = await readHostStatus(host.ghNibfin);
      const jobs = (status.nibfinHost?.jobs ?? []).filter((j) => j.repo === exec && j.issue === E.number && j.state !== 'held');
      last = `containers without an end: ${describeContainers(running)}; ${hostText(status)}`;
      return running.length || jobs.length || jobListProblem(status) !== undefined ? undefined : true;
    });
  } catch (error) {
    throw new Error(`${(error as Error).message}; last read: ${last}`, { cause: error });
  }
  host.log(`fixture E (#${E.number}) was paused and its jobs ended after the scenario stopped early`);
}

/** When the page clock was installed and when the Dashboard load began, in harness milliseconds. */
export interface ClockOrder {
  installedAt: number;
  loadAt: number;
}

/** The first freshness element's visible text and `data-state`, or that there is none; never throws. */
async function freshnessText(page: Page): Promise<string> {
  try {
    const el = page.locator('[data-slot="freshness"]');
    if ((await el.count()) === 0) return 'no freshness element';
    const first = el.first();
    const state = await first.getAttribute('data-state', { timeout: 1000 });
    return `freshness element "${await visibleText(first)}" data-state=${state === null ? 'none' : `"${state}"`}`;
  } catch (error) {
    return `freshness element unreadable: ${(error as Error).message.split('\n')[0]}`;
  }
}

/**
 * Moves the page clock two hours and judges whether the page then marks its data stale (a stale
 * marker, or a two-hour age, that was not there before). The clock must have been installed before
 * the page loaded, or timers the page armed while loading stay native and never fire. `observed`
 * names the page text, the freshness element and the clock order (Proposal R9.34, R1.14).
 */
export async function staleAfterClockMove(
  page: Page,
  clock: ClockOrder,
  ms = DRAW_MS,
): Promise<{ stale: boolean; observed: string }> {
  const STALE = /\b(stale|outdated|out of date|[2-9]\s?h(ours?)?\s+ago|1[0-9]{2}\s?m(in(utes?)?)?\s+ago)\b/i;
  const early = await bodyText(page);
  await page.clock.fastForward('02:00:00');
  const late = await awaitText(page, STALE, ms, countMatches(early, STALE));
  const lead = clock.loadAt - clock.installedAt;
  const order =
    lead >= 0
      ? `page clock installed ${lead} ms before the Dashboard load began`
      : `page clock installed ${-lead} ms after the Dashboard load began`;
  return {
    stale: late !== early && countMatches(late, STALE) > countMatches(early, STALE),
    observed: `${late.slice(0, 300)}; ${await freshnessText(page)}; ${order}`,
  };
}

async function failures(ctx: RunContext, secrets: Secrets, markers: Record<string, string>, notes: string[]) {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  const f = await ensureFixtures(gh, ctx.sandbox);
  const dash = await startDashboard(ctx, secrets);
  let stopped = false;
  try {
    const { page } = await openPage(ctx);
    // The clock goes in before the Dashboard loads, so every timer the Dashboard arms (such as the
    // freshness indicator's) runs under it; it keeps real time until the stale check moves it.
    const clock: ClockOrder = { installedAt: Date.now(), loadAt: 0 };
    await page.clock.install();
    clock.loadAt = Date.now();
    await openDashboard(page, dash);
    // A failed read. Only selected, not confirmed as open: the read of this repository fails
    // by design, and the check below judges the page text itself.
    // Failure words the repo view already shows do not end the wait; only a new one does.
    const FAIL_READ = /not found|failed|error|cannot|could not|unable/i;
    await gotoView(page, 'repo');
    const failsBefore = countMatches(await bodyText(page), FAIL_READ);
    await selectRepo(page, 'taco3064/nibfin-e2e-no-such-repository-298', { confirm: false });
    const t = await awaitText(page, FAIL_READ, DRAW_MS, failsBefore);
    check(
      FAIL_READ.test(t),
      'R9.34',
      'a failed read of a missing repository marked as a failure',
      t.slice(0, 300),
    );
    check(
      !/\b(healthy|all good|up to date)\b/i.test(t),
      'R9.34',
      'no health shown as fine for an unreadable repository',
      t.slice(0, 300),
    );

    // A stopped server.
    const OUTDATED = /outdated|stale|offline|disconnected|stopped|reconnect|not updating|lost/i;
    await gotoView(page, 'person');
    const outdatedBefore = countMatches(await bodyText(page), OUTDATED);
    await dash.stop();
    stopped = true;
    // Only with nothing left on the port is a click guaranteed to reach no server.
    if (!(await portClosed(dash.port)))
      throw new Error(
        `harness: the Dashboard on 127.0.0.1:${dash.port} still accepts connections after it was stopped; nothing was clicked`,
      );
    // Up to 15 s for the page to react: the Live marker gone from where the marker is read, and a
    // new outdated mark; words the person view showed before the stop do not end the wait.
    await Promise.all([
      markers.person === 'live'
        ? page
            .locator('header, [role="banner"], main')
            .getByText(/^\s*live\s*$/i)
            .filter({ visible: true })
            .first()
            .waitFor({ state: 'detached', timeout: 15_000 })
            .catch(() => {})
        : undefined,
      awaitText(page, OUTDATED, 15_000, outdatedBefore),
    ]);
    if (markers.person === 'live') {
      const marker = await readUpdateMarker(page).catch(() => 'neither');
      check(marker !== 'live', 'R9.8', 'the header no longer Live after the server stopped', marker);
    }
    const after = await bodyText(page);
    check(
      OUTDATED.test(after),
      'R9.34',
      'the page to say its data may be outdated once updates stopped',
      after.slice(0, 300),
    );
    // D offers Pause or Resume (R9.19); as a pending Issue it offers Resume (R9.55). Either way
    // the click goes to no server, so it must fail and leave D unchanged on GitHub.
    const control = issueElement(page, f.D.title)
      .getByRole('button', { name: /^(pause|resume)\b/i })
      .first();
    check(await control.count(), 'R9.34', 'a Pause or Resume control on D to try without a server', 'none');
    // The locator matched the accessible name; a text-less button carries it in aria-label.
    const label =
      (await visibleText(control).catch(() => '')) || (await control.getAttribute('aria-label').catch(() => '')) || '';
    const controlName = /^\s*resume/i.test(label) ? 'Resume' : 'Pause';
    if (await control.isEnabled()) {
      const FAILED = /fail|error|could not|unable|not sent/i;
      const failedBefore = countMatches(await bodyText(page), FAILED);
      await control.click();
      const r = await awaitText(page, FAILED, DRAW_MS, failedBefore);
      check(
        FAILED.test(r),
        'R9.34',
        `a ${controlName} click without a server shown as a failure`,
        r.slice(0, 300),
      );
      check(
        !/\b(paused|resumed|success|succeeded|sent)\b/i.test(
          (await visibleText(issueElement(page, f.D.title))).replace(/not sent/gi, ''),
        ),
        'R9.34',
        'no success shown on D',
        'D shows success',
      );
    } else {
      notes.push(`without a server, ${controlName} on D is disabled (not success)`);
    }
    const D = await readIssue(gh, exec, f.D.number);
    check(
      !D.labels.includes('pause') && D.labels.includes('pending'),
      'R9.34',
      'D unchanged on GitHub (no pause, still pending)',
      `[${D.labels.join(', ')}]`,
    );
    const { stale, observed } = await staleAfterClockMove(page, clock);
    check(
      stale,
      'R9.34',
      'the data marked stale (a stale marker or a two-hour age that was not there before) after the page clock moved two hours',
      observed,
    );
    notes.push('a failed read and a stopped server are shown as such, never as success');
  } finally {
    if (!stopped) await dash.stop();
  }
}

export const dashboardUpdates = defineScenario({
  id: 'dashboard-updates',
  rules: ['R9.23', 'R9.24', 'R9.5', 'R9.8', 'R9.34', 'R9.2'],
  requires: ['nibfin'],
  async run(ctx, secrets) {
    const notes: string[] = [];
    const markers: Record<string, string> = {};
    const late: Late = [];
    const quiet: { watch?: LeftoverWatch } = {};
    let thrown: Error | undefined;
    try {
      await remoteChange(ctx, secrets, markers, notes);
      await localJob(ctx, secrets, markers, notes, late, quiet);
      await failures(ctx, secrets, markers, notes);
    } catch (error) {
      thrown = error as Error;
    }
    // Work the quiet check left out can be handed to this station later; a Job of it would not be a
    // fixture's, so no verdict of this run can be trusted once one started, or could not be ruled out.
    const started =
      quiet.watch && !ctx.signal?.aborted ? await leftoverStarted(runnerHostOf(ctx), quiet.watch) : undefined;
    if (started !== undefined) {
      const replaced = thrown
        ? thrown.message + (late.length ? `; a check before it had failed too: ${late.join('; ')}` : '')
        : late.length
          ? late.join('; ')
          : 'the checks had passed';
      throw new Error(
        `harness: work the sandboxes' quiet check left out, because it could not run on this station, ${started}; ` +
          'a Job that is not a fixture\'s can distort what this scenario reads, so nothing is asserted about the product; ' +
          'run again once that host has reconnected, or the Worker has taken the work back and it has run. ' +
          `The outcome this replaces: ${replaced}`,
        { cause: thrown },
      );
    }
    if (thrown) {
      if (!late.length) throw thrown;
      throw new Error(`${thrown.message}; a check before it had failed too: ${late.join('; ')}`, { cause: thrown });
    }
    if (late.length) throw new Error(`${late.join('; ')}; the checks after it passed: ${notes.join('; ')}`);
    notes.unshift(
      `markers: ${Object.entries(markers)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
    );
    return notes.join('; ');
  },
});
