// Proposal R9.14–R9.17, R9.19, R9.1–R9.5, R9.7, R9.8, R5.90: the three views and what each shows.
import type { CDPSession, Locator, Page } from 'playwright-core';
import type { Outcome, RunContext } from '../../src/types.ts';
import { Check, message } from '../lib/check.ts';
import { READ_ONLY_REPO, whoami } from '../lib/github.ts';
import { personSearch } from '../lib/person-set.ts';
import { resolutionGate } from '../lib/resolution.ts';
import { readSettings } from '../lib/runner-env.ts';
import { runnerHostOf } from '../lib/runners.ts';
import { errorLine, hostText, listsRepo, readHostStatus } from '../lib/host-status.ts';
import type { SettingsRead } from '../lib/host-status.ts';
import { readStatusSchema, schemaHasField, statusSchemaPath } from '../lib/schema.ts';
import {
  changingLightProblem,
  check,
  drawnRead,
  checkRunStats,
  closedBlockers,
  countNear,
  dateTexts,
  digestHex12,
  entryText,
  fail,
  graphFixtures,
  graphNames,
  graphRef,
  hasCount,
  expectedLights,
  LIGHT_LOADING,
  LIGHTS,
  listedJobs,
  localeProblems,
  namesDetail,
  quote,
  READ_SKEW_SECONDS,
  readName,
  repoImageProblems,
  repoIssueRead,
  runRowsMissing,
  sameRepo,
  servedImageProblem,
  settledRunStats,
  shiftedBy,
  stageOf,
  statusImage,
  stripPart,
} from './checks.ts';
import type {
  FixtureKey,
  GraphFixture,
  GraphIssues,
  GraphNames,
  LightKey,
  ListedJob,
  NameEntry,
  StripRead,
} from './checks.ts';
import { blockedBy, ensureFixtures, me, openIssues, readIssue, sleep, until } from './github.ts';
import type { Fixtures, Issue } from './github.ts';
import {
  bodyText,
  bounded,
  button,
  closeDialog,
  currentStage,
  defineScenario,
  describeRepoList,
  dialog,
  escapeRe,
  gotoView,
  issueElement,
  mustButton,
  openDashboard,
  openIssue,
  openPage,
  openRepo,
  PAUSE_RESUME,
  reaches,
  readAutoShown,
  readRepoShown,
  readStationView,
  readsEnded,
  readUpdateMarker,
  repoImageRead,
  repoOptions,
  selectRepo,
  servedReads,
  startDashboard,
  statusJson,
  watchStatusReads,
} from './support.ts';
import type { AutoShown, Dashboard, PageRead, Secrets, View } from './support.ts';
import { repoOperation, STATION_ADD, STATION_LOGIN, STATION_REMOVE, STATION_SETUP, STATION_UPGRADE } from './operations.ts';
import { judgeViewWorker, peakOf, runnerViewProblems, stationStatusOf, stationTileProblems } from './runner-checks.ts';
import type { StationStatus, StationViewRead } from './runner-checks.ts';
import { comparePersonView, readDrawnList, refreshList } from './person-compare.ts';
import { needsProblems, needsSplit } from './needs-tile.ts';
import type { NeedsSplit } from './needs-tile.ts';
import { checkPendingMarker } from './pending-marker.ts';
import { namesStoppedRun } from './stopped-run.ts';
import { inPage, pageReader, visibleText, visibleTexts } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

const num = (i: Issue) => `#${i.number}`;
const hasNumber = (text: string, i: Issue) => new RegExp(`#${i.number}\\b`).test(text);

/**
 * How long a step waits for the element its next read needs to be drawn: a control, light,
 * node or gauge, or a dialog's run rows. The read after it judges what the page shows.
 */
const DRAW_WAIT_MS = 10_000;
/** How long status may take to list the first finished job of a fixture. */
const FINISHED_JOB_WAIT_MS = 120_000;
/** How long a step waits for the graph to redraw after a click, zoom or pan. */
const REDRAW_WAIT_MS = 5_000;
/** The part of a DOM element the zoom and pan waits read in the page; the project has no DOM typings. */
interface BoxElement {
  getBoundingClientRect(): { x: number; y: number; width: number };
}

/** The rows of a run list inside its dialog; a table's header row is not one. */
const RUN_ROWS = 'li, tbody tr, [role="listitem"], [role="row"]:not(:has([role="columnheader"]))';

/** The run rows a run-strip dialog lists, once it has opened and drawn at least one (bounded waits). */
export async function runListShown(page: Page): Promise<Locator> {
  await dialog(page).catch(() => {});
  const rows = page.getByRole('dialog').last().locator(RUN_ROWS).filter({ visible: true });
  await reaches(rows.first(), 'visible', DRAW_WAIT_MS);
  return rows;
}

/** How long an Issue element's run strip may take to load, and how often it is read. */
export interface RunStripWait {
  timeoutMs: number;
  everyMs: number;
}

export const RUN_STRIP_WAIT: RunStripWait = { timeoutMs: 30_000, everyMs: 1_000 };

/**
 * An Issue element's run strip after the wait: `shown` when a run control is offered,
 * `loading` when the element still showed its runs loading as the wait ended, `none` when
 * it finished loading without a run control. `strip` is the first run button (the strip).
 */
export interface RunStrip {
  state: 'shown' | 'loading' | 'none';
  waitedMs: number;
  strip?: Locator;
}

// A control named after runs, unless its name itself says the runs are still loading.
const RUN_CONTROL = /^(?!.*\b(?:reading|loading|fetching)\b.*\bruns?\b).*run/is;
/** A link that leads to a run. A link that only names an Issue (its title, a blocker) never does. */
const RUN_LINK = 'a[href*="/actions/runs/"]';
/** A link to an Issue, whose text is that Issue's title or number rather than the strip's state. */
const ISSUE_LINK = 'a[href^="https://github.com/"][href*="/issues/"]';
// Loading text tied to the word "run", so unrelated loading text does not hold the wait.
const RUNS_LOADING = [/\b(?:reading|loading|fetching)\b[^\n]{0,20}\bruns?\b/i, /\bruns?\b[^\n]{0,20}\bloading\b/i];

/**
 * Waits a bounded time until the element offers a run control or no longer shows its runs
 * loading (an `aria-busy` marker or loading text about runs), so a strip still loading is
 * not mistaken for a missing one. A run control is a button whose name matches `RUN_CONTROL`,
 * or a link with such a name that leads to a run: an Issue's title may itself contain "run", so
 * a link's name alone does not decide. For the same reason the Issue links' text is left out of
 * the loading text. The controls are counted again after the loading reads, so a strip that
 * swaps between loading and its controls within one read is never `none`.
 */
export async function runStrip(el: Locator, wait: RunStripWait = RUN_STRIP_WAIT): Promise<RunStrip> {
  const buttons = el.getByRole('button', { name: RUN_CONTROL });
  const controls = buttons.or(el.getByRole('link', { name: RUN_CONTROL }).and(el.locator(RUN_LINK)));
  const start = Date.now();
  const last = await until(
    async () => {
      const count = await controls.count();
      if (count > 0) return { controls: count, loading: false };
      const busy =
        (await el.locator('[aria-busy="true"]').count()) > 0 || (await el.getAttribute('aria-busy')) === 'true';
      let text = await visibleText(el);
      // Longest first, so a short link such as `#1` does not break up a title before it is removed.
      // The newline keeps the loading patterns from matching across the removed text.
      const names = (await visibleTexts(el.locator(ISSUE_LINK))).filter(Boolean);
      for (const name of names.sort((a, b) => b.length - a.length)) text = text.replace(name, () => '\n');
      // Count again: the strip may have swapped from loading to its controls during the
      // loading reads, which would otherwise read as finished with no control.
      const again = await controls.count();
      if (again > 0) return { controls: again, loading: false };
      return { controls: 0, loading: busy || RUNS_LOADING.some((re) => re.test(text)) };
    },
    (v) => v.controls > 0 || !v.loading,
    wait.timeoutMs,
    wait.everyMs,
  );
  const waitedMs = Date.now() - start;
  if (last.controls > 0)
    return { state: 'shown', waitedMs, strip: (await buttons.count()) ? buttons.first() : undefined };
  return { state: last.loading ? 'loading' : 'none', waitedMs };
}

/** Why an element offers no runs, for the R9.19 failure (R1.14: the lowest-level cause). */
export const runsMissing = (s: RunStrip) =>
  s.state === 'loading'
    ? `run strip still loading after ${Math.round(s.waitedMs / 1000)} s`
    : 'finished loading with no run control';

/**
 * Why an Issue's run strip cannot be opened for the R9.1 run statistics, or `undefined` when
 * it can. A run control that is only a link (no button that opens the run list) is named as
 * such, not as a missing control.
 */
export function stripNotRead(s: Pick<RunStrip, 'state' | 'waitedMs' | 'strip'>): string | undefined {
  if (s.state === 'shown') return s.strip ? undefined : 'run control shown but it is not a button the harness can open';
  return runsMissing(s);
}

/**
 * Features every Issue element must offer (Proposal R9.19); compared across views. Every
 * feature is read after the run-strip wait, so each view is compared once it has loaded.
 */
export async function issueFeatures(el: Locator, issue: Issue, strip?: RunStrip): Promise<Record<string, boolean>> {
  const runs = strip ?? (await runStrip(el));
  const text = await visibleText(el);
  return {
    track: /shape/i.test(text) && /deliver/i.test(text) && /done/i.test(text),
    runs: runs.state === 'shown',
    toggle: (await el.getByRole('button', { name: /pause|resume/i }).count()) > 0,
    link: (await el.locator(`a[href="${issue.html_url}"]`).count()) > 0,
  };
}

async function mustIssue(page: Page, issue: Issue, rule: string, where: string): Promise<Locator> {
  const el = issueElement(page, issue.title);
  if (!(await el.count())) fail(rule, `${issue.repo}${num(issue)} (${issue.title}) in the ${where}`, 'not listed');
  return el;
}

/** Bound on each page-state read the repo-view Issue failure names, so a vanished page never hangs it. */
const STATE_READ_MS = 5_000;

/**
 * The repo view's own element for `issue` (Proposal R9.2), read the way the view draws it: waits up
 * to DRAW_WAIT_MS for it, opening collapsed Issue groups and its collapsed compact row as
 * `openIssue` does, and after opening a row waits for its pause or resume control so the full item
 * is drawn before its features are read. A missing element fails R9.2 with what the view showed
 * instead: the open repository, the Issue's graph node, the Issue elements, the groups and row
 * opened and the view's links, sections, disclosures and status texts (R1.14). What had to be
 * opened goes to `notes`.
 */
async function repoIssue(page: Page, issue: Issue, repo: string, notes: string[]): Promise<Locator> {
  const end = Date.now() + DRAW_WAIT_MS;
  const el = issueElement(page, issue.title);
  let opening = await openIssue(page, issue.title, DRAW_WAIT_MS);
  let found = opening.drawn || (await reaches(el.first(), 'attached', Math.max(1, end - Date.now())));
  if (found && !opening.drawn) {
    // Drawn after openIssue's wait: open its collapsed row now, keeping the groups opened before.
    const late = await openIssue(page, issue.title, 1);
    opening = { ...late, groupsOpened: opening.groupsOpened + late.groupsOpened };
    found = late.drawn;
  }
  if (opening.opened === 'opened')
    await reaches(el.first().getByRole('button', { name: PAUSE_RESUME }).first(), 'attached', REDRAW_WAIT_MS);
  const base = { repo: issue.repo, issue, opening, found, waitMs: DRAW_WAIT_MS };
  if (found) {
    const r = repoIssueRead(base);
    if (r.found && r.note) notes.push(r.note);
    return el;
  }
  const node = page.getByText(new RegExp(`#${issue.number}\\b|${escapeRe(issue.title)}`)).first();
  const nodeRead = await bounded(
    (async () => ((await node.count()) ? { drawn: true, text: await visibleText(node) } : { drawn: false, text: '' }))(),
    STATE_READ_MS,
  );
  const open = await bounded(openRepo(page), STATE_READ_MS);
  const shown = await readRepoShown(page, repo);
  const r = repoIssueRead({ ...base, open, node: nodeRead, shown });
  if (!r.found) fail('R9.2', r.expected, r.detail);
  return el;
}

interface Listed {
  issues: Issue[];
}

/**
 * The Proposal's person-view set: open Issues with `scope` or `request` assigned to self (R9.14).
 * The search index lags behind new Issues, so it is read until it holds the fixtures.
 */
async function personSet(ctx: RunContext, f: Fixtures): Promise<Listed> {
  const want = [f.A, f.B, f.D, f.F, f.P].map((i) => i.html_url);
  return until(
    () => searchSet(ctx),
    (l) => want.every((u) => l.issues.some((i) => i.html_url === u)),
    120_000,
    5000,
  );
}

export async function searchSet(ctx: RunContext): Promise<Listed> {
  const q = encodeURIComponent(personSearch(await me(ctx.github)));
  const items = await ctx.github.list<{
    number: number;
    title: string;
    html_url: string;
    repository_url: string;
    labels: { name: string }[];
    id: number;
    node_id: string;
    state: string;
  }>(`/search/issues?q=${q}`, 'items');
  return {
    issues: items.map((i) => ({
      id: i.id,
      node_id: i.node_id,
      number: i.number,
      title: i.title,
      state: i.state,
      html_url: i.html_url,
      repo: i.repository_url.replace(/^.*\/repos\//, ''),
      labels: i.labels.map((l) => l.name),
    })),
  };
}

// The first entry that matches is the conclusion, so failure wording on a stopped run still reads as
// a failure, and a stopped run that also has a cancelled or skipped badge reads as stopped.
const CONCLUSIONS: [string, Pick<RegExp, 'test'>][] = [
  ['success', /\b(success|succeeded|passed)\b/i],
  ['failure', /\b(failure|failed)\b/i],
  ['stopped', { test: namesStoppedRun }],
  ['cancelled', /\b(cancelled|canceled)\b/i],
  ['skipped', /\bskipped\b/i],
  ['in progress', /\b(in progress|running|queued)\b/i],
];

/**
 * The text of one R9.1 summary tile: the region named by its title. Re-read until it shows
 * a standalone count (the tile may still be loading); never the whole view.
 */
export async function summaryTile(page: Page, name: string, title: RegExp): Promise<string> {
  return tileText(await tileRegion(page, name, title));
}

/** The R9.1 summary tile region named by its title; fails R9.1 quoting the summary when absent. */
async function tileRegion(page: Page, name: string, title: RegExp): Promise<Locator> {
  const tile = page.getByRole('region', { name: title }).first();
  if (!(await tile.count())) {
    const group = page.getByRole('group', { name: /summary/i }).first();
    const seen = (await group.count()) ? await visibleText(group).catch(() => '') : await bodyText(page);
    fail('R9.1', `a ${name} summary tile`, `none (summary: ${quote(seen)})`);
  }
  return tile;
}

const tileText = (tile: Locator) => until(() => visibleText(tile).catch(() => ''), hasCount, 30_000, 1000);

/** The part of a DOM element the Issue link read uses in the page; the project has no DOM typings. */
interface LinkElement {
  href?: string;
  parentElement: LinkElement | null;
  ownerDocument: { querySelectorAll(selector: string): ArrayLike<LinkElement> };
  closest(selector: string): LinkElement | null;
  getAttribute(name: string): string | null;
}

/**
 * The hrefs of the Issues the page currently lists. A link in an entry nested inside another
 * Issue's list item, article or row, such as a "Waiting on" blocker, does not list its Issue.
 */
export const visibleHrefs = async (page: Page) =>
  new Set(
    await page
      .locator('a[href*="/issues/"]')
      .filter({ visible: true })
      .evaluateAll((els) => {
        const SEL = 'li, article, [role="listitem"], [role="row"], [role="article"]';
        const ISSUE = /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/issues\/\d+(?=$|[?#])/;
        const links = els as unknown as LinkElement[];
        // The entries that hold an Issue link of their own.
        const owners = new Set(
          Array.from(links[0]?.ownerDocument.querySelectorAll('a[href]') ?? [])
            .filter((a) => ISSUE.test(a.href ?? ''))
            .map((a) => a.closest(SEL)),
        );
        const nested = (a: LinkElement) => {
          for (let p = a.closest(SEL)?.parentElement; p; p = p.parentElement) if (owners.has(p)) return true;
          return false;
        };
        return links.filter((a) => !nested(a)).map((a) => a.getAttribute('href') ?? '');
      }),
  );

/**
 * The conclusion one run row shows, read from the row's text parts (`runRowParts`: the row's
 * shown text and its label). The parts are joined with spaces, so a conclusion
 * badge directly followed by the start time or repository (`success` then `28 Nov 2026`) still
 * matches as a whole word.
 * A row with no conclusion word is `unknown:` with the end of its text, so the R9.1 failure
 * names what the row showed.
 */
export function runConclusion(parts: string[]): string {
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  return CONCLUSIONS.find(([, re]) => re.test(text))?.[0] ?? `unknown:${text.slice(-80)}`;
}

/** The texts of the run rows that name a run stopped by its closed Issue and yet read as a failure. */
export function stoppedShownAsFailure(rows: string[][]): string[] {
  return rows
    .filter((parts) => runConclusion(parts) === 'failure')
    .map((parts) => parts.join(' ').replace(/\s+/g, ' ').trim())
    .filter(namesStoppedRun);
}

/** A control's accessible name as the reader gives it: its aria-label, else the text it shows. */
const controlName = inPage((e, _a: unknown, read) => read.label(e as ReadElement));

/**
 * The text parts of each run row, for `runConclusion`: the row's shown text and its aria-label. A
 * row needs no link: a Nibfin job has no page on GitHub (Proposal R4.59). The reader puts a space
 * at every element boundary, so a conclusion badge directly followed by the start time or
 * repository in another element (`success` then `28 Nov 2026`) stays a word of its own, and
 * hidden text is left out.
 */
export function runRowParts(rows: Locator): Promise<string[][]> {
  return rows.evaluateAll(
    inPage((els, _a: unknown, read) =>
      (els as ReadElement[]).map((e) => [read.text(e), e.getAttribute('aria-label') ?? '']),
    ),
  );
}

/**
 * The text pieces under `l`'s first element, each the shown text of one element that holds
 * text of its own (the root included), in document order. Text in one paragraph stays one piece
 * (`Waiting on #1 A #9 P`, followed by the pieces of its links), while a heading and the list
 * after it are separate pieces, the way the page draws them on separate lines; elements not shown
 * are left out.
 */
export function textPieces(l: Locator): Promise<string[]> {
  return l.first().evaluate(
    inPage((root, _a: unknown, read) => {
      const r = root as ReadElement;
      return [r, ...Array.from(r.querySelectorAll('*'))]
        .filter((e) => read.shown(e) && read.ownText(e))
        .map((e) => read.text(e))
        .filter(Boolean);
    }),
  );
}

/** An Issue's run strip and, when it could be opened, what its run list showed. */
interface StripView {
  strip: RunStrip;
  conclusions?: string[];
  /** The strip control's accessible name, which may state the run count. */
  name?: string;
  /** The open dialog's texts other than its headings, description and run rows. */
  notes?: string[];
  /** Run rows that name a stopped run but read as a failure. */
  stoppedAsFailure?: string[];
}

/**
 * Conclusions of the runs an Issue's run strip lists, read from each run row's text or label,
 * with the strip control's name and the dialog's notes (which may say the list is partial).
 * Each row is read through the shared reader (`runRowParts`), so the text of adjacent elements
 * (a conclusion badge and the start time after it) never merges into one word. Nothing is
 * clicked and no conclusions are read when `stripNotRead` names a reason.
 */
async function stripConclusions(page: Page, el: Locator): Promise<StripView> {
  const strip = await runStrip(el);
  const control = strip.strip;
  if (stripNotRead(strip) !== undefined || !control) return { strip };
  const name = await control.evaluate(controlName).catch(() => '');
  await control.click();
  const shown = await runListShown(page);
  const notes = await dialogNotes(page);
  const rows = await runRowParts(shown);
  await closeDialog(page);
  await page.keyboard.press('Escape');
  return { strip, conclusions: rows.map(runConclusion), name, notes, stoppedAsFailure: stoppedShownAsFailure(rows) };
}

/**
 * The open run-list dialog's own texts: the full text of each element that holds text of its
 * own (so a note with an inline code or link part is read whole), outside headings, the
 * element its `aria-describedby` names (the Issue title) and the run rows, so an Issue title
 * that says "not read" is never taken for a note.
 */
async function dialogNotes(page: Page): Promise<string[]> {
  const dlg = page.getByRole('dialog').last();
  if (!(await dlg.count())) return [];
  return dlg
    .evaluate(
      inPage((root, ROWS: string, read) => {
        const r = root as ReadElement;
        const described = (r.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
        const skip = (e: ReadElement) =>
          e.closest('h1, h2, h3, h4, h5, h6, [role="heading"]') !== null ||
          e.closest(ROWS) !== null ||
          described.some((id) => e.closest(`[id="${id}"]`) !== null);
        return Array.from(r.querySelectorAll('*'))
          .filter((e) => read.ownText(e) && !skip(e))
          .map((e) => read.text(e))
          .filter(Boolean);
      }),
      RUN_ROWS,
    )
    .catch(() => []);
}

/** What the harness reads from each listed Issue's run strip for the R9.1 run statistics. */
export async function readStrips(page: Page, listed: Issue[]): Promise<StripRead[]> {
  const out: StripRead[] = [];
  for (const i of listed) {
    const issue = `${i.repo}${num(i)}`;
    const el = issueElement(page, i.title);
    if (!(await el.count())) {
      out.push({ issue, conclusions: [], notRead: 'no Issue element on the page' });
      continue;
    }
    const view = await stripConclusions(page, el);
    if (!view.conclusions) {
      out.push({ issue, conclusions: [], notRead: stripNotRead(view.strip) ?? 'run list not read' });
      continue;
    }
    const part = stripPart(view.name ?? '', view.conclusions.length, view.notes ?? []);
    const { stoppedAsFailure } = view;
    out.push({
      issue,
      conclusions: view.conclusions,
      ...(part === undefined ? {} : { part }),
      ...(stoppedAsFailure?.length ? { stoppedAsFailure } : {}),
    });
  }
  return out;
}

/**
 * The Issues the person view lists: Issue links on the page whose Issue's title is shown
 * as an Issue element there ("Waiting on" links show only numbers), read back from GitHub.
 */
export async function renderedIssues(page: Page, ctx: RunContext): Promise<Issue[]> {
  const hrefs = new Set(
    await page
      .locator('a[href^="https://github.com/"][href*="/issues/"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? '')),
  );
  const out: Issue[] = [];
  for (const href of hrefs) {
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(href);
    if (!m) continue;
    const issue = await readIssue(ctx.github, m[1] as string, Number(m[2]));
    if (await issueElement(page, issue.title).count()) out.push(issue);
  }
  return out;
}

/**
 * The listed Issues as the Needs you tile counts them, with those the page shows as 自動排除中 and
 * whether each may show it (a Nibfin `pending` with no record older than the Dashboard's lag).
 */
async function expectedNeeds(
  page: Page,
  ctx: RunContext,
  listed: Issue[],
): Promise<NeedsSplit<Issue> & { auto: AutoShown<Issue>[] }> {
  const auto = await readAutoShown(
    page,
    ctx.github,
    listed.filter((i) => i.labels.includes('pending')),
  );
  return { ...needsSplit(listed, auto), auto };
}

const describeAuto = (auto: AutoShown<Issue>[]) =>
  auto.length
    ? auto
        .map((a) => `${a.issue.repo}${num(a.issue)} ${a.problem ? `not eligible: ${a.problem}` : 'eligible'}`)
        .join('; ')
    : 'none';

/** The fixtures an Issue element is judged for in the person view. */
const PERSON_FIXTURES = ['A', 'B', 'D', 'F', 'P'] as const;

/** The finished jobs status lists for one fixture. */
interface FixtureJobs {
  key: (typeof PERSON_FIXTURES)[number];
  jobs: ListedJob[];
}

const listedJobText = (j: ListedJob) => `${j.stage} · ${j.result}`;

/**
 * The finished jobs `gh nibfin status -R <repo> --json` lists for the fixtures, waiting a bounded
 * time for the first one (a fixture's label events start route jobs). With none for any fixture
 * the run lists cannot be exercised, and the failure names the read and why it gave none.
 */
async function fixtureJobs(ctx: RunContext, f: Fixtures): Promise<FixtureJobs[]> {
  const repos = [ctx.sandbox.execution, ctx.sandbox.peer];
  let unread: string[] = [];
  const found = await until(
    async () => {
      const docs: [string, unknown][] = [];
      for (const repo of repos) docs.push([repo, await statusJson(ctx, repo)]);
      unread = [];
      return PERSON_FIXTURES.flatMap((key): FixtureJobs[] => {
        const { jobs, problem } = listedJobs(docs.find(([repo]) => sameRepo(repo, f[key].repo))?.[1], f[key].number);
        if (problem !== undefined) unread.push(`fixture ${key} ${f[key].repo}${num(f[key])}: ${problem}`);
        return jobs.length ? [{ key, jobs }] : [];
      });
    },
    (jobs) => jobs.length > 0,
    FINISHED_JOB_WAIT_MS,
    5_000,
  );
  if (!found.length)
    fail(
      'R9.2',
      `gh nibfin status -R <repo> --json to list a finished job of at least one fixture (read for ${repos.join(' and ')})`,
      `none after ${FINISHED_JOB_WAIT_MS / 1000} s, so the run lists were not exercised${unread.length ? `; ${unread.join('; ')}` : ''}`,
    );
  return found;
}

/**
 * Judges the Needs you tile's two numbers and the filter of each (Proposal R9.1, R9.52). `gate`
 * is the resolution Dashboard's delivery gate: while it is set, no repair state is read and every
 * `pending` Issue counts as waiting.
 */
async function judgeNeedsYou(
  page: Page,
  ctx: RunContext,
  listed: Issue[],
  gate: Outcome | undefined,
): Promise<NeedsSplit<Issue>> {
  const tile = await tileRegion(page, 'Needs you', /^needs you\b/i);
  let text = await tileText(tile);
  let read: NeedsSplit<Issue> & { auto: AutoShown<Issue>[] };
  if (gate) {
    read = { ...needsSplit(listed, []), auto: [] };
  } else {
    // The states and the tile are re-read together for up to 60 s (R9.24).
    const end = Date.now() + 60_000;
    read = await expectedNeeds(page, ctx, listed);
    while (needsProblems(text, read).length && Date.now() < end) {
      // Spaces out the re-reads: each one reads the Issues' states from GitHub again.
      await sleep(5000);
      read = await expectedNeeds(page, ctx, listed);
      text = await tileText(tile);
    }
  }
  const { waiting, paused, repairing, auto } = read;
  const problems = needsProblems(text, read);
  check(
    !problems.length,
    gate ? 'R9.1' : 'R9.1, R9.52',
    `the needs-intervention counts ${waiting.length} waiting for you and ${paused.length} paused`,
    () =>
      `${problems.join('; ')} (tile: ${quote(text)})${gate ? '' : `; shown as 自動排除中: ${describeAuto(auto)}`}`,
  );
  const others = listed.filter((i) => !i.labels.includes('pause') && !i.labels.includes('pending'));
  // Repairing Issues get no assertion under either filter: no rule says whether a filter shows them.
  await judgeFilter(page, tile, 'Show waiting', listed, waiting, [...paused, ...others]);
  await judgeFilter(page, tile, 'Show paused', listed, paused, [...waiting, ...others]);
  return { waiting, paused, repairing };
}

/** Turns one filter of the Needs you tile on, judges the list and turns it off again (Proposal R9.1). */
async function judgeFilter(
  page: Page,
  tile: Locator,
  name: string,
  listed: Issue[],
  mustIn: Issue[],
  mustNot: Issue[],
) {
  const toggle = tile.getByRole('button', { name, exact: true }).first();
  await reaches(toggle, 'attached', DRAW_WAIT_MS);
  if (!(await toggle.count()))
    fail('R9.1', `the Needs you tile's ${quote(name)} button`, `none (tile: ${quote(await visibleText(tile))})`);
  await toggle.click();
  const filtered = await until(
    () => visibleHrefs(page),
    (h) => mustIn.every((i) => h.has(i.html_url)) && !mustNot.some((i) => h.has(i.html_url)),
    10_000,
    500,
  );
  for (const i of mustIn)
    check(filtered.has(i.html_url), 'R9.1', `${i.repo}${num(i)} listed under ${quote(name)}`, 'missing');
  for (const i of mustNot)
    check(!filtered.has(i.html_url), 'R9.1', `${i.repo}${num(i)} filtered out by ${quote(name)}`, 'still listed');
  await toggle.click();
  const restored = await until(
    () => visibleHrefs(page),
    (h) => listed.every((i) => h.has(i.html_url)),
    10_000,
    500,
  );
  for (const i of listed)
    check(restored.has(i.html_url), 'R9.1', `${i.repo}${num(i)} listed again after ${quote(name)} is off`, 'missing');
}

async function personView(
  page: Page,
  ctx: RunContext,
  f: Fixtures,
  searched: Listed,
  finished: FixtureJobs[],
  notes: string[],
  gate: Outcome | undefined,
) {
  await gotoView(page, 'person');
  for (const k of ['A', 'B', 'D', 'F', 'P'] as const)
    await issueElement(page, f[k].title)
      .waitFor({ state: 'visible', timeout: 90_000 })
      .catch(() => {});
  // R9.14: the sandbox Issues drawn are those the search returns for the view.
  const sandboxes = [ctx.sandbox.execution, ctx.sandbox.peer];
  const listed = await comparePersonView({
    sandboxes,
    searched: searched.issues,
    search: async () => (await searchSet(ctx)).issues,
    read: () => readDrawnList(page, sandboxes, () => renderedIssues(page, ctx)),
    issue: (repo, number) => readIssue(ctx.github, repo, number),
    refresh: () => refreshList(page),
    wait: sleep,
  });
  // R9.14: grouped by repository; Proposal set included, N (neither scope nor request) and C (closed) absent.
  const text = await bodyText(page);
  for (const repo of [ctx.sandbox.execution, ctx.sandbox.peer])
    check(text.includes(repo), 'R9.14', `a ${repo} group in the person view`, 'no such group heading');
  for (const k of ['A', 'B', 'D', 'F', 'P'] as const) await mustIssue(page, f[k], 'R9.14', 'person view');
  for (const k of ['N', 'C'] as const)
    check(!text.includes(f[k].title), 'R9.14', `fixture ${k} not in the person view`, 'listed');

  // R9.1: tiles computed from the Issues the page lists, read back from GitHub.
  const openTile = await summaryTile(page, 'Open Issues', /^open\b/i);
  const open = countNear(openTile, /open(?: issues?)?/);
  check(
    open === listed.length,
    'R9.1',
    `the open tile to show ${listed.length}`,
    () => `${open} (tile: ${quote(openTile)})`,
  );
  for (const stage of ['Shape', 'Deliver'] as const) {
    const want = listed.filter((i) => stageOf(i.labels) === stage).length;
    const got = countNear(openTile, new RegExp(stage));
    check(got === want, 'R9.1', `the stage stack to show ${stage} ${want}`, () => `${got} (tile: ${quote(openTile)})`);
  }
  const needs = await judgeNeedsYou(page, ctx, listed, gate);
  // Run-conclusion statistics equal the listed Issues' run strips, against one settled tile state.
  const { reads, tile } = await settledRunStats(
    () => summaryTile(page, 'Runs', /^runs?\b/i),
    () => readStrips(page, listed),
  );
  checkRunStats(reads, tile);
  // The Station tile (R9.1): the station's concurrent jobs, busy count and use of the R6.2 memory budget,
  // against the status reads before and after the tile is read.
  const tileBefore = await stationStatus(ctx);
  const stationTile = await until(
    async () => visibleText(await tileRegion(page, 'Station', /^station\b/i)).catch(() => ''),
    (t) => /\d|no station on this machine/i.test(t),
    30_000,
    1000,
  );
  const tileProblems = stationTileProblems(stationTile, [tileBefore, await stationStatus(ctx)]);
  check(
    !tileProblems.length,
    'R9.1',
    "the Station tile's concurrent jobs, busy count and memory budget as status reports them",
    () => `${tileProblems.join('; ')}; tile: ${quote(stationTile)}; status: ${hostText(tileBefore.status)}`,
  );
  notes.push(
    `person view: ${listed.length} open, ${needs.waiting.length} waiting for you, ${needs.paused.length} paused, ${needs.repairing.length} repairing, tiles agree`,
  );

  // R9.2, R9.19 on the fixtures.
  const features: Record<string, boolean> = {};
  for (const [k, stage] of [
    ['A', 'Shape'],
    ['B', 'Deliver'],
    ['D', 'Shape'],
    ['F', 'Shape'],
    ['P', 'Shape'],
  ] as const) {
    const el = await mustIssue(page, f[k], 'R9.19', 'person view');
    const strip = await runStrip(el);
    const feats = await issueFeatures(el, f[k], strip);
    // The element's text is read only for a failure, so a wrong element can be told apart from a missing feature.
    for (const [name, has] of Object.entries(feats))
      if (!has)
        check(
          false,
          'R9.19',
          `fixture ${k} to offer its ${name}`,
          `missing${name === 'runs' ? ` (${runsMissing(strip)})` : ''}; element text: ${quote(await visibleText(el))}`,
        );
    Object.assign(features, feats);
    const cur = await currentStage(el);
    check(
      cur && new RegExp(stage, 'i').test(cur),
      'R9.2',
      `fixture ${k}'s track at ${stage} (labels only)`,
      String(cur),
    );
    const t = await visibleText(el);
    if (f[k].labels.includes('pause')) check(/\bpaused?\b/i.test(t), 'R9.2', `a pause marker on fixture ${k}`, 'none');
    if (f[k].labels.includes('pending')) await checkPendingMarker(el, k);
  }
  const elB = await mustIssue(page, f.B, 'R9.2', 'person view');
  const waitingB = await visibleText(elB);
  check(
    /waiting on/i.test(waitingB) && hasNumber(waitingB, f.A) && hasNumber(waitingB, f.P),
    'R9.2',
    `B "Waiting on" ${num(f.A)} and ${num(f.P)}`,
    waitingB.slice(0, 200),
  );
  // C is judged per piece of text, so only a "Waiting on" that lists C itself counts, not a #C
  // shown elsewhere in B after it.
  const cWaiting = new RegExp(`waiting on.*#${f.C.number}\\b`, 'i');
  const cPiece = (await textPieces(elB)).find((t) => cWaiting.test(t));
  check(
    cPiece === undefined,
    'R9.2',
    'the closed blocker C not as Waiting on',
    `${cPiece === undefined ? '' : `${quote(cPiece)} in `}${waitingB.slice(0, 200)}`,
  );
  const waitingF = await visibleText(await mustIssue(page, f.F, 'R9.2', 'person view'));
  check(
    /waiting on/i.test(waitingF) && hasNumber(waitingF, f.A),
    'R9.2',
    `F "Waiting on" ${num(f.A)}`,
    waitingF.slice(0, 200),
  );

  // The run strip opens the run list, which holds every job status listed as finished before the
  // page opened, by its stage and result. Newer jobs may be listed too.
  let finishedCount = 0;
  for (const { key, jobs } of finished) {
    const { strip, state, waitedMs } = await runStrip(issueElement(page, f[key].title));
    const not = stripNotRead({ strip, state, waitedMs });
    if (!strip || not !== undefined)
      fail('R9.2', `the run list of fixture ${key} to open; status lists ${jobs.map(listedJobText).join(', ')}`, String(not));
    await strip.click();
    const rows = (await runRowParts(await runListShown(page))).map((parts) => parts.join(' ').trim());
    const missing = runRowsMissing(jobs, rows);
    check(
      !missing.length,
      'R9.2',
      `each finished job status lists in the run list of fixture ${key}`,
      () => `missing ${missing.map(listedJobText).join(', ')}; the rows shown: ${rows.map((r) => quote(r)).join(', ') || 'none'}`,
    );
    finishedCount += jobs.length;
    await closeDialog(page);
    await page.keyboard.press('Escape');
  }
  notes.push(`run lists: ${finishedCount} finished job(s) of ${finished.length} fixture(s) as status lists them`);
  notes.push('Issue elements show track, markers, Waiting on, runs, pause/resume and link');
  return features;
}

/**
 * A health light's text as a user can read it: its visible text, its own aria-label and the
 * aria-labels inside it (an icon's label), joined; empty when it cannot be read.
 */
export async function lightText(light: Locator): Promise<string> {
  const shown = await visibleText(light).catch(() => '');
  const own = (await light.getAttribute('aria-label', { timeout: 1_000 }).catch(() => null)) ?? '';
  const inner = await light
    .locator('[aria-label]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')).join(' '))
    .catch(() => '');
  return `${shown} ${own} ${inner}`.trim();
}

/**
 * Waits, with bounded Playwright waits (`page.waitForFunction`) that end by `deadline`, until
 * `light` shows visible text that no longer matches `LIGHT_LOADING`. The wait reads the text with
 * the same reader `lightText` uses, so it ends only on text the caller then judges. When the
 * Dashboard redraws the light as a new element the wait follows the new one. It never throws:
 * text still loading at the deadline is judged by the caller as not loaded.
 */
export async function lightLoaded(light: Locator, deadline: number): Promise<void> {
  type Target = { el: ReadElement & { isConnected: boolean }; loading: [string, string] };
  // Ends on loaded text, or when the element left the page so the caller's locator finds it again.
  const done = inPage((t: Target, _arg: unknown, read) => {
    if (!t.el.isConnected) return true;
    const text = read.text(t.el);
    return text.length > 0 && !new RegExp(t.loading[0], t.loading[1]).test(text);
  });
  const loading: [string, string] = [LIGHT_LOADING.source, LIGHT_LOADING.flags];
  while (Date.now() < deadline) {
    const el = await light.elementHandle({ timeout: Math.max(1, deadline - Date.now()) }).catch(() => null);
    if (!el) return;
    const connected = await light
      .page()
      .waitForFunction(done as (t: Target) => boolean, { el, loading } as unknown as Target, {
        timeout: Math.max(1, deadline - Date.now()),
      })
      .then(() => el.evaluate((e) => (e as unknown as { isConnected: boolean }).isConnected))
      .catch(() => false);
    await el.dispose().catch(() => {});
    if (connected) return;
  }
}

/** The Blocked by edges the repo view's graph must draw (dependent, blocker), as the fixtures set them up. */
const EDGE_PAIRS = [
  ['B', 'A'],
  ['B', 'P'],
  ['F', 'A'],
] as const;

/**
 * Reads the page's accessible names from the browser's own accessibility tree, in tree order.
 * Playwright's role queries and ARIA snapshot leave out validly named SVG elements, such as a
 * `<path>` or `<g>` named by `aria-label` or `<title>`. Ignored (for example `aria-hidden`)
 * elements are left out, and their children keep the nearest remaining ancestor as parent.
 */
export async function readNames(page: Page): Promise<NameEntry[]> {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const out: NameEntry[] = [];
    const walk = (n: (typeof nodes)[number], parent: number | undefined) => {
      let at = parent;
      if (!n.ignored) {
        const role = String(n.role?.value ?? '');
        const props = new Map((n.properties ?? []).map((p) => [String(p.name), p.value.value as unknown]));
        const control =
          role !== 'RootWebArea' &&
          (role === 'button' ||
            role === 'DisclosureTriangle' ||
            props.get('focusable') === true ||
            props.has('expanded') ||
            (props.has('hasPopup') && props.get('hasPopup') !== 'false'));
        const entry: NameEntry = { role, name: String(n.name?.value ?? '').replace(/\s+/g, ' ').trim(), control };
        if (parent !== undefined) entry.parent = parent;
        if (role === 'link' && typeof props.get('url') === 'string') entry.url = props.get('url') as string;
        if (n.backendDOMNodeId !== undefined) entry.node = n.backendDOMNodeId;
        at = out.push(entry) - 1;
      }
      for (const id of n.childIds ?? []) {
        const child = byId.get(id);
        if (child) walk(child, at);
      }
    };
    for (const n of nodes) if (!n.parentId || !byId.has(n.parentId)) walk(n, undefined);
    return out;
  } finally {
    await session.detach().catch(() => {});
  }
}

/** The part of a DOM element the point search uses in the page; the project has no DOM typings. */
interface PointElement {
  nodeName: string;
  isConnected: boolean;
  parentElement: PointElement | null;
  contains(other: PointElement): boolean;
  focus(): void;
  hasAttribute(n: string): boolean;
  getAttribute(n: string): string | null;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
  scrollIntoView(o: { block: 'center'; inline: 'center'; behavior: 'instant' }): void;
}

/** An element hit at a point, as the failure text names it. */
interface HitElement {
  tag: string;
  role: string;
  name: string;
}

/** What `ownPoint` reports for one point of a node: whether the node owns it, and what is there. */
export interface PointReport {
  /** The element at the point is the node or inside it, with no control in between or over it. */
  own: boolean;
  /** The element at the point, or null when nothing is there. */
  hit: HitElement | null;
  /** The first acting element from the hit element upward that is not the node and does not contain it. */
  cover: (HitElement & { inside: boolean }) | null;
  /** Whether the node is still part of the page. */
  connected: boolean;
}

/**
 * Runs in the page on a marker candidate. Without `only` it returns a viewport point that belongs
 * to the candidate itself, where the element hit is the candidate or inside it with no link and no
 * other control between them, so pointing there never acts on something nested in it, such as a
 * pause button: it scrolls the candidate into view, which also reveals one clipped by a scrolling
 * container inside the window, and tries its centre and the points at 25% and 75% of its width and
 * height. With `only` it reports on that point alone (see `PointReport`): who owns it, the element
 * hit there, a control covering the candidate there, and whether the candidate is still in the
 * page. Both use one rule for what acts. `read` is the page reader (see `pageReader`). It must stay
 * self-contained, because its source text is sent into the page.
 */
function ownPoint(
  this: PointElement,
  only: [number, number] | null,
  read: { label(e: unknown): string },
): [number, number] | PointReport | null {
  const win = globalThis as unknown as {
    document: { elementFromPoint(x: number, y: number): PointElement | null };
  };
  const WIDGET =
    /^(button|link|switch|tab|menuitem|menuitemcheckbox|menuitemradio|checkbox|radio|option|combobox|listbox|textbox|searchbox|slider|spinbutton|treeitem)$/;
  const acts = (e: PointElement) =>
    (/^(a|area)$/i.test(e.nodeName) && (e.hasAttribute('href') || e.hasAttribute('xlink:href'))) ||
    /^(button|summary|input|select|textarea|label|option)$/i.test(e.nodeName) ||
    ['tabindex', 'contenteditable', 'aria-expanded', 'aria-haspopup'].some((a) => e.hasAttribute(a)) ||
    WIDGET.test((e.getAttribute('role') ?? '').trim().split(/\s+/)[0] ?? '');
  const describe = (e: PointElement): HitElement => ({
    tag: e.nodeName.toLowerCase(),
    role: (e.getAttribute('role') ?? '').trim().split(/\s+/)[0] ?? '',
    name: read.label(e),
  });
  if (only) {
    const hit = win.document.elementFromPoint(only[0], only[1]);
    let cover: PointReport['cover'] = null;
    for (let at = hit; at && !cover; at = at.parentElement)
      if (at !== this && !at.contains(this) && acts(at)) cover = { ...describe(at), inside: this.contains(at) };
    return {
      own: !!hit && this.contains(hit) && !cover,
      hit: hit ? describe(hit) : null,
      cover,
      connected: this.isConnected,
    };
  }
  // Arrow functions keep `this`, the candidate.
  const own = ([x, y]: [number, number]) => {
    let at = win.document.elementFromPoint(x, y);
    for (; at && at !== this; at = at.parentElement) if (acts(at)) return false;
    return at === this;
  };
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = this.getBoundingClientRect();
  const at: [number, number][] = [
    [0.5, 0.5],
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
  ];
  return at.map(([fx, fy]): [number, number] => [r.x + r.width * fx, r.y + r.height * fy]).find(own) ?? null;
}

/** `ownPoint` with the page reader it needs, as one function declaration to call on a node. */
const OWN_POINT_DECLARATION = `function (only) { return (${ownPoint.toString()}).call(this, only, (${pageReader.toString()})()); }`;

/** Calls `fn` (a function declaration's source) on a DOM node, or says why that failed. */
async function callOn(
  session: CDPSession,
  node: number,
  fn: string,
  args: unknown[],
): Promise<{ value?: unknown; error?: string }> {
  try {
    const { object } = await session.send('DOM.resolveNode', { backendNodeId: node });
    const got = await session.send('Runtime.callFunctionOn', {
      objectId: object.objectId as string,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    if (got.exceptionDetails) return { error: got.exceptionDetails.exception?.description ?? got.exceptionDetails.text };
    return { value: got.result.value };
  } catch (e) {
    return { error: message(e) };
  }
}

/** `ownPoint`'s point search run on a candidate's DOM node, or why the node could not be reached. */
async function pointOn(session: CDPSession, marker: NameEntry): Promise<{ point?: [number, number]; error?: string }> {
  if (marker.node === undefined) return {};
  const { value, error } = await callOn(session, marker.node, OWN_POINT_DECLARATION, [null]);
  if (error) return { error };
  return value ? { point: value as [number, number] } : {};
}

/** `ownPoint`'s report on one point of a candidate's DOM node, or why the node could not be read. */
async function reportOn(
  session: CDPSession,
  marker: NameEntry,
  point: [number, number],
): Promise<{ report?: PointReport; error?: string }> {
  if (marker.node === undefined) return { error: 'the marker has no DOM node' };
  const { value, error } = await callOn(session, marker.node, OWN_POINT_DECLARATION, [point]);
  return error ? { error } : { report: value as PointReport };
}

/** Focuses a candidate's DOM node in the page and tells whether it then is the document's active element. */
async function focusOn(session: CDPSession, marker: NameEntry): Promise<{ focused?: boolean; error?: string }> {
  if (marker.node === undefined) return { error: 'the marker has no DOM node' };
  const fn = 'function () { this.focus(); return globalThis.document.activeElement === this; }';
  const { value, error } = await callOn(session, marker.node, fn, []);
  return error ? { error } : { focused: value === true };
}

const hitText = (h: HitElement) => {
  const bare = (t: string) => quote(t, 40).slice(1, -1);
  return `${bare(h.tag)}${h.role ? ` role=${bare(h.role)}` : ''} ${quote(h.name, 80)}`;
};

/**
 * The hover took the marker's own point away. Finds the marker again by its role and exact accessible
 * name, as recorded before the hover, and operates it unless a control covers it: a re-checked click
 * where it owns the point, else Enter on it once it has focus, since a mouse click there would land
 * on whatever is drawn over it. Returns what was done or why nothing was, with what was hit, whether
 * the held node is still in the page and how many elements now carry the name.
 */
async function reachAgain(
  page: Page,
  session: CDPSession,
  marker: NameEntry,
  point: [number, number],
  held: { report?: PointReport; error?: string },
): Promise<string> {
  let now: NameEntry[] | undefined;
  let readError = '';
  try {
    now = await readNames(page);
  } catch (e) {
    readError = message(e);
  }
  const same = (now ?? []).filter((e) => e.role === marker.role && e.name === marker.name);
  const found = same.length === 1 ? (same[0] as NameEntry) : undefined;
  let report = held.report;
  let route: string;
  if (!found) {
    route = now
      ? 'nothing was clicked or pressed because the marker cannot be found again unambiguously'
      : `nothing was clicked or pressed because the names could not be read again (${quote(readError, 200)})`;
  } else {
    const again = await reportOn(session, found, point);
    report = again.report ?? report;
    if (!again.report)
      route = `nothing was clicked or pressed because the re-found marker could not be read (${quote(again.error ?? '', 200)})`;
    else if (again.report.cover) route = 'nothing was clicked or pressed because a control covers the re-found marker';
    else if (!again.report.hit) route = 'nothing was clicked or pressed because nothing is at the point';
    else if (again.report.own) {
      await page.mouse.click(...point);
      route = 'clicked the re-found marker';
    } else {
      const focus = await focusOn(session, found);
      if (focus.focused) {
        await page.keyboard.press('Enter');
        route = 'pressed Enter on the re-found marker';
      } else
        route = `nothing was pressed because the re-found marker could not take focus${focus.error ? ` (${quote(focus.error, 200)})` : ''}`;
    }
  }
  const parts = [route];
  if (report?.hit) parts.push(`hit ${hitText(report.hit)}`);
  else if (report) parts.push('hit nothing');
  if (report?.cover)
    parts.push(`covering control ${hitText(report.cover)} ${report.cover.inside ? 'inside the marker' : 'over it'}`);
  parts.push(
    held.report
      ? `the held node is ${held.report.connected ? 'still' : 'no longer'} in the page`
      : `the held node could not be read (${quote(held.error ?? '', 200)})`,
  );
  parts.push(
    now
      ? `${same.length} element${same.length === 1 ? '' : 's'} now named ${marker.role} ${quote(marker.name, 80)}`
      : `the number of elements named ${marker.role} ${quote(marker.name, 80)} is unknown`,
  );
  return parts.join('; ');
}

/**
 * The page's shown text, and for each closed `<details>` its whole text and that of its summary.
 * The browser keeps what a closed `<details>` folds away, loose text included, styled as displayed,
 * so the text reader reads it although nobody sees it: all of a closed one but its summary.
 */
const shownAndFolded = inPage((body, _arg: unknown, read) => {
  const el = body as ReadElement;
  const FOLDED = 'details:not([open]) > :not(summary:first-of-type)';
  return {
    all: read.text(el),
    closed: Array.from(el.querySelectorAll('details:not([open])'))
      .filter((d) => !d.closest(FOLDED))
      .map((d) => {
        const summary = d.querySelectorAll(':scope > summary:first-of-type')[0];
        return { whole: read.text(d), summary: summary ? read.text(summary) : '' };
      }),
  };
});

/** How often the page's visible text mentions the Issue of `fx`. */
async function timesShown(page: Page, fx: GraphFixture, issues: GraphIssues): Promise<number> {
  const { all, closed } = await page.locator('body').evaluate(shownAndFolded);
  const count = (text: string) => readName(text, issues).issues.filter((i) => i === fx).length;
  return closed.reduce((sum, d) => sum - (count(d.whole) - count(d.summary)), count(all));
}

/** A scrolling element in the page; the project has no DOM typings. */
interface ScrollElement {
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  scrollTo(o: { left: number; top: number; behavior: 'instant' }): void;
}

/**
 * Notes where the page and every element whose content overflows it are scrolled to, and returns a
 * handle to a function in the page that scrolls them all back.
 */
function keepScroll(page: Page) {
  return page.evaluateHandle(() => {
    const doc = (globalThis as unknown as {
      document: { scrollingElement: ScrollElement; querySelectorAll(s: string): ArrayLike<ScrollElement> };
    }).document;
    const kept = [doc.scrollingElement, ...Array.from(doc.querySelectorAll('*'))]
      .filter((e) => e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight)
      .map((e) => ({ e, left: e.scrollLeft, top: e.scrollTop }));
    return () => {
      for (const { e, left, top } of kept) e.scrollTo({ left, top, behavior: 'instant' });
    };
  });
}

/**
 * Expands the collapsed closed-blocker marker (Proposal R9.3): tries each candidate in turn until
 * one makes the page show the closed blocker `c` more often than before. A candidate is pointed at
 * only on a point of its own (see `ownPoint`); a control is clicked there, after checking the point
 * again because the hover may draw something over it, and anything else is only hovered. It fails
 * at once when the page's URL changes, so later checks never run off the Dashboard (R1.14).
 * Returns whether a candidate listed `c`, and what was done to each one tried.
 */
async function expandMarker(
  page: Page,
  candidates: NameEntry[],
  c: GraphFixture,
  issues: GraphIssues,
  redrawMs: number,
): Promise<{ listed: boolean; tried: string[] }> {
  const restoreScroll = await keepScroll(page);
  const session = await page.context().newCDPSession(page);
  const tried: string[] = [];
  try {
    for (const marker of candidates) {
      // Off every candidate, so what a resting pointer already shows is counted as new by none.
      await page.mouse.move(0, 0);
      const { point, error } = await pointOn(session, marker);
      if (!point) {
        tried.push(`${entryText(marker)}: left alone, ${error ? `it could not be reached (${quote(error, 200)})` : 'no point of its own'}`);
        continue;
      }
      const url = page.url();
      const before = await timesShown(page, c, issues);
      await page.mouse.move(...point);
      let did = 'hovered';
      if (marker.control) {
        const held = await reportOn(session, marker, point);
        if (held.report?.own) {
          await page.mouse.click(...point);
          did = 'clicked';
        } else
          did = `hovered, not clicked: no point of its own once hovered; ${await reachAgain(page, session, marker, point, held)}`;
      }
      let unread = '';
      const listed = await until(
        () =>
          timesShown(page, c, issues).then(
            (n) => n > before,
            (e: unknown) => {
              unread = message(e);
              return false;
            },
          ),
        (more) => more || page.url() !== url,
        redrawMs,
        100,
      );
      check(page.url() === url, 'R9.3', 'expanding the collapsed closed-blocker marker on B to stay on the Dashboard', () =>
        `the marker ${entryText(marker)} left the Dashboard for ${page.url()}`,
      );
      await page.keyboard.press('Escape');
      if (listed) return { listed, tried };
      tried.push(`${entryText(marker)}: ${did}${unread ? ` (the page could not be read: ${quote(unread, 200)})` : ''}`);
    }
    return { listed: false, tried };
  } finally {
    await session.detach().catch(() => {});
    // Pointing at a candidate scrolled to it; the checks that follow find the page as it was.
    await restoreScroll.evaluate((restore) => restore()).catch(() => {});
  }
}

/** The open fixtures, each of which the repo view's graph draws as a full node. */
const NODE_KEYS = ['A', 'B', 'D', 'F', 'N', 'P'] as const;

/** How long the graph check waits for the names to be drawn, and for an expanded marker's list. */
export interface GraphWaits {
  drawMs: number;
  redrawMs: number;
}

/**
 * The repo view's dependency graph (Proposal R9.3), judged by accessible names alone (see
 * `graphNames`): a node for each open fixture, an element for each Blocked by edge, the closed
 * blocker C not shown as a node, and B's collapsed marker, which expands to list C without leaving
 * the Dashboard. The names are read until all are found or the draw wait ends; a failure names what
 * was expected and the names found, and a page that cannot be read fails with the read's error.
 */
export async function checkGraph(
  page: Page,
  issues: GraphIssues,
  waits: GraphWaits = { drawMs: DRAW_WAIT_MS, redrawMs: REDRAW_WAIT_MS },
): Promise<void> {
  const fx = (key: FixtureKey) => issues.fixtures.find((f) => f.key === key) as GraphFixture;
  const label = (f: GraphFixture) => `${f.key} (${graphRef(f, issues.viewed)})`;
  const [b, c] = [fx('B'), fx('C')];
  const nodes = NODE_KEYS.map(fx);
  const edges = EDGE_PAIRS.map(([from, to]): [GraphFixture, GraphFixture] => [fx(from), fx(to)]);
  const complete = (g: GraphNames) =>
    nodes.every((n) => g.nodes(n).length) && edges.every(([x, y]) => g.edges(x, y).length) && g.markers(b).length > 0;
  const read = await until(
    (): Promise<{ graph?: GraphNames; error?: string }> =>
      readNames(page).then(
        (entries) => ({ graph: graphNames(entries, issues) }),
        (e: unknown) => ({ error: message(e) }),
      ),
    ({ graph }) => !graph || complete(graph),
    waits.drawMs,
    250,
  );
  const graph = read.graph;
  if (!graph)
    fail(
      'R9.3',
      "the accessible names of the repo view's graph",
      `the accessible names could not be read: ${quote(read.error || '(no message)', 200)}`,
    );
  for (const n of nodes)
    check(
      graph.nodes(n).length,
      'R9.3',
      `a full node of fixture ${label(n)}, holding its Issue link, whose accessible name contains its number`,
      () => namesDetail(graph, [n]),
    );
  for (const [x, y] of edges)
    check(
      graph.edges(x, y).length,
      'R9.3',
      `an edge from ${label(x)} to its blocker ${label(y)} whose accessible name contains both numbers`,
      () => namesDetail(graph, [x, y]),
    );
  check(
    !(await page.getByText(c.title).filter({ visible: true }).count()),
    'R9.3',
    'the closed blocker C collapsed, not a full node',
    'shown as a node',
  );
  const markers = graph.markers(b).map((i) => graph.entries[i] as NameEntry);
  check(
    markers.length,
    'R9.3',
    `a collapsed closed-blocker marker on ${label(b)} whose accessible name contains its number and the collapsed count ${closedBlockers(b, issues.fixtures).length}`,
    () => namesDetail(graph, [b, c]),
  );
  const { listed, tried } = await expandMarker(page, markers, c, issues, waits.redrawMs);
  check(
    listed,
    'R9.3',
    `the expanded marker on ${label(b)} to list ${label(c)}`,
    () => `tried ${tried.join(', ')}; ${namesDetail(graph, [b, c])}`,
  );
}

/**
 * The Image light's text to judge and the read the view drew it from. A read that ended after
 * the light was read may have been a partial answer, so the light is read again once and the
 * newer text is judged.
 */
async function servedImageRead(
  light: Locator,
  list: PageRead[],
  shown: { text: string; at: number },
  deadline: number,
  repo: string,
): Promise<[string, ReturnType<typeof drawnRead>]> {
  let set = list.slice();
  let text = shown.text;
  await readsEnded(set, deadline);
  if (set.some((r) => (r.endedAt ?? 0) > shown.at)) {
    await lightLoaded(light, deadline);
    text = (await lightText(light)) || text;
    set = list.slice();
  }
  return [text, drawnRead(await servedReads(set, deadline, DRAW_WAIT_MS), repo)];
}

async function repoView(page: Page, ctx: RunContext, f: Fixtures, notes: string[]) {
  const exec = ctx.sandbox.execution;
  await gotoView(page, 'repo');
  // R9.16: the list is read from the picker itself; a failure names what the picker showed.
  const list = await repoOptions(page);
  for (const r of [exec, ctx.sandbox.peer])
    check(
      list.names.some((n) => sameRepo(n, r)),
      'R9.16',
      `${r} in the repository list`,
      () => describeRepoList(list),
    );
  const registered = await readHostStatus((args) => ctx.ghNibfin(args));
  for (const r of list.names)
    check(
      registered.workers.some((w) => listsRepo(w, r)),
      'R9.16',
      `${r} listed only if it is registered with a Nibfin Worker status lists`,
      () =>
        registered.workers
          .map((w) => `${w.url} lists ${w.repos.join(', ') || 'none'}${w.reposError ? ` (${errorLine(w.reposError)})` : ''}`)
          .join('; ') || `status lists no Worker${registered.error ? ` (${errorLine(registered.error)})` : ''}`,
    );

  // Read before the view loads its own data and again after the lights, because jobs may end meanwhile.
  const statusBefore = await statusJson(ctx, exec);
  // The page's own status reads for this repository, kept for the R9.4 Image light below.
  const reads = watchStatusReads(page, exec);
  try {
    await selectRepo(page, exec);
    // R9.15: the repo view shows the image this host's nibfin-host runs (`host.nibfinHost.image` in
    // status --json), which should be the one provisioning recorded. The view draws the image
    // after a load, so the check waits for it within the draw budget before reading the page;
    // a failure names what the view showed, what status reported and what provisioning recorded.
    const digest = String(ctx.facts('nibfin')?.imageDigest ?? '');
    const image = statusImage(statusBefore);
    const expectedHex = (image.ref && digestHex12(image.ref)) || digestHex12(digest);
    const shown = await repoImageRead(page, expectedHex, DRAW_WAIT_MS);
    const imageProblems = repoImageProblems({ shown, status: image, provisioned: digest });
    check(
      !imageProblems.length,
      'R9.15',
      'the repo view to show the image status --json reports, the same one provisioning recorded',
      () => imageProblems.join('; '),
    );

    // R9.4: three lights with icon or text, each saying the state status --json reports, derived
    // from the fields gh-nibfin's status schema defines (R5.47); R9.15 for the Nibfin-run state.
    // Each light is read once it no longer shows loading text; all lights share one draw budget.
    const schemaPath = statusSchemaPath(ctx.workPath('gh-nibfin'));
    let schema: unknown;
    try {
      schema = readStatusSchema(ctx.workPath('gh-nibfin'));
    } catch (e) {
      fail('R9.4', `the status --json schema readable at ${schemaPath}`, (e as Error).message);
    }
    const lights: [LightKey, RegExp, RegExp][] = [
      ['nibfinRun', /nibfin (run|flow)/i, /^nibfin runs?$/i],
      ['image', /image/i, /^image$/i],
      ['worker', /worker connection/i, /^worker connection$/i],
    ];
    const shownLights: { key: LightKey; text: string; waitedMs: number; at: number }[] = [];
    const lightLocators: Partial<Record<LightKey, Locator>> = {};
    const lightOf = (key: LightKey) => lightLocators[key] as Locator;
    const started = Date.now();
    const left = () => Math.max(1, started + DRAW_WAIT_MS - Date.now());
    for (const [key, name, title] of lights) {
      const label = LIGHTS[key].label;
      // The Dashboard draws each light as a region named by its title; a light found only by the
      // older roles or a div holding its name and an icon is the fallback.
      const region = page.getByRole('region', { name: title });
      const fallback = page
        .getByRole('status', { name })
        .or(page.getByRole('img', { name }))
        .or(
          page
            .locator('li, [role="listitem"], div')
            .filter({ hasText: name })
            .filter({ has: page.locator('svg, [role="img"]') }),
        );
      await reaches(region.or(fallback).first(), 'attached', left());
      const light = (await region.count()) ? region.last() : fallback.last();
      lightLocators[key] = light;
      check(await light.count(), 'R9.4', `a ${label} health light with an icon or text`, 'none');
      await lightLoaded(light, started + DRAW_WAIT_MS);
      const t = await lightText(light);
      check(t.length > 0, 'R9.4', `the ${label} light to say its state in text or an icon label`, 'colour only');
      shownLights.push({ key, text: t, waitedMs: Date.now() - started, at: Date.now() });
    }
    const expect = (doc: unknown) => expectedLights((path) => schemaHasField(schema, path), doc);
    const [expectedBefore, expectedAfter] = [expect(statusBefore), expect(await statusJson(ctx, exec))];
    const hasField = (path: string[]) => schemaHasField(schema, path);
    const problems: string[] = [];
    let imageRunState: string | undefined;
    for (const { key, text, waitedMs, at } of shownLights) {
      const expected = { before: expectedBefore[key], after: expectedAfter[key] };
      const o = { schemaPath, waitedMs };
      let p = changingLightProblem(key, text, expected, o);
      if (key === 'image' && p !== undefined) {
        // The light disagrees with both status reads: judge it against the data the Dashboard served.
        const [text2, drawn] = await servedImageRead(lightOf('image'), reads.list, { text, at }, started + DRAW_WAIT_MS, exec);
        const served = servedImageProblem(text2, drawn, expected, { ...o, hasField });
        p = served === undefined ? undefined : 'rule' in served ? served.rule : undefined;
        if (served && 'runState' in served) imageRunState = served.runState;
      }
      if (p !== undefined) problems.push(p);
    }
    check(
      !problems.length,
      'R9.4',
      'each light to agree with the state status --json reports (R9.15 for the Nibfin run)',
      () => [...problems, ...(imageRunState ? [`run state: ${imageRunState}`] : [])].join('; '),
    );
    if (imageRunState) throw new Error(`run state: ${imageRunState}`);
  } finally {
    reads.stop();
  }

  // R9.3: the graph's nodes, edges and closed blocker's marker, judged by their accessible names.
  await checkGraph(page, { fixtures: graphFixtures(f), viewed: exec });

  const anchor = page.getByText(new RegExp(`#${f.A.number}\\b`)).first();
  const before = await anchor.boundingBox();
  const anchorEl = await anchor.elementHandle({ timeout: REDRAW_WAIT_MS }).catch(() => null);
  const zoomIn = await button(page, /zoom in|\+/i);
  if (zoomIn) await zoomIn.click();
  else {
    await page.mouse.move(640, 450);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -400);
    await page.keyboard.up('Control');
  }
  if (anchorEl && before)
    await page
      .waitForFunction(
        ({ el, width }) => Math.abs((el as unknown as BoxElement).getBoundingClientRect().width - width) > 0.5,
        { el: anchorEl, width: before.width },
        { timeout: REDRAW_WAIT_MS },
      )
      .catch(() => {});
  const zoomed = await anchor.boundingBox();
  check(
    before && zoomed && Math.abs(zoomed.width - before.width) > 0.5,
    'R9.3',
    'zoom to change the node size',
    JSON.stringify({ before, zoomed }),
  );
  const box = (await page.locator('svg, [role="application"], canvas').first().boundingBox()) ?? {
    x: 100,
    y: 200,
    width: 400,
    height: 300,
  };
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 110, box.y + 80, { steps: 5 });
  await page.mouse.up();
  if (anchorEl && zoomed)
    await page
      .waitForFunction(
        ({ el, x, y }) => {
          const r = (el as unknown as BoxElement).getBoundingClientRect();
          return Math.abs(r.x - x) > 5 || Math.abs(r.y - y) > 5;
        },
        { el: anchorEl, x: zoomed.x, y: zoomed.y },
        { timeout: REDRAW_WAIT_MS },
      )
      .catch(() => {});
  const panned = await anchor.boundingBox();
  check(
    zoomed && panned && (Math.abs(panned.x - zoomed.x) > 5 || Math.abs(panned.y - zoomed.y) > 5),
    'R9.3',
    'pan to move the graph',
    JSON.stringify({ zoomed, panned }),
  );

  // R9.15: Init opens with the repository filled in, on a repository not using Nibfin yet (R9.16).
  await (await repoOperation(page, READ_ONLY_REPO, 'init', 'R9.15')).click();
  const d = await dialog(page);
  const values = await d
    .getByRole('textbox')
    .or(d.getByRole('combobox'))
    .evaluateAll(
      inPage((els, _a: unknown, read) =>
        (els as ReadElement[]).map((e) => (e as unknown as { value?: string }).value ?? read.text(e)),
      ),
    );
  check(
    values.some((v) => v.includes(READ_ONLY_REPO)),
    'R9.15',
    `init to open with ${READ_ONLY_REPO} filled in`,
    values.join(', ') || 'no field',
  );
  await closeDialog(page);

  // R9.16: a not-imported repository typed as OWNER/REPO opens.
  await selectRepo(page, READ_ONLY_REPO);
  check((await bodyText(page)).includes(READ_ONLY_REPO), 'R9.16', 'a typed OWNER/REPO to open', 'not shown');
  await selectRepo(page, exec);
  notes.push('repo view: list, image, lights, graph with edges, collapsed blocker, zoom and pan');
}

async function phoneGraph(ctx: RunContext, dash2: Dashboard, f: Fixtures, notes: string[]) {
  const { page } = await openPage(ctx, { width: 390, height: 844 });
  await openDashboard(page, dash2);
  await gotoView(page, 'repo');
  await selectRepo(page, ctx.sandbox.execution);
  const scroll = await page.evaluate(() => {
    const d = (globalThis as unknown as { document: { documentElement: { scrollWidth: number; clientWidth: number } } })
      .document.documentElement;
    return { scrollWidth: d.scrollWidth, clientWidth: d.clientWidth };
  });
  check(scroll.scrollWidth <= scroll.clientWidth, 'R9.3', 'no horizontal scroll at 390 px', JSON.stringify(scroll));
  // Every open Issue of the repository, not only the fixtures.
  for (const i of await openIssues(ctx.github, ctx.sandbox.execution)) {
    const box = await page
      .getByText(new RegExp(`#${i.number}\\b`))
      .first()
      .boundingBox();
    check(
      box && box.x >= 0 && box.x + box.width <= 390,
      'R9.3',
      `the node of open Issue #${i.number} within the 390 px width`,
      JSON.stringify(box),
    );
  }
  const a = await page
    .getByText(new RegExp(`#${f.A.number}\\b`))
    .first()
    .boundingBox();
  const b = await page
    .getByText(new RegExp(`#${f.B.number}\\b`))
    .first()
    .boundingBox();
  check(
    a && b && Math.abs(a.y - b.y) > Math.abs(a.x - b.x),
    'R9.3',
    'B and its blocker A arranged top-down at 390 px',
    JSON.stringify({ a, b }),
  );
  notes.push('390 px: top-down, no horizontal scroll');
}

const stationStatus = async (ctx: RunContext) => stationStatusOf(await statusJson(ctx));

/**
 * The Station view against status (Proposal R9.5, R9.17), read before the view and again after it. The
 * view loads its data after it is opened, so it is read again until it agrees or the draw budget ends.
 * Returns the view and the status reads it was judged by.
 */
async function stationView(page: Page, ctx: RunContext, notes: string[]): Promise<{ view: StationViewRead; reads: StationStatus[] }> {
  const before = await stationStatus(ctx);
  await gotoView(page, 'station');
  const providers = before.providers.map((p) => p.provider);
  const view = await until(
    () => readStationView(page, providers),
    (v) => !runnerViewProblems(v, [before]).length,
    DRAW_WAIT_MS,
    500,
  );
  const reads = [before, await stationStatus(ctx)];
  const problems = runnerViewProblems(view, reads);
  if (problems.length) {
    const said = [...new Set(reads.map((r) => hostText(r.status)))].join(' | later: ');
    throw new Error(
      `${problems.join('; ')}; expected the Station view to show what status --json reports: ${said}; view text: ${quote(view.text, 1500)}`,
    );
  }
  for (const op of [STATION_SETUP, STATION_ADD, STATION_REMOVE, STATION_LOGIN, STATION_UPGRADE])
    await mustButton(page, op, 'R9.17', 'the Station view');
  const shared = before.status.nibfinHost?.shared;
  const kind = before.memory?.budget?.kind ?? (before.memory ? 'host memory' : 'no memory read');
  const peak = (() => {
    try {
      return `${peakOf(before.status, before.at)}`;
    } catch {
      return 'unread';
    }
  })();
  notes.push(
    `Station view: ${shared ? `${shared.busy} busy of ${shared.total} concurrent jobs` : 'no count'}, ${view.running.length} running job(s), memory budget ${kind}, 24-hour peak ${peak}, the host and Worker and ${providers.length} login(s) as status reports them; setup, station add, station remove, login and upgrade are offered`,
  );
  return { view, reads };
}

/** The Worker the Station view shows is the one in nibfin-host's settings (Proposal R5.90). */
async function judgeShownWorker(
  ctx: RunContext,
  shown: { view: StationViewRead; reads: StationStatus[] },
  notes: string[],
) {
  const c = new Check();
  const me = await whoami(ctx.github);
  let settings: SettingsRead;
  try {
    settings = { value: await readSettings(runnerHostOf(ctx), me.id) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    settings = { error: message(error) };
  }
  judgeViewWorker(c, { text: shown.view.text, reads: shown.reads, settings, owner: me.login });
  if (c.problems.length) throw new Error(c.problems.join('; '));
  notes.push(
    "the Dashboard shows the Worker in nibfin-host's settings, its connection and queue, and in the run lists its job records (R5.90)",
  );
}

/**
 * Date and time texts in one view of a page: the `time` elements, `title` attributes and the
 * body's text pieces, so a date drawn in its own element is found without the whole page text.
 */
async function datesOn(page: Page): Promise<string[]> {
  const times = await visibleTexts(page.locator('time'));
  const titles = await page.locator('[title]').evaluateAll((els) => els.map((e) => e.getAttribute('title') ?? ''));
  return dateTexts([...times, ...titles, ...(await textPieces(page.locator('body')))]);
}

/** Opens one page per context, each on its own server, then reads each view on all pages at the same moment. */
async function datesAtOnce(
  ctx: RunContext,
  secrets: Secrets,
  contexts: { locale: string; timezoneId: string }[],
): Promise<string[][]> {
  const pages: Page[] = [];
  const servers: Dashboard[] = [];
  try {
    for (const c of contexts) {
      const d = await startDashboard(ctx, secrets);
      servers.push(d);
      const { page } = await openPage(ctx, c);
      await openDashboard(page, d);
      pages.push(page);
    }
    const out: string[][] = pages.map(() => []);
    for (const v of ['person', 'station'] as View[]) {
      await Promise.all(pages.map((p) => gotoView(p, v)));
      // Each page is read once its newly selected view shows its update marker: a view with a
      // marker has finished its first read, so its dates are drawn. A missing marker is judged
      // as R9.8 where the views are checked, not here; a first read that never finishes fails
      // here with what the page shows.
      await Promise.all(
        pages.map((p) =>
          readUpdateMarker(p).catch((error: unknown) => {
            if (!(error instanceof Error && error.message.startsWith('R9.8:'))) throw error;
          }),
        ),
      );
      const read = await Promise.all(pages.map(datesOn));
      read.forEach((r, i) => (out[i] as string[]).push(...r));
    }
    return out;
  } finally {
    for (const d of servers) await d.stop();
  }
}

export const dashboardViews = defineScenario({
  id: 'dashboard-views',
  rules: ['R9.14', 'R9.15', 'R9.16', 'R9.17', 'R9.19', 'R9.1', 'R9.2', 'R9.3', 'R9.4', 'R9.5', 'R9.7', 'R9.8', 'R5.90'],
  requires: ['nibfin'],
  async run(ctx, secrets) {
    const notes: string[] = [];
    // Until the resolution Dashboard is delivered, every `pending` Issue counts as waiting for the person,
    // also one Nibfin repairs itself; the paused count is the other Issues with `pause` (R8.20).
    const gate = await resolutionGate(ctx.github, 'dashboard');
    const f = await ensureFixtures(ctx.github, ctx.sandbox);
    for (const [k, b] of [
      ['B', f.A],
      ['F', f.A],
    ] as const) {
      const have = await blockedBy(ctx.github, f[k]);
      check(
        have.some((x) => x.id === b.id),
        'R9.2',
        `fixture ${k} Blocked by A on GitHub`,
        'missing',
      );
    }
    // The person view lists through GitHub's native search, whose index lags behind new Issues.
    const searched = await personSet(ctx, f);
    const finished = await fixtureJobs(ctx, f);
    // Every page needs its own server: a session proof is exchanged once (R9.26).
    const dash = await startDashboard(ctx, secrets);
    try {
      const { page } = await openPage(ctx);
      await openDashboard(page, dash);
      const markers: Record<string, string> = {};
      const personFeatures = await personView(page, ctx, f, searched, finished, notes, gate);
      markers.person = await readUpdateMarker(page);
      await repoView(page, ctx, f, notes);
      markers.repo = await readUpdateMarker(page);
      // The Station view shows an Issue only while the station is busy with it; dashboard-updates (also R9.2) compares it there.
      const repoEl = await repoIssue(page, f.A, ctx.sandbox.execution, notes);
      const repoFeatures = await issueFeatures(repoEl, f.A);
      check(
        JSON.stringify(repoFeatures) === JSON.stringify(personFeatures),
        'R9.2',
        'the same Issue element in the person and repo views',
        JSON.stringify({ personFeatures, repoFeatures }),
      );
      const shown = await stationView(page, ctx, notes);
      markers.station = await readUpdateMarker(page);
      await judgeShownWorker(ctx, shown, notes);
      notes.push(
        `update markers: ${Object.entries(markers)
          .map(([k, v]) => `${k} ${v}`)
          .join(', ')}`,
      );
    } finally {
      await dash.stop();
    }

    const dash2 = await startDashboard(ctx, secrets);
    try {
      await phoneGraph(ctx, dash2, f, notes);
    } finally {
      await dash2.stop();
    }

    // R9.7: same format under two locales; shifted by the zone difference in a third context.
    const texts = await datesAtOnce(ctx, secrets, [
      { locale: 'zh-TW', timezoneId: 'UTC' },
      { locale: 'de-DE', timezoneId: 'UTC' },
      { locale: 'en-US', timezoneId: 'Asia/Taipei' },
    ]);
    const [zh = [], de = [], tpe = []] = texts;
    const problems = localeProblems(zh, de, ['zh-TW', 'de-DE']);
    check(
      !problems.length,
      'R9.7',
      'one English date and time format whatever the browser locale',
      problems.join('; '),
    );
    const shift = shiftedBy(zh, tpe, 8 * 60);
    check(
      shift.ok,
      'R9.7',
      'times shifted by 8 h in Asia/Taipei against UTC',
      shift.closest
        ? `closest pair is text ${shift.closest.index}: "${shift.closest.a}" in UTC vs "${shift.closest.b}" in Asia/Taipei, ` +
            `shifted by ${shift.closest.shiftSeconds} s instead of ${8 * 3600} s (±${READ_SKEW_SECONDS} s)`
        : `no pair has a clock time on both pages (${zh.length} texts in UTC, ${tpe.length} in Asia/Taipei)`,
    );
    notes.push(`dates: ${zh.length} texts, same format under zh-TW and de-DE, shifted in Asia/Taipei`);
    return notes.join('; ');
  },
});
