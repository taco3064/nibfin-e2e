// Proposal R9.23, R9.24, R9.5, R9.8 and R9.34: how the Dashboard keeps its data current.
import type { Page } from 'playwright-core';
import type { RunContext } from '../../src/types.ts';
import {
  afterManualRefresh,
  BUSY_WORD,
  FIXTURE_E,
  check,
  describePauseView,
  fail,
  fixtureTitle,
  intervalMatches,
  issueNotListed,
  issueRef,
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
  ROW_TIME,
  RUNNER_ROW,
  runnerBusyMissed,
  runnerIdleMissed,
  idleRunnerOf,
  idleStart,
  idleWithin,
  jobEndOf,
  runnerIssueMissing,
  busyWithin,
  judgeRunnerRows,
  SHAPE_STAGE,
  selectJobStart,
  describeLeftOut,
  jobStartMissing,
} from './checks.ts';
import type {
  ContainerStart,
  ERun,
  ERunRecord,
  IdleRead,
  IdleWait,
  JudgeRead,
  ManualRefresh,
  LiveMissReads,
  PauseView,
  Read,
  RunnerRead,
  ShownIssue,
  StatusIssueRead,
} from './checks.ts';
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
import { json, runnerCount } from '../lib/github.ts';
import { requireProvider } from '../lib/runner-env.ts';
import { describeRegistrations, runnerHostOf, slotServiceStates, slotsOf, withRunnerHistory } from '../lib/runners.ts';
import type { SlotRegistration } from '../lib/runners.ts';
import { withScript } from '../lib/script.ts';
import type { Issue } from './github.ts';
import {
  bodyText,
  button,
  portClosed,
  defineScenario,
  gotoView,
  issueElement,
  openDashboard,
  openPage,
  podmanPs,
  readRunnerRows,
  readUpdateMarker,
  sameDocument,
  selectRepo,
  startDashboard,
  watchLocalJobStarts,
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
 * One read of the Runner view for a failed Runner check: each element the check may take as a
 * Runner row (its collapsed text and `aria-current` step text, and with `issueUrl` whether it
 * links to that Issue) or the reason it could not be read. With no row at all it adds an excerpt
 * of the view's text around the execution repository's registration names. Never throws.
 */
async function runnerRead(ctx: RunContext, p: Page, issueUrl?: string): Promise<RunnerRead> {
  const at = Date.now();
  try {
    const rows = await readRunnerRows(p, issueUrl);
    return rows.length ? { at, rows } : { at, rows, excerpt: await runnerExcerpt(ctx, p) };
  } catch (e) {
    return { at, rows: undefined, error: (e as Error).message };
  }
}

/**
 * The Runner view's text from the first to 300 characters past the last mention of any of the
 * execution repository's registration names, at most 2000 characters; the first 2000 characters,
 * saying why, when no name is found or the registrations cannot be listed.
 */
async function runnerExcerpt(ctx: RunContext, p: Page): Promise<string> {
  const MAX = 2000;
  const text = (await bodyText(p).catch((e: Error) => `(page text unreadable: ${e.message})`)).replace(/\s+/g, ' ');
  let names: string[];
  try {
    const regs = await ctx.github.list<SlotRegistration>(`/repos/${ctx.sandbox.execution}/actions/runners`, 'runners');
    names = regs.map((r) => r.name).filter(Boolean);
  } catch (e) {
    return `(registrations not listed: ${(e as Error).message}) ${text.slice(0, MAX)}`;
  }
  const hits = names.flatMap((n) => [text.indexOf(n), text.lastIndexOf(n)].filter((i) => i >= 0));
  if (!hits.length) return `(no registration name ${names.join(', ') || '(none)'} in the view) ${text.slice(0, MAX)}`;
  const from = Math.min(...hits);
  return text.slice(from, Math.min(Math.max(...hits) + 300, from + MAX));
}

/** The runs created since `since` and titled with Issue `n`, each with its self-hosted job; read-only, never throws. */
async function readERun(ctx: RunContext, n: number, since: number): Promise<ERun> {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  try {
    const iso = new Date(since).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const runs = await gh.list<ERunRecord & { display_title: string }>(
      `/repos/${exec}/actions/runs?created=${encodeURIComponent(`>=${iso}`)}`,
      'workflow_runs',
    );
    const out: ERunRecord[] = [];
    for (const r of runs.filter((x) => issueRef(n).test(x.display_title))) {
      const jobs = await gh.list<NonNullable<ERunRecord['job']> & { labels: string[] }>(
        `/repos/${exec}/actions/runs/${r.id}/jobs`,
        'jobs',
      );
      const job = jobs.find((j) => j.labels.includes('self-hosted'));
      out.push({
        id: r.id,
        status: r.status,
        conclusion: r.conclusion,
        updated_at: r.updated_at,
        ...(job
          ? {
              job: {
                status: job.status,
                conclusion: job.conclusion,
                runner_name: job.runner_name,
                started_at: job.started_at,
                completed_at: job.completed_at,
              },
            }
          : {}),
      });
    }
    return { issue: n, runs: out };
  } catch (e) {
    return { issue: n, runs: [], error: (e as Error).message };
  }
}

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

/**
 * Fixture E's body: its script (Proposal R8.26) holds Shape for 20 min, so E's one local Job stays
 * busy through the busy, run strip and refresh checks until the scenario cancels that run.
 */
export const FIXTURE_E_BODY = withScript(FIXTURE_BODY, { 'shape-author': { delay: 20 * 60 } });

/**
 * dashboard-updates' Runner precondition: at least two online claude Runners before fixture E is
 * dispatched. The failure names each registration read (id, status, labels) and, on Linux, each
 * Owner slot's local service state, so a stopped host service reads apart from a registration
 * GitHub only lists as offline; inside the podman machine VM on Windows the states are not read.
 * After an earlier scenario recorded a Runner change, the failure is run state naming that
 * change, any restore after it and the next step (`withRunnerHistory`).
 */
export async function localRunnerPrecondition(ctx: RunContext): Promise<void> {
  await withRunnerHistory(ctx.github, async () => {
    const regs = await ctx.github.list<SlotRegistration>(`/repos/${ctx.sandbox.execution}/actions/runners`, 'runners');
    if (regs.filter((r) => r.status === 'online').length >= 2) return;
    let units = '';
    if (ctx.target.platform === 'linux') {
      const host = runnerHostOf(ctx);
      // A failed read is named in the text; it never replaces the precondition itself.
      units = await Promise.resolve()
        .then(() => slotServiceStates(host.exec, host.env, slotsOf(runnerCount(ctx.facts))))
        .then(
          (states) => `; local units: ${[...states].map(([slot, state]) => `nibfin-runner-${slot}.service is ${state}`).join(', ')}`,
          (error: unknown) => `; local units not read: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    throw new Error(
      `precondition: two online claude Runners are needed before dispatch, found ${describeRegistrations(regs)}${units}; nothing was created and nothing is asserted about the product`,
    );
  });
}

/** The single local Job for fixture E: busy, back to idle, then its timeline interval (R9.23, R9.5). */
async function localJob(ctx: RunContext, secrets: Secrets, markers: Record<string, string>, notes: string[]) {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  await localRunnerPrecondition(ctx);
  if (await findByTitle(gh, exec, fixtureTitle('E')))
    throw new Error(
      'precondition: fixture E already exists in this run; nothing was created and nothing is asserted about the product',
    );
  await assertQuietSandboxes({ github: gh, sandboxes: ctx.sandbox, podmanPs: () => podmanPs(ctx), log: ctx.log });
  // E's Job must run its script, not real AI (Proposal R8.27).
  await withRunnerHistory(ctx.github, () => requireProvider(runnerHostOf(ctx), 'scripted'));

  const watcher = await watchLocalJobStarts(ctx);
  const dashP = await startDashboard(ctx, secrets);
  const dashR = await startDashboard(ctx, secrets);
  let E: Issue | undefined;
  let settled = false;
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
    await gotoView(runner, 'runner');
    markers.runner = await readUpdateMarker(runner);

    const from = Date.now();
    E = await createIssue(gh, exec, fixtureTitle('E'), FIXTURE_E.labels, await me(gh), FIXTURE_E_BODY);
    const createdAt = Date.now();
    // Only E's own Job container times the windows below: other Nibfin-image containers (a status
    // container, another Issue's Job) are left out by their labels, which must name the execution
    // repository and #E (R9.23).
    const issue = E;
    const waitFrom = Date.now();
    const picked = await until(
      async () => selectJobStart(watcher.starts(), exec, issue.number, from - 5000),
      (sel) => sel.start !== undefined,
      20 * 60_000,
      2000,
    );
    if (!picked.start) {
      const deadlineAt = Date.now();
      fail(
        'R9.23',
        'a local Nibfin Job container for fixture E (labels naming the execution repository and #E) to start',
        jobStartMissing({
          issue: issue.number,
          execution: exec,
          leftOut: picked.leftOut,
          waitedMs: deadlineAt - waitFrom,
          run: await readERun(ctx, issue.number, from - 5000),
          deadlineAt,
        }),
      );
    }
    const start: ContainerStart = picked.start;
    const jobStart = Math.min(Date.now(), start.at);
    // Only a Runner row that holds #E: other rows, legends and E's own track may say "busy" or "Shape".
    // Every judge reads all rows and their stages in one non-waiting read, so a row without a
    // stage element never stalls it for the page timeout, and judges the row it just read.
    const readRows = (p: Page) => () => readRunnerRows(p);
    // A live Runner view learns of the Job from podman events (R9.23), so its 20 s count from
    // the container start alone; it is watched while the repo view waits for E to be listed.
    // When the window ends unseen, the view and E's run are read at once, so a failure shows
    // what the page held at the deadline rather than after the repo-view checks (R1.14).
    const runnerDeadline = jobStart + 20_000;
    const runsSince = from - 5000;
    // Each judge read with its start, end and the row it judged; a thrown read counts as not
    // seen and is kept with its message, so a failure shows when each read ran and what it saw.
    const judgeReads: JudgeRead[] = [];
    type Missed = { ms: undefined; deadline: RunnerRead; run: ERun };
    const atDeadline = async (): Promise<Missed> => ({
      ms: undefined,
      deadline: await runnerRead(ctx, runner),
      run: await readERun(ctx, issue.number, runsSince),
    });
    const runnerBusy: Promise<{ ms: number } | Missed> =
      markers.runner === 'live'
        ? busyWithin({
            read: readRows(runner),
            n: issue.number,
            ms: Math.max(0, runnerDeadline - Date.now()),
            everyMs: 1000,
            reads: judgeReads,
            now: Date.now,
            sleep,
          }).then<{ ms: number } | Missed>((ms) => (ms === undefined ? atDeadline() : { ms }))
        : Promise.resolve({ ms: 0 });
    const listedNow = async () => (await issueElement(repoPage, issue.title).count().catch(() => 0)) > 0;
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
        marker: markers.repoLocal as string,
        markerAfter: await readUpdateMarker(repoPage).catch((e: Error) => `unreadable (${e.message})`),
        header: await headerText(repoPage),
        shown: manual ? manual.shown : await shownIssues(repoPage),
        sinceCreatedMs: Date.now() - createdAt,
        sinceJobStartMs: Date.now() - jobStart,
      });
    const repoLive = markers.repoLocal === 'live';
    // One manual refresh-and-read sequence on the repo view, keeping the page it ends on.
    const refreshRepoUntil = <T>(read: () => Promise<T>, seen: (v: T) => boolean, initial: T, attempts: number) =>
      afterManualRefresh({
        refresh: async () => {
          const r = await refreshedBy(ctx, secrets, repoPage, 'repo', exec);
          repoPage = r.page;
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
      const listed = await seenWithin(repoPage, listedNow, POLL_MS + TOLERANCE_MS);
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
        async () => ({ listed: await listedNow(), shown: await shownIssues(repoPage) }),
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
      const ms = await seenWithin(repoPage, () => inProgress(repoPage), Math.max(0, 20_000 - (Date.now() - startedAt)));
      check(
        ms !== undefined && (await sameDocument(repoPage)),
        'R9.23',
        "E's run strip to show an in-progress run within 20 s of the Job start (or of E's first appearance, if later), without navigation",
        'not shown',
      );
      stripMs = ms as number;
    } else if (await inProgress(repoPage)) {
      stripMs = Date.now() - startedAt;
    } else {
      // The just-refreshed manual page may predate the run; one more refresh with the same
      // method is allowed. Judged under R9.2 after a refresh, not as an update without navigation.
      const strip = await refreshRepoUntil(() => inProgress(repoPage), (v) => v, false, 1);
      if (!strip.seen) {
        const r = strip.refreshes[0] as ManualRefresh;
        const t = (await elementText(repoPage)).replace(/\s+/g, ' ').trim();
        fail(
          'R9.2',
          "E's run strip to show an in-progress run after a manual refresh of the repo view (marked manual)",
          `not shown after ${r.method} at +${Math.round(r.atMs / 1000)} s after E was created and ${Math.round(strip.waitedMs / 1000)} s of reads; E's element: "${t.length > 200 ? `${t.slice(0, 200)}…` : t}"`,
        );
      }
      stripMs = Date.now() - startedAt;
    }
    // The page the Runner view is read on: the live page, or a manually refreshed one.
    let runnerPage = runner;
    // How a manual Runner view was refreshed, for the R9.2 failure text.
    let runnerRefresh: ManualRefresh | undefined;
    // The row text the busy check matched: evidence of how the Dashboard names the Runner, for the idle failure.
    let busyRowText: string | undefined;
    if (markers.runner === 'live') {
      const busy = await runnerBusy;
      busyRowText = judgeReads.findLast((r) => r.matched)?.row;
      const reloaded = busy.ms !== undefined && !(await sameDocument(runner));
      if (busy.ms === undefined || reloaded) {
        const missed = busy.ms === undefined ? busy : undefined;
        const last = await runnerRead(ctx, runner);
        const run = await readERun(ctx, issue.number, runsSince);
        fail(
          'R9.23',
          `a Runner busy with #${issue.number}, its stage and a time within 20 s of the Job container start, without navigation`,
          runnerBusyMissed({
            issue: issue.number,
            start,
            execution: exec,
            firstReadAt: judgeReads[0]?.startedAt,
            lastJudgedAt: judgeReads.at(-1)?.endedAt,
            judgeReads,
            deadline: missed?.deadline,
            last,
            // The later read knows any completion time; the deadline's read stands in when it failed.
            run: run.error !== undefined && missed ? missed.run : run,
            deadlineAt: runnerDeadline,
            reloaded,
          }),
        );
      }
    } else {
      const r = await refreshedBy(ctx, secrets, runner, 'runner');
      const refreshedAt = Date.now();
      runnerPage = r.page;
      runnerRefresh = { method: r.method, atMs: refreshedAt - createdAt };
      // Wait for a row with everything the busy check needs, so it does not judge a half-drawn view.
      await runnerPage
        .locator(RUNNER_ROW)
        .filter({ hasText: issueRef(issue.number) })
        .filter({ hasText: BUSY_WORD })
        .filter({ hasText: SHAPE_STAGE })
        .filter({ hasText: ROW_TIME })
        .last()
        .waitFor({ state: 'attached', timeout: DRAW_MS })
        .catch(() => {});
      const judged = await judgeRunnerRows(readRows(runnerPage), issue.number, Date.now);
      busyRowText = judged.row;
      if (!judged.matched) {
        const read = await runnerRead(ctx, runnerPage);
        fail(
          'R9.5',
          `after a refresh, a Runner busy with #${issue.number}, its stage and a time`,
          runnerBusyMissed({
            issue: issue.number,
            start,
            execution: exec,
            firstReadAt: judged.startedAt,
            judgeReads: [judged],
            deadline: read,
            run: await readERun(ctx, issue.number, runsSince),
            deadlineAt: read.at,
            refresh: { method: r.method, atMs: refreshedAt - createdAt, sinceStartMs: refreshedAt - start.at },
          }),
        );
      }
    }

    // R9.2: the same Issue element in the Runner view while a Runner is busy with it.
    // Wait a bounded time for it to be drawn on the page the busy check used, then judge once.
    const inRunner = issueElement(runnerPage, issue.title);
    const runnerWaitFrom = Date.now();
    await inRunner.waitFor({ state: 'attached', timeout: DRAW_MS }).catch(() => {});
    if (!(await inRunner.count().catch(() => 0))) {
      const waitedMs = Date.now() - runnerWaitFrom;
      fail(
        'R9.2',
        `E's Issue element in the Runner view while busy`,
        runnerIssueMissing({
          issue: issue.number,
          title: issue.title,
          url: issue.html_url,
          read: await runnerRead(ctx, runnerPage, issue.html_url),
          marker: markers.runner,
          markerAfter: await readUpdateMarker(runnerPage).catch((e: Error) => `unreadable (${e.message})`),
          ...(runnerRefresh ? { refresh: runnerRefresh } : {}),
          waitedMs,
          boundMs: DRAW_MS,
          run: await readERun(ctx, issue.number, runsSince),
        }),
      );
    }
    const runnerFeatures = await issueFeatures(inRunner, issue);
    const repoFeatures = await issueFeatures(issueElement(repoPage, issue.title), issue);
    check(
      JSON.stringify(runnerFeatures) === JSON.stringify(repoFeatures),
      'R9.2',
      'the same Issue element in the repo and Runner views',
      JSON.stringify({ repoFeatures, runnerFeatures }),
    );

    // Back to idle: find E's run with a self-hosted job, pause E (no redispatch) and cancel that one run.
    const runs = await gh.list<{ id: number; display_title: string; status: string }>(
      `/repos/${exec}/actions/runs?status=in_progress`,
      'workflow_runs',
    );
    const titled = runs.filter((r) => new RegExp(`#${issue.number}\\b`).test(r.display_title));
    const mine: typeof titled = [];
    let busyRunner = '';
    for (const r of titled) {
      const jobs = await gh.list<{ labels: string[]; runner_name: string | null }>(
        `/repos/${exec}/actions/runs/${r.id}/jobs`,
        'jobs',
      );
      const hosted = jobs.find((j) => j.labels.includes('self-hosted'));
      if (!hosted) continue;
      mine.push(r);
      busyRunner ||= hosted.runner_name ?? '';
    }
    check(
      mine.length === 1,
      'R9.23',
      `one in-progress run titled with #${issue.number} (R5.5) with a self-hosted job`,
      runs.map((r) => `${r.id} ${r.display_title}`).join(' | ') || 'none',
    );
    check(busyRunner, 'R9.23', `the self-hosted job of #${issue.number} to name its Runner`, 'no runner_name yet');
    await gh.rest('POST', `/repos/${exec}/issues/${issue.number}/labels`, { labels: ['pause'] });
    const runId = (mine[0] as { id: number }).id;
    await gh.rest('POST', `/repos/${exec}/actions/runs/${runId}/cancel`, undefined, [409]);
    const cancelAt = Date.now();
    settled = true;
    // Only the row of the Runner that ran E, judged on the same Runner row reads as the busy
    // check (`idleRow`): other rows, legends and the timeline may say "busy" or hold #E.
    const idleRunner = idleRunnerOf(busyRunner);
    const idleReads: IdleRead[] = [];
    // E's Job end as GitHub records it (the self-hosted job's completed_at), from a fresh read of E's run.
    let endRun: ERun | undefined;
    let endRunAt = cancelAt;
    const jobEnd = async () => {
      endRun = await readERun(ctx, issue.number, runsSince);
      endRunAt = Date.now();
      return jobEndOf(endRun, runId);
    };
    // Read when the check fails, so the failure shows what the page and E's run held at its end (R1.14).
    const idleMissed = async (
      p: Page,
      wait: IdleWait,
      windowMs: number,
      extra: Pick<Parameters<typeof runnerIdleMissed>[0], 'refresh' | 'reloaded'>,
    ) => {
      const last = await runnerRead(ctx, p);
      const fresh = await readERun(ctx, issue.number, runsSince);
      const freshAt = Date.now();
      // An unreadable fresh read gives way to the last one that was read, if any.
      const keep = fresh.error !== undefined && endRun !== undefined;
      return runnerIdleMissed({
        issue: issue.number,
        runner: idleRunner,
        busyRow: busyRowText,
        wait,
        windowMs,
        cancelAt,
        reads: idleReads,
        last,
        runId,
        run: keep ? (endRun as ERun) : fresh,
        runReadAt: keep ? endRunAt : freshAt,
        ...extra,
      });
    };
    let idleWait: IdleWait;
    if (markers.runner === 'live') {
      // The window counts from E's Job end once GitHub records it, else from the cancel request.
      const windowMs = POLL_MS + TOLERANCE_MS;
      idleWait = await idleWithin({
        read: readRows(runner),
        runner: idleRunner,
        n: issue.number,
        cancelAt,
        windowMs,
        everyMs: 1000,
        reads: idleReads,
        jobEnd,
        now: Date.now,
        sleep,
      });
      const reloaded = idleWait.ms !== undefined && !(await sameDocument(runner));
      if (idleWait.ms === undefined || reloaded)
        fail(
          'R9.23',
          `Runner ${busyRunner} back to idle without navigation within ${windowMs / 1000} s of E's Job end (or of the cancel, when the Job end was not known)`,
          await idleMissed(runner, idleWait, windowMs, { reloaded }),
        );
    } else {
      // A manual view is refreshed one poll interval after E's Job end, or after the cancel when
      // GitHub has not recorded the end by then; the idle row must then be drawn within DRAW_MS.
      await sleep(Math.max(0, cancelAt + POLL_MS - Date.now()));
      const end = await jobEnd();
      const refreshFrom = idleStart(end, cancelAt);
      await sleep(Math.max(0, refreshFrom.at + POLL_MS - Date.now()));
      const r = await refreshedBy(ctx, secrets, runner, 'runner');
      const refreshAt = Date.now();
      idleWait = await idleWithin({
        read: readRows(r.page),
        runner: idleRunner,
        n: issue.number,
        cancelAt: refreshAt,
        from: 'refresh',
        windowMs: DRAW_MS,
        everyMs: 1000,
        reads: idleReads,
        now: Date.now,
        sleep,
      });
      if (idleWait.ms === undefined)
        fail(
          'R9.5',
          `Runner ${busyRunner} idle within ${DRAW_MS / 1000} s of a refresh made ${POLL_MS / 1000} s after E's Job end (or after the cancel, when the Job end was not known)`,
          await idleMissed(r.page, idleWait, DRAW_MS, {
            refresh: { method: r.method, at: refreshAt, start: refreshFrom },
          }),
        );
    }
    // Counted among E's labelled starts only; other Nibfin-image starts are named, not counted.
    const ended = selectJobStart(watcher.starts(), exec, issue.number, from - 5000);
    if (ended.mine.length !== 1) {
      const open = (await openIssues(gh, exec)).map((i) => `#${i.number} [${i.labels.join(', ')}]`);
      fail(
        'R9.23',
        'exactly one local Job start, for fixture E',
        `${ended.mine.length} starts (${ended.mine.map((s) => new Date(s.at).toISOString()).join(', ')}); open Issues: ${open.join('; ')}; Nibfin-image starts left out: ${describeLeftOut(ended.leftOut)}`,
      );
    }
    notes.push(
      `E's Job: run strip in progress after ${Math.round(stripMs / 1000)} s${repoLive ? '' : ' (manual repo view, after a refresh)'}, Runner busy then idle ${Math.round((idleWait.ms as number) / 1000)} s after the ${idleWait.start.from}, one local Job`,
    );

    // R9.5 timeline from the job record.
    const job = await until(
      async () => {
        const all: { runner_name: string | null; started_at: string; completed_at: string | null; labels: string[] }[] =
          [];
        for (const r of mine)
          all.push(...(await gh.list<(typeof all)[number]>(`/repos/${exec}/actions/runs/${r.id}/jobs`, 'jobs')));
        return all.find((j) => j.runner_name && j.labels.includes('self-hosted'));
      },
      (j) => Boolean(j?.completed_at),
      5 * 60_000,
      5000,
    );
    check(job?.completed_at, 'R9.5', "E's self-hosted job record with completed_at", JSON.stringify(job));
    // A fresh page, so the check does not depend on the update path.
    const timeline = await freshView(ctx, secrets, 'runner');
    const rec = job as { runner_name: string; started_at: string; completed_at: string };
    const row = timeline
      .locator('li, [role="listitem"], [role="row"], section, article')
      .filter({ hasText: rec.runner_name })
      .last();
    await row.waitFor({ state: 'attached', timeout: DRAW_MS }).catch(() => {});
    check(await row.count(), 'R9.5', `a timeline row for Runner ${rec.runner_name}`, 'none');
    const marks = row.locator('[title], [aria-label]');
    await marks
      .first()
      .waitFor({ state: 'attached', timeout: DRAW_MS })
      .catch(() => {});
    const shown = await marks
      .evaluateAll((els) => els.map((e) => `${e.getAttribute('title') ?? ''} ${e.getAttribute('aria-label') ?? ''}`));
    check(
      intervalMatches(shown, rec.started_at, rec.completed_at),
      'R9.5',
      `a busy interval ${rec.started_at} – ${rec.completed_at} (±1 min) on ${rec.runner_name}'s 24-hour timeline`,
      shown
        .filter((s) => s.trim())
        .slice(0, 5)
        .join(' | ') || 'an empty timeline',
    );
    notes.push(`timeline shows ${rec.runner_name}'s busy interval`);
  } finally {
    await dashP.stop();
    await dashR.stop();
    await watcher.stop();
    if (E && !settled) await settleE(ctx, E).catch((e: Error) => ctx.log(`settling fixture E failed: ${e.message}`));
  }
}

/** After a failure before E was paused: pause E and cancel its runs that hold a local Runner, so no Job outlives the scenario. */
async function settleE(ctx: RunContext, E: Issue): Promise<void> {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  const now = await readIssue(gh, exec, E.number);
  if (!now.labels.includes('pause'))
    await gh.rest('POST', `/repos/${exec}/issues/${E.number}/labels`, { labels: ['pause'] });
  for (const status of ['queued', 'in_progress']) {
    const runs = await gh.list<{ id: number; display_title: string }>(
      `/repos/${exec}/actions/runs?status=${status}`,
      'workflow_runs',
    );
    for (const r of runs.filter((x) => new RegExp(`#${E.number}\\b`).test(x.display_title))) {
      const jobs = await gh.list<{ labels: string[] }>(`/repos/${exec}/actions/runs/${r.id}/jobs`, 'jobs');
      if (jobs.some((j) => j.labels.includes('self-hosted')) || status === 'queued')
        await gh.rest('POST', `/repos/${exec}/actions/runs/${r.id}/cancel`, undefined, [409]);
    }
  }
  ctx.log(`fixture E (#${E.number}) paused and its runs cancelled after the scenario stopped early`);
}

async function failures(ctx: RunContext, secrets: Secrets, markers: Record<string, string>, notes: string[]) {
  const gh = ctx.github;
  const exec = ctx.sandbox.execution;
  const f = await ensureFixtures(gh, ctx.sandbox);
  const dash = await startDashboard(ctx, secrets);
  let stopped = false;
  try {
    const { page } = await openPage(ctx);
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
    const STALE = /\b(stale|outdated|out of date|[2-9]\s?h(ours?)?\s+ago|1[0-9]{2}\s?m(in(utes?)?)?\s+ago)\b/i;
    await page.clock.install();
    const early = await bodyText(page);
    await page.clock.fastForward('02:00:00');
    const late = await awaitText(page, STALE, DRAW_MS, countMatches(early, STALE));
    check(
      late !== early &&
        STALE.test(late) &&
        (late.match(new RegExp(STALE.source, 'gi'))?.length ?? 0) >
          (early.match(new RegExp(STALE.source, 'gi'))?.length ?? 0),
      'R9.34',
      'the data marked stale (a stale marker or a two-hour age that was not there before) after the page clock moved two hours',
      late.slice(0, 300),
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
    await remoteChange(ctx, secrets, markers, notes);
    await localJob(ctx, secrets, markers, notes);
    await failures(ctx, secrets, markers, notes);
    notes.unshift(
      `markers: ${Object.entries(markers)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
    );
    return notes.join('; ');
  },
});
