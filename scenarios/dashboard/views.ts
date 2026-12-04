// Proposal R9.14–R9.17, R9.19, R9.1–R9.5, R9.7, R9.8, R5.89, R5.90: the three views and what each shows.
import type { Locator, Page } from 'playwright-core';
import type { Outcome, RunContext } from '../../src/types.ts';
import { Check, message } from '../lib/check.ts';
import { whoami } from '../lib/github.ts';
import { resolutionGate } from '../lib/resolution.ts';
import { readSettings } from '../lib/runner-env.ts';
import { runnerHostOf } from '../lib/runners.ts';
import { errorLine, hostText, listsRepo, readHostStatus } from '../lib/host-status.ts';
import { readStatusSchema, schemaHasField, statusSchemaPath } from '../lib/schema.ts';
import { noCloudflareEnv, readGistRecord } from '../lib/worker-source.ts';
import type { SettingsRead } from '../lib/worker-source.ts';
import {
  changingLightProblem,
  check,
  checkRunStats,
  chooseClosedMarker,
  closedMarkerFailure,
  markerItemText,
  countNear,
  needsExpected,
  dateTexts,
  digestHex12,
  EDGE_END_TOLERANCE_PX,
  edgeEndsDetail,
  edgeLikeDetail,
  edgeNamesPair,
  fail,
  FIXTURES,
  hasCount,
  expectedLights,
  LIGHT_LOADING,
  LIGHTS,
  listedJobs,
  localeProblems,
  quote,
  READ_SKEW_SECONDS,
  repoImageProblems,
  repoIssueRead,
  runRowsMissing,
  sameRepo,
  segmentJoins,
  settledRunStats,
  shiftedBy,
  stageOf,
  statusImage,
  stripPart,
} from './checks.ts';
import type {
  ChosenMarker,
  CSighting,
  GraphBox,
  GraphIssue,
  GraphSegment,
  LightKey,
  ListedJob,
  MarkerItem,
  MarkerRead,
  NodeBox,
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
  readRunnerView,
  readUpdateMarker,
  repoImageRead,
  repoOptions,
  selectRepo,
  startDashboard,
  statusJson,
} from './support.ts';
import type { AutoShown, Dashboard, Secrets, View } from './support.ts';
import { READ_ONLY_REPO, repoOperation, RUNNER_ADD, RUNNER_LOGIN, RUNNER_REMOVE, RUNNER_SETUP, RUNNER_UPGRADE } from './operations.ts';
import { judgeDashboardLogin, judgeViewWorker, runnerStatusOf, runnerViewProblems, slotRows } from './runner-checks.ts';
import type { RunnerStatus, RunnerViewRead } from './runner-checks.ts';
import { inPage, visibleText, visibleTexts } from './visible-text.ts';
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
async function runListShown(page: Page): Promise<Locator> {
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
// Loading text tied to the word "run", so unrelated loading text does not hold the wait.
const RUNS_LOADING = [/\b(?:reading|loading|fetching)\b[^\n]{0,20}\bruns?\b/i, /\bruns?\b[^\n]{0,20}\bloading\b/i];

/**
 * Waits a bounded time until the element offers a run control or no longer shows its runs
 * loading (an `aria-busy` marker or loading text about runs), so a strip still loading is
 * not mistaken for a missing one. The controls are counted again after the loading reads,
 * so a strip that swaps between loading and its controls within one read is never `none`.
 */
export async function runStrip(el: Locator, wait: RunStripWait = RUN_STRIP_WAIT): Promise<RunStrip> {
  const buttons = el.getByRole('button', { name: RUN_CONTROL });
  const controls = buttons.or(el.getByRole('link', { name: RUN_CONTROL }));
  const start = Date.now();
  const last = await until(
    async () => {
      const count = await controls.count();
      if (count > 0) return { controls: count, loading: false };
      const busy =
        (await el.locator('[aria-busy="true"]').count()) > 0 || (await el.getAttribute('aria-busy')) === 'true';
      const text = await visibleText(el);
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
 * The Proposal's person-view set: open scope Issues assigned to self (R5.48, R9.14).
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

async function searchSet(ctx: RunContext): Promise<Listed> {
  const login = await me(ctx.github);
  const q = encodeURIComponent(`is:issue is:open label:scope assignee:${login}`);
  const { data } = await ctx.github.rest<{
    items: {
      number: number;
      title: string;
      html_url: string;
      repository_url: string;
      labels: { name: string }[];
      id: number;
      node_id: string;
      state: string;
    }[];
  }>('GET', `/search/issues?q=${q}&per_page=100`);
  return {
    issues: data.items.map((i) => ({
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

const CONCLUSIONS: [string, RegExp][] = [
  ['success', /\b(success|succeeded|passed)\b/i],
  ['failure', /\b(failure|failed)\b/i],
  ['cancelled', /\b(cancelled|canceled)\b/i],
  ['skipped', /\bskipped\b/i],
  ['in progress', /\b(in progress|running|queued)\b/i],
];

/**
 * The text of one R9.1 summary tile: the region named by its title. Re-read until it shows
 * a standalone count (the tile may still be loading); never the whole view.
 */
async function summaryTile(page: Page, name: string, title: RegExp): Promise<string> {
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

/** The Issue hrefs the page currently shows. */
const visibleHrefs = async (page: Page) =>
  new Set(
    await page
      .locator('a[href*="/issues/"]')
      .filter({ visible: true })
      .evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? '')),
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
  return { strip, conclusions: rows.map(runConclusion), name, notes };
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
async function readStrips(page: Page, listed: Issue[]): Promise<StripRead[]> {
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
    out.push({ issue, conclusions: view.conclusions, ...(part === undefined ? {} : { part }) });
  }
  return out;
}

/**
 * The Issues the person view lists: Issue links on the page whose Issue's title is shown
 * as an Issue element there ("Waiting on" links show only numbers), read back from GitHub.
 */
async function renderedIssues(page: Page, ctx: RunContext): Promise<Issue[]> {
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
 * R9.1 with R9.52: the expected needs-intervention Issues leave out those the page shows as
 * 自動排除中 that may show it (a Nibfin `pending` with no record older than the Dashboard's lag).
 */
async function expectedNeeds(
  page: Page,
  ctx: RunContext,
  held: Issue[],
): Promise<{ expected: Issue[]; auto: AutoShown<Issue>[] }> {
  const auto = await readAutoShown(
    page,
    ctx.github,
    held.filter((i) => i.labels.includes('pending')),
  );
  return {
    expected: needsExpected(
      held,
      auto.filter((a) => !a.problem).map((a) => a.issue),
    ),
    auto,
  };
}

const describeAuto = (auto: AutoShown<Issue>[]) =>
  auto.length
    ? auto
        .map((a) => `${a.issue.repo}${num(a.issue)} ${a.problem ? `not eligible: ${a.problem}` : 'eligible'}`)
        .join('; ')
    : 'none';

/** `gate` is the resolution Dashboard's delivery gate: while it is set, R9.1 is checked as before R9.52. */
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

async function personView(
  page: Page,
  ctx: RunContext,
  f: Fixtures,
  finished: FixtureJobs[],
  notes: string[],
  gate: Outcome | undefined,
) {
  await gotoView(page, 'person');
  for (const k of ['A', 'B', 'D', 'F', 'P'] as const)
    await issueElement(page, f[k].title)
      .waitFor({ state: 'visible', timeout: 90_000 })
      .catch(() => {});
  // R9.14: grouped by repository; Proposal set included, N (no scope) and C (closed) absent.
  const text = await bodyText(page);
  for (const repo of [ctx.sandbox.execution, ctx.sandbox.peer])
    check(text.includes(repo), 'R9.14', `a ${repo} group in the person view`, 'no such group heading');
  for (const k of ['A', 'B', 'D', 'F', 'P'] as const) await mustIssue(page, f[k], 'R9.14', 'person view');
  for (const k of ['N', 'C'] as const)
    check(!text.includes(f[k].title), 'R9.14', `fixture ${k} not in the person view`, 'listed');

  // R9.1: tiles computed from the Issues the page lists, read back from GitHub.
  const listed = await renderedIssues(page, ctx);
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
  const held = listed.filter((i) => i.labels.includes('pause') || i.labels.includes('pending'));
  const needsTile = await tileRegion(page, 'Needs you', /^needs you\b/i);
  let needsText = await tileText(needsTile);
  let needsN = countNear(needsText, /pending or paused/);
  let mustIn = held;
  let autoHeld: Issue[] = [];
  if (gate) {
    check(
      needsN === held.length,
      'R9.1',
      `the needs-intervention count ${held.length}`,
      () => `${needsN} (tile: ${quote(needsText)})`,
    );
  } else {
    // R9.52: 自動排除中 is not counted. The states and the tile are re-read together for up to 60 s (R9.24).
    const end = Date.now() + 60_000;
    let read = await expectedNeeds(page, ctx, held);
    while (needsN !== read.expected.length && Date.now() < end) {
      // Spaces out the re-reads: each one reads the Issues' states from GitHub again.
      await sleep(5000);
      read = await expectedNeeds(page, ctx, held);
      needsText = await tileText(needsTile);
      needsN = countNear(needsText, /pending or paused/);
    }
    const { expected, auto } = read;
    check(
      needsN === expected.length,
      'R9.1, R9.52',
      `the needs-intervention count ${expected.length} (${held.length} with pause or pending, less those shown as 自動排除中 and eligible)`,
      () => `${needsN} (tile: ${quote(needsText)}); shown as 自動排除中: ${describeAuto(auto)}`,
    );
    mustIn = expected;
    autoHeld = held.filter((i) => !expected.includes(i));
  }
  const toggle = needsTile.getByRole('button', { name: /show(?:ing)? only these/i }).first();
  await reaches(toggle, 'attached', DRAW_WAIT_MS);
  check(await toggle.count(), 'R9.1', "the Needs you tile's filter toggle", () => `none (tile: ${quote(needsText)})`);
  const others = listed.filter((x) => !held.includes(x));
  await toggle.click();
  // Issues shown as 自動排除中 (autoHeld) get no assertion either way: no rule says whether the filter shows them.
  const filtered = await until(
    () => visibleHrefs(page),
    (h) => mustIn.every((i) => h.has(i.html_url)) && !others.some((i) => h.has(i.html_url)),
    10_000,
    500,
  );
  for (const i of mustIn)
    check(filtered.has(i.html_url), 'R9.1', `${i.repo}${num(i)} in the needs-intervention filter`, 'missing');
  for (const i of others)
    check(!filtered.has(i.html_url), 'R9.1', `${i.repo}${num(i)} (no pause or pending) filtered out`, 'still listed');
  await toggle.click();
  const restored = await until(
    () => visibleHrefs(page),
    (h) => listed.every((i) => h.has(i.html_url)),
    10_000,
    500,
  );
  for (const i of listed)
    check(
      restored.has(i.html_url),
      'R9.1',
      `${i.repo}${num(i)} listed again after the needs-intervention filter is off`,
      'missing',
    );
  // Run-conclusion statistics equal the listed Issues' run strips, against one settled tile state.
  const { reads, tile } = await settledRunStats(
    () => summaryTile(page, 'Runs', /^runs?\b/i),
    () => readStrips(page, listed),
  );
  checkRunStats(reads, tile);
  const runnersTile = await summaryTile(page, 'Runners', /^runners?\b/i);
  check(
    countNear(runnersTile, /online/) !== undefined && countNear(runnersTile, /busy/) !== undefined,
    'R9.1',
    'local Runner online and busy counts',
    () => `tile: ${quote(runnersTile)}`,
  );
  check(
    /\d+(?:\.\d+)?\s*(?:[KMG]i?B|%)/i.test(runnersTile),
    'R9.1',
    'the podman machine memory use',
    () => `tile: ${quote(runnersTile)}`,
  );
  notes.push(
    `person view: ${listed.length} open, ${mustIn.length} need intervention${autoHeld.length ? ` (${autoHeld.length} more shown as 自動排除中)` : ''}, tiles agree`,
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
    if (f[k].labels.includes('pending'))
      check(/\bpending\b/i.test(t), 'R9.2', `a pending marker on fixture ${k}`, 'none');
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
async function lightText(light: Locator): Promise<string> {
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
async function lightLoaded(light: Locator, deadline: number): Promise<void> {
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
 * A fixture as the graph read knows it: its number, title, repository, blockers' numbers and
 * whether it is closed.
 */
export interface GraphFixture extends GraphIssue {
  /** Its repository as `owner/name`; absent means the viewed repository (`GraphArg.repo`). */
  repo?: string;
  /** The numbers of the Issues it is blocked by, as the fixtures set them up. */
  blockedBy: number[];
  closed?: boolean;
}

/**
 * What the graph read is given: the fixtures, the viewed repository (`owner/name`) and the two
 * nodes whose common ancestor is the graph.
 */
export interface GraphArg {
  fixtures: GraphFixture[];
  repo: string;
  ends: [number, number];
  /** When set, the read only answers whether a fresh read's signature differs from it. */
  sig?: string;
}

/** One read of the graph's edges. */
export interface GraphRead {
  /** The accessible names of the elements that may name one edge (see `graphRead`). */
  candidates: string[];
  /** The names of the graph's edge-like elements, for a failure; `<tag>` for an unnamed one. */
  edgeLike: string[];
  /** Each found fixture's node box in viewport pixels and how it was chosen, by fixture number (see `graphRead`). */
  boxes: [number, NodeBox][];
  /** Why each fixture without a node box has none, by fixture number (see `graphRead`). */
  missing: [number, string][];
  /**
   * The ends of each drawn `path`, `line` and `polyline` in the edge region, in viewport pixels:
   * the outermost ancestor of the nodes' common ancestor that shows the same fixture marks (see
   * `graphRead`), so an edge layer drawn beside the node layer is read.
   */
  segments: GraphSegment[];
  /** Which element the segments and edge-like names were read from and how it was chosen, for a failure; '' when none. */
  region: string;
  /** The lists above joined, so a later read can tell whether any changed. */
  sig: string;
  /** Set when the page could not be read at all: the read's own error, so a failure does not claim an empty graph. */
  error?: string;
}

/** An SVG length attribute such as a line's `x1`; `baseVal.value` is in user units. */
interface SvgLength {
  baseVal: { value: number };
}

/** The part of a DOM element the graph read uses beyond the reader's; the project has no DOM typings. */
interface GraphElement extends ReadElement {
  id: string;
  children: ArrayLike<GraphElement>;
  parentElement: GraphElement | null;
  querySelectorAll(s: string): ArrayLike<GraphElement>;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
  // SVG geometry, present only on SVG graphics and geometry elements.
  getScreenCTM?(): { a: number; b: number; c: number; d: number; e: number; f: number } | null;
  getTotalLength?(): number;
  getPointAtLength?(length: number): { x: number; y: number };
  x1?: SvgLength;
  y1?: SvgLength;
  x2?: SvgLength;
  y2?: SvgLength;
}

/**
 * Reads, in the page, the elements that may name one graph edge and the graph's edge-like
 * elements. With `sig` set it returns only whether that read differs from `sig`, so one function
 * serves both the read and the wait for the page to change.
 *
 * A candidate is any element named through `aria-label`, `aria-labelledby` or `aria-describedby`,
 * or by a direct SVG `<title>` or `<desc>` child, wrappers such as `<g>` included; its name joins
 * all of those sources. Referenced elements and `<title>`/`<desc>` are read through all their text
 * nodes whatever their visibility, as the accessible-name computation reads directly referenced
 * elements even when hidden.
 *
 * Container rule: an element that names one edge must not hold a node. A node is an element whose
 * own rendered text shows exactly one fixture (see fixture identity below). A candidate that is a node, or
 * contains one outside `<title>`/`<desc>`, is dropped, so the graph container and node cards never
 * count as an edge even when their label holds both Issues; edge paths, their `<g>` wrappers and an
 * edge label drawn as text holding both numbers stay.
 *
 * Fixture identity: a fixture in the viewed repository (`arg.repo`) is shown by `#number` not
 * directly after a repository-name character (letter, digit, `.`, `_`, `-`, `/`), by
 * `<viewed repo>#number`, or by its title. A fixture from another repository is shown only by
 * `<its repo>#number` or its title, never by a bare `#number`, so a same-numbered Issue of the
 * viewed repository is never taken for it. Repository names match case-insensitively.
 *
 * Node boxes (Proposal R9.3 with R9.2: a dependent's card names its unclosed blockers and a
 * blocker's card may name its dependents, so such a name inside another card is a mention, never
 * that fixture's own card):
 * - A fixture's marks are its outermost nodes: nodes of that fixture whose parent is not one.
 * - A mark is drawn when its element is shown (`read.shown`) and its `getBoundingClientRect()`
 *   is at least `MIN_DRAWN_PX` on both sides; a visually hidden label (1×1, clipped) is not.
 *   An undrawn mark never grows, never stops growth, is never a box and never hosts a mention;
 *   it is only reported, so the result is the same with or without such labels.
 * - A drawn mark's drawn text is the text of its text nodes whose element is drawn; it is a
 *   title mark when that text shows its fixture's title.
 * - Two fixtures are related when one is blocked by the other. A drawn mark outranks a drawn
 *   mark of a related fixture when it is a title mark and the other is not, or, when both or
 *   neither are, when the other fixture is its blocker and not the reverse. Of two marks at most
 *   one outranks the other.
 * - Each drawn mark grows up through its ancestors and stops below the first ancestor that holds,
 *   among drawn marks, a mark of a fixture unrelated to its own, two marks of one related fixture
 *   (that fixture's own card and a mention, or two mentions), or a single mark of a related
 *   fixture it does not outrank. So a card naming its blockers or dependents grows to the whole
 *   card, the name inside it does not grow over the card, no two fixtures' marks reach the same
 *   element, and a layer or graph container holding unrelated cards is never reached. The rule
 *   depends on no order and no markup.
 * - A grown element inside, or equal to, the grown element of another fixture's mark is a
 *   mention: it never becomes a box nor decides the root.
 * - A fixture's box is its non-mention grown element inside the graph root, else its largest
 *   (ties to document order); its `getBoundingClientRect()` is the box, in viewport pixels, and
 *   `how` names the element, the mark it grew from and how that mark was found (title,
 *   repo-qualified number or number), the counts of marks, mentions and hidden marks, and where
 *   growth stopped. A closed fixture is a collapsed marker (R9.3) and gets no box; its marks
 *   still stop growth. A fixture without a box gets its reason in `missing`: no mark shown, or
 *   what was found instead (hidden text with each element's tag and size, mentions inside named
 *   cards).
 *
 * The graph root (the node root) is the nearest common ancestor of the two `ends` fixtures'
 * largest non-mention grown elements (ties to document order), else the first `svg`. It decides
 * only the node boxes above.
 *
 * The edge region is where edges are read. A graph may draw its edges in a layer beside its node
 * layer, so the nodes' common ancestor need not hold them. The region is the outermost ancestor of
 * the node root, the node root included, that holds exactly the same fixture marks: the same
 * fixtures, each with the same number of marks. It is found by fixture marks alone, never by
 * drawn shapes, class names, roles or labels (R9.3 fixes no markup): other cards and icons in the
 * node layer cannot stop it short, and an ancestor holding another copy of a fixture (a list, a
 * panel, another view) is never reached. Shapes it holds that are not edges cannot join two boxes,
 * so reading them changes no result. With the first-`svg` fallback, the region is that `svg`.
 *
 * Edge-like elements are looked for inside the region: each `path`, `line` and `polyline`
 * counted on its own and named by its nearest named self or ancestor below the region that holds
 * no node (else its tag), and each element with role `img`, `graphics-symbol` or
 * `graphics-object`.
 *
 * Segments: each `path`, `line` and `polyline` in the region, reduced to its two drawn ends: a
 * line's `x1`/`y1` and `x2`/`y2`, a path's or polyline's points at length 0 and at its total
 * length, each mapped through the element's `getScreenCTM()` into the viewport pixels the boxes
 * use, rounded to 0.1 px. An element whose matrix, length or points cannot be read, or are not
 * finite numbers, is skipped, so one odd element never turns the whole read into an error.
 */
export const graphRead = inPage((arg: GraphArg, _unused: unknown, read): GraphRead | boolean => {
  const doc = (globalThis as unknown as { document: { body: GraphElement; getElementById(id: string): GraphElement | null } })
    .document;
  const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const allText = (el: GraphElement): string => {
    const parts: string[] = [];
    const walk = (n: GraphElement) => {
      for (const c of Array.from(n.childNodes)) {
        if (c.nodeType === 3) parts.push(c.data ?? '');
        else if (c.nodeType === 1) {
          parts.push(' ');
          walk(c as GraphElement);
        }
      }
    };
    walk(el);
    return norm(parts.join(''));
  };
  const refs = (el: GraphElement, attr: string) =>
    norm(el.getAttribute(attr))
      .split(' ')
      .filter(Boolean)
      .map((id) => doc.getElementById(id))
      .map((r) => (r ? allText(r) : ''));
  const nameOf = (el: GraphElement): string => {
    const parts = [norm(el.getAttribute('aria-label')), ...refs(el, 'aria-labelledby'), ...refs(el, 'aria-describedby')];
    for (const c of Array.from(el.children)) {
      const tag = c.nodeName.toLowerCase();
      if (tag === 'title' || tag === 'desc') parts.push(allText(c));
    }
    return norm(parts.join(' '));
  };
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A number is never read after a repository-name character, so `other/repo#12` is not `#12`.
  const unqualified = '(?<![\\w./-])';
  const viewed = arg.repo.toLowerCase();
  const repoOf = (fx: GraphFixture) => (fx.repo ?? arg.repo).toLowerCase();
  const qualifiedRe = (fx: GraphFixture) => new RegExp(`${unqualified}${escape(repoOf(fx))}#${fx.number}(?!\\d)`, 'i');
  const titleRe = (fx: GraphFixture) => (fx.title ? new RegExp(`${escape(fx.title)}(?!\\w)`, 'i') : null);
  const marks = arg.fixtures.map((fx) => {
    const ways = [qualifiedRe(fx).source];
    if (repoOf(fx) === viewed) ways.push(`${unqualified}#${fx.number}(?!\\d)`);
    if (fx.title) ways.push(`${escape(fx.title)}(?!\\w)`);
    return { number: fx.number, re: new RegExp(ways.join('|'), 'i') };
  });
  const shownIn = (text: string) => marks.filter((m) => m.re.test(text)).map((m) => m.number);

  // Nodes, and every element holding one (the node itself and its ancestors).
  const nodeOf = new Map<GraphElement, number>();
  const holdsNode = new Set<GraphElement>();
  for (const el of Array.from(doc.body.querySelectorAll('*'))) {
    if (el.closest('title, desc')) continue;
    const shown = shownIn(read.text(el));
    if (shown.length !== 1) continue;
    nodeOf.set(el, shown[0] as number);
    for (let a: GraphElement | null = el; a && !holdsNode.has(a); a = a.parentElement) holdsNode.add(a);
  }

  const named = new Set<GraphElement>(
    Array.from(doc.body.querySelectorAll('[aria-label], [aria-labelledby], [aria-describedby]')),
  );
  for (const t of Array.from(doc.body.querySelectorAll('title, desc')))
    if (t.parentElement && t.closest('svg')) named.add(t.parentElement);
  const candidates = [...named]
    .filter((el) => !holdsNode.has(el))
    .map(nameOf)
    .filter(Boolean);

  const r1 = (v: number) => Math.round(v * 10) / 10;
  const tagOf = (el: GraphElement) => `<${el.nodeName.toLowerCase()}>`;
  const area = (el: GraphElement) => {
    const r = el.getBoundingClientRect();
    return r.width * r.height;
  };
  /** Whether `el` is `outer` or lies inside it. */
  const within = (el: GraphElement, outer: GraphElement) => {
    for (let x: GraphElement | null = el; x; x = x.parentElement) if (x === outer) return true;
    return false;
  };
  /** The largest of `els`, which are in document order, so a tie goes to the first. */
  const largest = (els: GraphElement[]) =>
    els.reduce<GraphElement | undefined>((best, el) => (!best || area(el) > area(best) ? el : best), undefined);
  const fixtureOf = new Map(arg.fixtures.map((fx) => [fx.number, fx]));

  // Marks: each fixture's outermost nodes, in document order; and how many marks of each fixture
  // every element holding a mark holds (all marks, for the edge region below).
  const outerMarks = [...nodeOf].filter(([el, n]) => !el.parentElement || nodeOf.get(el.parentElement) !== n);
  const held = new Map<GraphElement, Map<number, number>>();
  for (const [el, n] of outerMarks)
    for (let x: GraphElement | null = el; x; x = x.parentElement) {
      const counts = held.get(x) ?? new Map<number, number>();
      counts.set(n, (counts.get(n) ?? 0) + 1);
      held.set(x, counts);
    }

  // Drawn elements: shown and at least MIN_DRAWN_PX on both sides, so a visually hidden label
  // (1×1 and clipped) is not one. A mark's drawn text is the text of its drawn elements; an
  // element shown below that size, such as a hidden label, hides what it holds.
  const MIN_DRAWN_PX = 4;
  const drawn = (el: GraphElement) => {
    if (!read.shown(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= MIN_DRAWN_PX && r.height >= MIN_DRAWN_PX;
  };
  const drawnText = (el: GraphElement): string => {
    const parts: string[] = [];
    const walk = (e: GraphElement) => {
      const own = drawn(e);
      if (!own && e.getClientRects().length) return;
      for (const c of Array.from(e.childNodes)) {
        if (c.nodeType === 3) {
          if (own) parts.push(c.data ?? '');
        } else if (c.nodeType === 1 && !/^(script|style|noscript|template|title|desc)$/i.test(c.nodeName)) {
          parts.push(' ');
          walk(c as GraphElement);
          parts.push(' ');
        }
      }
    };
    walk(el);
    return norm(parts.join(''));
  };
  const sizeOf = (el: GraphElement) => {
    const r = el.getBoundingClientRect();
    return `${tagOf(el)} ${r1(r.width)}×${r1(r.height)}`;
  };

  // Drawn marks, each with whether it is a title mark; hidden marks are only reported.
  type Mark = { mark: GraphElement; n: number; title: boolean; text: string };
  const shownMarks: Mark[] = [];
  const hidden: { mark: GraphElement; n: number }[] = [];
  for (const [mark, n] of outerMarks) {
    if (!drawn(mark)) {
      hidden.push({ mark, n });
      continue;
    }
    const text = drawnText(mark);
    const t = fixtureOf.get(n);
    shownMarks.push({ mark, n, title: !!t && !!titleRe(t)?.test(text), text });
  }
  const heldDrawn = new Map<GraphElement, Map<number, Mark[]>>();
  for (const m of shownMarks)
    for (let x: GraphElement | null = m.mark; x; x = x.parentElement) {
      const byFixture = heldDrawn.get(x) ?? new Map<number, Mark[]>();
      byFixture.set(m.n, [...(byFixture.get(m.n) ?? []), m]);
      heldDrawn.set(x, byFixture);
    }

  // Rank: `k` blocks `n`; fixtures are related when either blocks the other; a mark outranks a
  // related fixture's mark when only it shows its title, or, when both or neither do, when the
  // other is its blocker and not the reverse. Of two marks at most one outranks the other.
  const blocks = (k: number, n: number) => !!fixtureOf.get(n)?.blockedBy.includes(k);
  const related = (n: number, k: number) => blocks(k, n) || blocks(n, k);
  const outranks = (m: Mark, x: Mark) => (m.title !== x.title ? m.title : blocks(x.n, m.n) && !blocks(m.n, x.n));

  // Growth: each drawn mark rises through its ancestors and stops below the first that holds,
  // among drawn marks, a mark of an unrelated fixture, two marks of one related fixture, or a
  // single mark of a related fixture it does not outrank.
  const grown = shownMarks.map((m) => {
    const { mark, n } = m;
    let el = mark;
    let stop = 'reached the top of the page';
    for (let up = mark.parentElement; up; up = up.parentElement) {
      let why = '';
      for (const [k, ms] of heldDrawn.get(up) ?? []) {
        if (k === n) continue;
        const x = ms[0] as Mark;
        if (!related(n, k)) why = `holding #${k} (unrelated)`;
        else if (ms.length >= 2) why = `holding a second mark of ${blocks(k, n) ? 'blocker' : 'related'} #${k}`;
        else if (!outranks(m, x))
          why =
            `holding a mark of #${k} it does not outrank (` +
            (x.title && !m.title
              ? `#${k}'s title is drawn, this mark shows none)`
              : `both show ${m.title ? 'the title' : 'no title'} and #${k} ${blocks(k, n) ? 'also waits on it' : 'is not its blocker'})`);
        if (why) break;
      }
      if (why) {
        stop = `stopped below ${tagOf(up)} ${why}`;
        break;
      }
      el = up;
    }
    return { ...m, el, stop };
  });
  // A grown element inside, or equal to, another fixture's grown element is a mention there.
  const hostsOf = (g: (typeof grown)[number]) => grown.filter((h) => h.n !== g.n && within(g.el, h.el));
  const mention = new Set(grown.filter((g) => hostsOf(g).length));
  const ownEls = (n: number) => [...new Set(grown.filter((g) => g.n === n && !mention.has(g)).map((g) => g.el))];

  // The graph root: the nearest common ancestor of the two end fixtures' largest own elements,
  // else the first svg.
  const [a, b] = arg.ends.map((n) => largest(ownEls(n)));
  let root: GraphElement | null = null;
  if (a && b) {
    const up = new Set<GraphElement>();
    for (let x: GraphElement | null = a; x; x = x.parentElement) up.add(x);
    for (let x: GraphElement | null = b; x && !root; x = x.parentElement) if (up.has(x)) root = x;
  }
  root ??= doc.body.querySelectorAll('svg')[0] ?? null;
  const inRoot = (el: GraphElement) => !!root && el !== root && within(el, root);

  // The edge region: the outermost ancestor of the node root, the node root included, holding the
  // same fixture marks as the node root (each fixture with the same count). Only fixture marks
  // decide it, so stray cards and glyphs in the node layer never stop it below an edge layer.
  const sameMarks = (x: Map<number, number> | undefined, y: Map<number, number> | undefined) =>
    !!x && !!y && x.size === y.size && [...x].every(([n, c]) => y.get(n) === c);
  let region = root;
  let levels = 0;
  if (root && a && b) {
    const marks = held.get(root);
    for (let up = root.parentElement; up && sameMarks(held.get(up), marks); up = up.parentElement) {
      region = up;
      levels++;
    }
  }
  let regionText = '';
  if (region && root) {
    const rootText =
      a && b
        ? `the nodes' common ancestor ${tagOf(root)} of #${arg.ends[0]}'s and #${arg.ends[1]}'s cards`
        : `the first <svg>, as #${arg.ends[0]} or #${arg.ends[1]} has no own card`;
    regionText = levels
      ? `${tagOf(region)}, ${levels} ${levels === 1 ? 'level' : 'levels'} above ${rootText}`
      : `${tagOf(region)}, ${rootText}`;
  }

  // Node boxes: per open fixture, its own grown element inside the root, else its largest, with
  // how it was chosen; a fixture without one gets the reason.
  const boxes: [number, NodeBox][] = [];
  const missing: [number, string][] = [];
  for (const fx of arg.fixtures) {
    const all = grown.filter((g) => g.n === fx.number);
    const own = ownEls(fx.number);
    const el = largest(own.filter(inRoot)) ?? largest(own);
    if (fx.closed) {
      missing.push([fx.number, 'closed: collapsed marker, no box']);
      continue;
    }
    const unseen = hidden.filter((h) => h.n === fx.number);
    if (!all.length && !unseen.length) {
      missing.push([fx.number, 'no mark shown']);
      continue;
    }
    if (!el) {
      // What was found instead of a drawn node: hidden text with each element's size, and the
      // cards its drawn marks are mentioned in.
      const hosts = new Set(all.flatMap((g) => hostsOf(g).filter((h) => !mention.has(h)).map((h) => h.n)));
      const names = [...hosts].map((n) => `#${n}'s card`).join(' and ');
      const mentioned = `mentioned${names ? ` inside ${names}` : ''}`;
      const hiddenText = `hidden text (${unseen.map((h) => sizeOf(h.mark)).join(', ')})`;
      missing.push([
        fx.number,
        !unseen.length ? `only ${mentioned}` : all.length ? `only ${hiddenText} and ${mentioned}` : `only ${hiddenText}`,
      ]);
      continue;
    }
    const from =
      all.find((g) => g.el === el && !mention.has(g) && g.title) ??
      all.find((g) => g.el === el && !mention.has(g)) ??
      (all[0] as (typeof grown)[number]);
    const way = from.title ? 'title' : qualifiedRe(fx).test(from.text) ? 'repo-qualified number' : 'number';
    const mentions = all.filter((g) => mention.has(g)).length;
    const how =
      `${tagOf(el)}, grown from its ${tagOf(from.mark)} mark by ${way}, ` +
      `${all.length} ${all.length === 1 ? 'mark' : 'marks'} of which ${mentions} ${mentions === 1 ? 'mention' : 'mentions'}, ` +
      `${inRoot(el) ? 'in the graph' : 'outside the graph root'}; ${from.stop}` +
      (unseen.length ? `; ${unseen.length} hidden ${unseen.length === 1 ? 'mark' : 'marks'}` : '');
    const r = el.getBoundingClientRect();
    boxes.push([fx.number, { x: r1(r.x), y: r1(r.y), width: r1(r.width), height: r1(r.height), how }]);
  }

  const segments: GraphSegment[] = [];
  const edgeLike: string[] = [];
  if (region) {
    // Each path, line and polyline is one entry. Its name comes from the nearest named self or
    // ancestor below the region that holds no node, so a named graph wrapper or node card never
    // stands in for (and merges) the edges inside it; without one, the entry is its own tag.
    const namers = new Set<GraphElement>();
    for (const p of Array.from(region.querySelectorAll('path, line, polyline'))) {
      let namer: GraphElement | null = null;
      for (let at: GraphElement | null = p; at && at !== region && !holdsNode.has(at); at = at.parentElement)
        if (nameOf(at)) {
          namer = at;
          break;
        }
      if (namer) namers.add(namer);
      const tag = p.nodeName.toLowerCase();
      edgeLike.push(namer ? nameOf(namer) : `<${tag}>`);
      // Its drawn ends in viewport pixels; an element whose geometry cannot be read is skipped.
      try {
        const m = p.getScreenCTM?.();
        let ends: { x: number; y: number }[] | undefined;
        if (tag === 'line' && p.x1 && p.y1 && p.x2 && p.y2)
          ends = [
            { x: p.x1.baseVal.value, y: p.y1.baseVal.value },
            { x: p.x2.baseVal.value, y: p.y2.baseVal.value },
          ];
        else if (p.getTotalLength && p.getPointAtLength) {
          const len = p.getTotalLength();
          ends = [p.getPointAtLength(0), p.getPointAtLength(len)];
        }
        if (m && ends) {
          const [from, to] = ends.map((q) => ({ x: r1(m.a * q.x + m.c * q.y + m.e), y: r1(m.b * q.x + m.d * q.y + m.f) }));
          if (from && to && [from.x, from.y, to.x, to.y].every(Number.isFinite)) segments.push({ tag, from, to });
        }
      } catch {
        // Skipped, as the doc comment says: one unreadable element does not fail the read.
      }
    }
    // A role element already counted as a path's name is not counted again.
    for (const el of Array.from(region.querySelectorAll('[role="img"], [role="graphics-symbol"], [role="graphics-object"]')))
      if (!namers.has(el)) edgeLike.push(nameOf(el) || `<${el.nodeName.toLowerCase()}>`);
  }
  const sig = JSON.stringify([candidates, edgeLike, boxes, missing, segments, regionText]);
  return arg.sig === undefined
    ? { candidates, edgeLike, boxes, missing, segments, region: regionText, sig }
    : sig !== arg.sig;
}) as (arg: GraphArg) => GraphRead | boolean;

/**
 * Whether the read shows the edge between the two Issues of `pair` so that it can be told apart
 * (Proposal R9.3, which fixes no name or markup): a drawn segment joins their node boxes (see
 * `segmentJoins`), or an accessible name names exactly the pair (see `edgeNamesPair`).
 */
export function edgeFound(read: GraphRead, pair: [GraphIssue, GraphIssue], fixtures: GraphIssue[]): boolean {
  if (read.candidates.some((c) => edgeNamesPair(c, pair, fixtures))) return true;
  const boxes = new Map(read.boxes);
  const ends: [number, number] = [pair[0].number, pair[1].number];
  return read.segments.some((s) => segmentJoins(s, ends, boxes));
}

/** One end of an R9.3 edge as its failure names it: the fixture's key, number and repository. */
export interface GraphEnd {
  key: string;
  number: number;
  repo: string;
}

/** How an R9.3 failure names `end`: `#n` in the viewed repository `viewed`, else `owner/repo#n`. */
export function graphRef(end: GraphEnd, viewed: string): string {
  return sameRepo(end.repo, viewed) ? `#${end.number}` : `${end.repo}#${end.number}`;
}

/**
 * What the repo view's R9.3 check expects and reports when the edge from `from` to its blocker
 * `to` is not found (Proposal R1.14: a failure names its own cause). A failed read reports only
 * its error. When either end has no node box, the failure is that missing node with what was
 * found instead (the read's `missing` reason), not a missing edge, since no edge can join a node
 * that is not drawn. Otherwise it is the edge failure: the element the edges were read from, both
 * boxes with how each was chosen, the segments and the ends that missed, and the edge-like names.
 */
export function graphEdgeFailure(graph: GraphRead, from: GraphEnd, to: GraphEnd, viewed: string): { expected: string; detail: string } {
  const label = (e: GraphEnd) => `${e.key} (${graphRef(e, viewed)})`;
  const edge = `an edge from ${label(from)} to its blocker ${label(to)} that can be told apart`;
  if (graph.error !== undefined) return { expected: edge, detail: edgeLikeDetail([], graph.error) };
  const boxes = new Map(graph.boxes);
  const missing = new Map(graph.missing);
  const absent = [from, to].filter((e) => !boxes.has(e.number));
  if (absent.length) {
    const expected =
      absent.length === 2
        ? `fixtures ${label(from)} and ${label(to)} as full nodes in the repo view's graph, so the edge between them can be found`
        : absent[0] === to
          ? `fixture ${label(to)} as a full node in the repo view's graph, so its edge from ${from.key} can be found`
          : `fixture ${label(from)} as a full node in the repo view's graph, so its edge to ${to.key} can be found`;
    const detail = absent.map((e) => `${e.key}: no node (${missing.get(e.number) ?? 'no reason read'})`).join('; ');
    return { expected, detail };
  }
  const pairBoxes: [NodeBox | undefined, NodeBox | undefined] = [boxes.get(from.number), boxes.get(to.number)];
  const detail =
    `read in ${graph.region || 'no element'}; ` +
    `${edgeEndsDetail(pairBoxes, graph.segments, EDGE_END_TOLERANCE_PX)}; ${edgeLikeDetail(graph.edgeLike)}`;
  return { expected: edge, detail };
}

/**
 * Reads the graph's edges until every pair in `pairs` is found (see `edgeFound`) or
 * `DRAW_WAIT_MS` has passed, waiting between reads with bounded
 * `page.waitForFunction` calls that end when the read changes. It never throws: the last read is
 * returned for the caller to judge, and it is what a failure reports. When the page cannot be read
 * at all, it stops and returns the read's own error instead of an empty graph, so a failure names
 * that cause rather than claiming the Dashboard drew nothing, and the loop does not spin on a read
 * that keeps failing.
 */
async function graphEdges(page: Page, arg: GraphArg, pairs: [GraphIssue, GraphIssue][]): Promise<GraphRead> {
  const deadline = Date.now() + DRAW_WAIT_MS;
  for (;;) {
    let got: GraphRead;
    try {
      got = (await page.evaluate(graphRead, arg)) as GraphRead;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return { candidates: [], edgeLike: [], boxes: [], missing: [], segments: [], region: '', sig: '', error };
    }
    const found = pairs.every((pair) => edgeFound(got, pair, arg.fixtures));
    if (found || Date.now() >= deadline) return got;
    await page
      .waitForFunction(graphRead, { ...arg, sig: got.sig }, { timeout: Math.max(1, deadline - Date.now()), polling: 250 })
      .catch(() => false);
  }
}

/**
 * What the R9.3 marker read is given: the fixtures and the viewed repository (as the graph read
 * knows them), the node boxes the graph read chose, the dependent `b` whose marker is looked for
 * and its closed blocker `c`.
 */
export interface MarkerArg {
  fixtures: GraphFixture[];
  repo: string;
  /** The graph read's node boxes, by fixture number (`GraphRead.boxes`). */
  boxes: [number, GraphBox][];
  b: number;
  c: number;
  /** How far outside `b`'s box an attached item may start: `EDGE_END_TOLERANCE_PX`, as edges reach a box. */
  tol: number;
  /** When set, the read only answers whether a fresh read's signature differs from it. */
  sig?: string;
}

/** The part of a DOM element the marker read uses beyond the graph read's. */
interface MarkerElement extends GraphElement {
  parentElement: MarkerElement | null;
  children: ArrayLike<MarkerElement>;
  querySelectorAll(s: string): ArrayLike<MarkerElement>;
  closest(s: string): MarkerElement | null;
  hasAttribute(n: string): boolean;
}

/**
 * Reads, in the page, the dependent `b`'s node for its collapsed closed-blocker marker (Proposal
 * R9.3: a closed blocker collapses into a small marker on its dependent). With `sig` set it
 * returns only whether that read differs from `sig`, so one function serves both the read and
 * the wait for the page to change. It only reads the page.
 *
 * Node elements: a fixture's node element is the outermost element whose `getBoundingClientRect()`,
 * rounded to 0.1 px as the graph read rounds it, equals the fixture's box within 0.5 px and whose
 * text shows that fixture (its number or title, by the graph read's identity rules). When `b`'s box
 * matches no element (the graph redrew since the graph read), `boxMissing` says so.
 *
 * Items are drawn elements (shown and at least `MIN_DRAWN_PX` on both sides) that are controls, or
 * have an accessible name (`aria-label`, `aria-labelledby`, `title` or an SVG `<title>`) or own
 * drawn text. A control is a `button` or `summary`, an element with `aria-expanded` or
 * `aria-haspopup`, or `[role=button|switch|tab|menuitem]`, and never a link or inside one.
 * - Inside items are descendants of `b`'s node element.
 * - Attached items lie outside it and meet every rule below, so a graph container, a legend, a
 *   toolbar or an edge is never taken for a marker on `b`:
 *   (a) its rect meets `b`'s box widened by `EDGE_END_TOLERANCE_PX`;
 *   (b) it does not contain `b`'s node element (the graph root, the edge layer, the `svg`, panels);
 *   (c) it neither contains nor lies inside another fixture's node element;
 *   (d) it is no wider and no taller than `b`'s box (the marker is small);
 *   (e) its centre is nearer `b`'s box than any other fixture's box;
 *   (f) it is not edge geometry (`path`, `line`, `polyline`, `polygon`, `marker`) nor an element
 *       that draws only such geometry, and its name and text name no fixture other than `b` and
 *       `c`, so an edge or an edge group named for its ends is not taken.
 * Each item's safe point `at` is the first of its centre and the points at 25% and 75% of its
 * width and height whose `document.elementFromPoint` hit is the item or inside it and is not, nor
 * lies inside, an `a[href]`; without one an item is never clicked.
 *
 * C sightings: each element whose own text shows `c` (by the graph read's identity rules), as
 * drawn text or hidden text with its tag and size, or as a tooltip (inside `[role=tooltip]`); and
 * each element whose `aria-label`, `title`, `aria-labelledby` or `aria-describedby` text, or SVG
 * `<title>`/`<desc>`, shows `c`, as an accessible name. Each is placed inside `b`'s node, in
 * another fixture's node, attached to `b` (touching its widened box) or elsewhere.
 */
export const markerRead = inPage((arg: MarkerArg, _unused: unknown, read): MarkerRead | boolean => {
  const win = globalThis as unknown as {
    document: {
      body: MarkerElement;
      getElementById(id: string): MarkerElement | null;
      elementFromPoint(x: number, y: number): MarkerElement | null;
    };
  };
  const doc = win.document;
  const TOL = arg.tol;
  const MIN_DRAWN_PX = 4; // As the graph read's drawn elements.
  const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const tagOf = (el: MarkerElement) => `<${el.nodeName.toLowerCase()}>`;
  const allText = (el: MarkerElement): string => {
    const parts: string[] = [];
    const walk = (n: MarkerElement) => {
      for (const c of Array.from(n.childNodes)) {
        if (c.nodeType === 3) parts.push(c.data ?? '');
        else if (c.nodeType === 1) {
          parts.push(' ');
          walk(c as MarkerElement);
        }
      }
    };
    walk(el);
    return norm(parts.join(''));
  };
  const refs = (el: MarkerElement, attr: string) =>
    norm(el.getAttribute(attr))
      .split(' ')
      .filter(Boolean)
      .map((id) => doc.getElementById(id))
      .map((r) => (r ? allText(r) : ''))
      .join(' ');
  const svgTitle = (el: MarkerElement) =>
    Array.from(el.children)
      .filter((c) => c.nodeName.toLowerCase() === 'title')
      .map(allText)
      .join(' ');
  const nameOf = (el: MarkerElement) =>
    norm([el.getAttribute('aria-label'), refs(el, 'aria-labelledby'), el.getAttribute('title'), svgTitle(el)].join(' '));

  // Fixture identity, as the graph read decides it.
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unqualified = '(?<![\\w./-])';
  const viewed = arg.repo.toLowerCase();
  const markOf = (fx: GraphFixture) => {
    const repo = (fx.repo ?? arg.repo).toLowerCase();
    const ways = [`${unqualified}${escape(repo)}#${fx.number}(?!\\d)`];
    if (repo === viewed) ways.push(`${unqualified}#${fx.number}(?!\\d)`);
    if (fx.title) ways.push(`${escape(fx.title)}(?!\\w)`);
    return new RegExp(ways.join('|'), 'i');
  };
  const marks = new Map(arg.fixtures.map((fx) => [fx.number, markOf(fx)]));
  const shows = (n: number, text: string) => !!marks.get(n)?.test(text);

  const drawn = (el: MarkerElement) => {
    if (!read.shown(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= MIN_DRAWN_PX && r.height >= MIN_DRAWN_PX;
  };
  const SKIP = /^(script|style|noscript|template|title|desc|head|meta|link)$/i;
  const drawnText = (el: MarkerElement): string => {
    const parts: string[] = [];
    const walk = (e: MarkerElement) => {
      const own = drawn(e);
      if (!own && e.getClientRects().length) return;
      for (const c of Array.from(e.childNodes)) {
        if (c.nodeType === 3) {
          if (own) parts.push(c.data ?? '');
        } else if (c.nodeType === 1 && !SKIP.test(c.nodeName)) {
          parts.push(' ');
          walk(c as MarkerElement);
          parts.push(' ');
        }
      }
    };
    walk(el);
    return norm(parts.join(''));
  };
  const ownText = (el: MarkerElement) =>
    norm(
      Array.from(el.childNodes)
        .filter((c) => c.nodeType === 3)
        .map((c) => c.data ?? '')
        .join(''),
    );
  const within = (el: MarkerElement, outer: MarkerElement) => {
    for (let x: MarkerElement | null = el; x; x = x.parentElement) if (x === outer) return true;
    return false;
  };
  type Box = { x: number; y: number; width: number; height: number };
  const rectOf = (el: MarkerElement): Box => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const meets = (r: Box, b: Box, tol: number) =>
    r.x <= b.x + b.width + tol && r.x + r.width >= b.x - tol && r.y <= b.y + b.height + tol && r.y + r.height >= b.y - tol;
  const distance = (x: number, y: number, b: Box) =>
    Math.hypot(Math.max(b.x - x, 0, x - (b.x + b.width)), Math.max(b.y - y, 0, y - (b.y + b.height)));

  const all = Array.from(doc.body.querySelectorAll('*')).filter((el) => !el.closest('script, style, noscript, template, title, desc'));
  // Each boxed fixture's node element: the outermost element with its box's rect that shows it.
  const sameRect = (el: MarkerElement, b: Box) => {
    const r = rectOf(el);
    return [
      [r.x, b.x],
      [r.y, b.y],
      [r.width, b.width],
      [r.height, b.height],
    ].every(([v, w]) => Math.abs(r1(v as number) - (w as number)) <= 0.5);
  };
  const boxes = new Map(arg.boxes);
  const nodeEl = new Map<number, MarkerElement>();
  for (const [n, b] of boxes) {
    const el = all.find((e) => sameRect(e, b) && shows(n, read.text(e)));
    if (el) nodeEl.set(n, el);
  }
  const bBox = boxes.get(arg.b);
  const bEl = nodeEl.get(arg.b);
  const others = [...nodeEl].filter(([n]) => n !== arg.b);
  const whereOf = (el: MarkerElement) => {
    if (bEl && within(el, bEl)) return "inside B's node";
    const host = others.find(([, o]) => within(el, o));
    if (host) return `in #${host[0]}'s node`;
    if (bBox && (!bEl || !within(bEl, el)) && meets(rectOf(el), bBox, TOL)) return 'attached to B';
    return 'elsewhere';
  };

  // C sightings.
  const c: CSighting[] = [];
  const sized = (el: MarkerElement) => {
    const r = el.getBoundingClientRect();
    return `${tagOf(el)} ${r1(r.width)}×${r1(r.height)}`;
  };
  for (const el of Array.from(doc.body.querySelectorAll('*'))) {
    const tag = el.nodeName.toLowerCase();
    if (/^(script|style|noscript|template)$/.test(tag)) continue;
    if ((tag === 'title' || tag === 'desc') && el.parentElement) {
      if (shows(arg.c, allText(el)))
        c.push({ how: `accessible name of ${tagOf(el.parentElement)}`, where: whereOf(el.parentElement) });
      continue;
    }
    if (el.closest('title, desc')) continue;
    const attrs = norm(
      [el.getAttribute('aria-label'), el.getAttribute('title'), refs(el, 'aria-labelledby'), refs(el, 'aria-describedby')].join(' '),
    );
    if (shows(arg.c, attrs)) c.push({ how: `accessible name of ${tagOf(el)}`, where: whereOf(el) });
    if (!shows(arg.c, ownText(el))) continue;
    const how = el.closest('[role="tooltip"]') ? 'tooltip' : drawn(el) && read.text(el) ? `drawn text ${sized(el)}` : `hidden text ${sized(el)}`;
    c.push({ how, where: whereOf(el) });
  }

  const items: MarkerItem[] = [];
  let boxMissing: string | undefined;
  if (!bBox) boxMissing = 'no node box from the graph read';
  else if (!bEl)
    boxMissing = `no element has the graph read's box ${r1(bBox.x)},${r1(bBox.y)} ${r1(bBox.width)}×${r1(bBox.height)} and shows #${arg.b} (the graph redrew)`;
  if (bBox && bEl) {
    const IMPLICIT: Record<string, string> = { button: 'button', summary: 'button', a: 'link', li: 'listitem', ul: 'list', ol: 'list' };
    const roleOf = (el: MarkerElement) => {
      const tag = el.nodeName.toLowerCase();
      const explicit = norm(el.getAttribute('role')).split(' ')[0];
      if (explicit) return explicit;
      if (tag === 'a') return el.hasAttribute('href') ? 'link' : '<a>';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return IMPLICIT[tag] ?? `<${tag}>`;
    };
    const link = (el: MarkerElement) => !!el.closest('a[href]');
    const isControl = (el: MarkerElement) =>
      !link(el) &&
      (/^(button|summary)$/i.test(el.nodeName) ||
        el.hasAttribute('aria-expanded') ||
        el.hasAttribute('aria-haspopup') ||
        /^(button|switch|tab|menuitem)$/.test(norm(el.getAttribute('role')).split(' ')[0] ?? ''));
    const safePoint = (el: MarkerElement): [number, number] | undefined => {
      const r = rectOf(el);
      const points: [number, number][] = [
        [0.5, 0.5],
        [0.25, 0.25],
        [0.75, 0.25],
        [0.25, 0.75],
        [0.75, 0.75],
      ];
      for (const [fx, fy] of points) {
        const x = r1(r.x + r.width * fx);
        const y = r1(r.y + r.height * fy);
        const hit = doc.elementFromPoint(x, y);
        if (hit && within(hit, el) && !hit.closest('a[href]')) return [x, y];
      }
      return undefined;
    };
    const itemOf = (el: MarkerElement, place: 'inside' | 'attached', why?: string): MarkerItem | undefined => {
      if (!drawn(el)) return undefined;
      const control = isControl(el);
      const name = nameOf(el) || (control ? read.text(el) : '');
      const text = control ? drawnText(el) : ownText(el);
      if (!control && !name && !text) return undefined;
      const r = rectOf(el);
      const centre: [number, number] = [r1(r.x + r.width / 2), r1(r.y + r.height / 2)];
      const item: MarkerItem = { role: roleOf(el), name, text, control, place, centre };
      if (link(el)) item.link = true;
      const at = safePoint(el);
      if (at) item.at = at;
      if (why) item.why = why;
      return item;
    };
    for (const el of Array.from(bEl.querySelectorAll('*'))) {
      if (el.closest('script, style, noscript, template, title, desc')) continue;
      const item = itemOf(el, 'inside');
      if (item) items.push(item);
    }
    const GEOMETRY = /^(path|line|polyline|polygon|marker)$/i;
    const geometryOnly = (el: MarkerElement) => {
      const parts = Array.from(el.querySelectorAll('*')).filter((d) => !/^(g|title|desc|defs)$/i.test(d.nodeName));
      return parts.length > 0 && parts.every((d) => GEOMETRY.test(d.nodeName));
    };
    const otherFixtures = arg.fixtures.filter((fx) => fx.number !== arg.b && fx.number !== arg.c);
    for (const el of all) {
      if (within(el, bEl) || within(bEl, el)) continue; // inside, or (b) an ancestor of B's node
      const r = rectOf(el);
      if (!meets(r, bBox, TOL)) continue; // (a)
      if (others.some(([, o]) => within(el, o) || within(o, el))) continue; // (c)
      if (r.width > bBox.width || r.height > bBox.height) continue; // (d)
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const toB = distance(cx, cy, bBox);
      if ([...boxes].some(([n, o]) => n !== arg.b && distance(cx, cy, o) <= toB)) continue; // (e)
      if (GEOMETRY.test(el.nodeName) || geometryOnly(el)) continue; // (f) edge geometry
      const said = `${nameOf(el)} ${read.text(el)}`;
      if (otherFixtures.some((fx) => shows(fx.number, said))) continue; // (f) names another node
      const item = itemOf(el, 'attached', `${tagOf(el)} ${r1(r.width)}×${r1(r.height)} touching B's box`);
      if (item) items.push(item);
    }
  }
  const text = bEl ? drawnText(bEl) : '';
  const sig = JSON.stringify([boxMissing ?? '', items, text, c]);
  if (arg.sig !== undefined) return sig !== arg.sig;
  const out: MarkerRead = { items, text, c, sig };
  if (boxMissing) out.boxMissing = boxMissing;
  return out;
}) as (arg: MarkerArg) => MarkerRead | boolean;

/** The marker loop's answer: the last marker read and the marker chosen in it, if any. */
export interface ClosedMarker {
  read: MarkerRead;
  chosen?: ChosenMarker;
}

/**
 * Looks for the dependent `b`'s collapsed closed-blocker marker for `c` (see `markerRead` and
 * `chooseClosedMarker`) until one is chosen or `DRAW_WAIT_MS` has passed. The first pass uses the
 * graph read the edge checks already have; later passes read the graph again, so a redraw that
 * moved `b`'s box is followed. Between reads it waits with bounded `page.waitForFunction` calls
 * that end when the marker read changes. It never throws: when the page cannot be read, it returns
 * that error at once, so a failure names it rather than a missing marker. The returned read carries
 * `b`'s box from the graph read, with how it was chosen, or why there is none.
 */
async function closedMarker(page: Page, arg: GraphArg, graph: GraphRead, b: number, c: number): Promise<ClosedMarker> {
  const deadline = Date.now() + DRAW_WAIT_MS;
  const unread = (error: string): ClosedMarker => ({ read: { items: [], text: '', c: [], sig: '', error } });
  let g = graph;
  for (let pass = 0; ; pass++) {
    try {
      if (pass) g = (await page.evaluate(graphRead, arg)) as GraphRead;
    } catch (e) {
      return unread(e instanceof Error ? e.message : String(e));
    }
    if (g.error !== undefined) return unread(g.error);
    const boxes = g.boxes.map(([n, { x, y, width, height }]): [number, GraphBox] => [n, { x, y, width, height }]);
    const markerArg: MarkerArg = { fixtures: arg.fixtures, repo: arg.repo, boxes, b, c, tol: EDGE_END_TOLERANCE_PX };
    let read: MarkerRead;
    try {
      read = (await page.evaluate(markerRead, markerArg)) as MarkerRead;
    } catch (e) {
      return unread(e instanceof Error ? e.message : String(e));
    }
    const box = new Map(g.boxes).get(b);
    if (box && !read.boxMissing) read.box = box;
    else if (!box) read.boxMissing = new Map(g.missing).get(b) ?? 'no node box from the graph read';
    const chosen = chooseClosedMarker(read.items);
    if (chosen || Date.now() >= deadline) return chosen ? { read, chosen } : { read };
    await page
      .waitForFunction(markerRead, { ...markerArg, sig: read.sig }, { timeout: Math.max(1, deadline - Date.now()), polling: 250 })
      .catch(() => false);
  }
}

/**
 * Expands a chosen R9.3 marker: a control is clicked at its safe point, which hits no link; anything
 * else is hovered (at its safe point, else its centre), which cannot navigate. If the page's URL
 * still changes, it fails under R9.3 naming the marker and the new URL, so the checks after it
 * never run on a page that is not the Dashboard (Proposal R1.14).
 */
async function expandMarker(page: Page, chosen: ChosenMarker): Promise<void> {
  const { item, act } = chosen;
  const before = page.url();
  const [x, y] = item.at ?? item.centre;
  if (act === 'click') await page.mouse.click(x, y);
  else await page.mouse.move(x, y);
  const after = page.url();
  check(after === before, 'R9.3', 'expanding the collapsed closed-blocker marker on B to stay on the Dashboard', () =>
    `the marker ${markerItemText(item)} left the Dashboard for ${after}`,
  );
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
  const shownLights: { key: LightKey; text: string; waitedMs: number }[] = [];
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
    check(await light.count(), 'R9.4', `a ${label} health light with an icon or text`, 'none');
    await lightLoaded(light, started + DRAW_WAIT_MS);
    const t = await lightText(light);
    check(t.length > 0, 'R9.4', `the ${label} light to say its state in text or an icon label`, 'colour only');
    shownLights.push({ key, text: t, waitedMs: Date.now() - started });
  }
  const expect = (doc: unknown) => expectedLights((path) => schemaHasField(schema, path), doc);
  const [expectedBefore, expectedAfter] = [expect(statusBefore), expect(await statusJson(ctx, exec))];
  const lightProblems = shownLights.flatMap(({ key, text, waitedMs }) => {
    const p = changingLightProblem(key, text, { before: expectedBefore[key], after: expectedAfter[key] }, { schemaPath, waitedMs });
    return p === undefined ? [] : [p];
  });
  check(
    !lightProblems.length,
    'R9.4',
    'each light to agree with the state status --json reports (R9.15 for the Nibfin run)',
    lightProblems.join('; '),
  );

  // R9.3: the graph.
  for (const k of ['A', 'B', 'D', 'F', 'N'] as const) {
    const node = page.getByText(new RegExp(`#${f[k].number}\\b|${escapeRe(f[k].title)}`)).first();
    await reaches(node, 'attached', DRAW_WAIT_MS);
    check(await node.count(), 'R9.3', `fixture ${k} as a full node`, 'missing');
  }
  // Each fixture with its blockers' numbers and whether it is closed, as FIXTURES sets them up, so
  // the graph read can tell a dependent's card, which names its blockers, from a container.
  // Each fixture's repository lets the read tell the peer blocker P (`owner/peer#n`) from a
  // same-numbered Issue of the viewed repository.
  const fixtures: GraphFixture[] = FIXTURES.map((spec) => ({
    number: f[spec.key as keyof Fixtures].number,
    title: f[spec.key as keyof Fixtures].title,
    repo: f[spec.key as keyof Fixtures].repo,
    blockedBy: spec.blockedBy.map((k) => f[k as keyof Fixtures].number),
    closed: !!spec.closed,
  }));
  const pairs = EDGE_PAIRS.map(([from, to]): [GraphIssue, GraphIssue] => [f[from], f[to]]);
  const graphArg: GraphArg = { fixtures, repo: exec, ends: [f.A.number, f.B.number] };
  const graph = await graphEdges(page, graphArg, pairs);
  // R1.14: an edge not found names its own cause (see `graphEdgeFailure`): a missing node with
  // what was found instead, else the edge read in full; a failed read names only its error.
  for (const [from, to] of EDGE_PAIRS) {
    const pair: [GraphIssue, GraphIssue] = [f[from], f[to]];
    if (edgeFound(graph, pair, fixtures)) continue;
    const failure = graphEdgeFailure(graph, { key: from, ...f[from] }, { key: to, ...f[to] }, exec);
    fail('R9.3', failure.expected, failure.detail);
  }
  check(
    !(await page.getByText(f.C.title).filter({ visible: true }).count()),
    'R9.3',
    'the closed blocker C collapsed, not a full node',
    'shown as a node',
  );
  // R9.3: closed C collapses into a small marker on its dependent B, found from B's node box as the
  // graph read chose it, by role and name or drawn text (see `markerRead`, `chooseClosedMarker`).
  // R1.14: no marker names B's box, what B's node holds and where C appears (`closedMarkerFailure`).
  const found = await closedMarker(page, graphArg, graph, f.B.number, f.C.number);
  if (!found.chosen) {
    const failure = closedMarkerFailure(found.read, { key: 'B', ...f.B }, { key: 'C', ...f.C }, exec);
    fail('R9.3', failure.expected, failure.detail);
  }
  await expandMarker(page, found.chosen);
  await reaches(page.getByText(new RegExp(`#${f.C.number}\\b`)).first(), 'visible', REDRAW_WAIT_MS);
  check(hasNumber(await bodyText(page), f.C), 'R9.3', `the expanded marker to list C (${num(f.C)})`, 'not listed');
  await page.keyboard.press('Escape');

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

const runnerStatus = async (ctx: RunContext) => runnerStatusOf(await statusJson(ctx));

/**
 * The Runner view against status (Proposal R9.5, R9.17), read before the view and again after it. The
 * view loads its data after it is opened, so it is read again until it agrees or the draw budget ends.
 * Returns the view and the status reads it was judged by.
 */
async function runnerView(page: Page, ctx: RunContext, notes: string[]): Promise<{ view: RunnerViewRead; reads: RunnerStatus[] }> {
  const before = await runnerStatus(ctx);
  await gotoView(page, 'runner');
  const providers = before.providers.map((p) => p.provider);
  const view = await until(
    () => readRunnerView(page, providers),
    (v) => !runnerViewProblems(v, [before]).length,
    DRAW_WAIT_MS,
    500,
  );
  const reads = [before, await runnerStatus(ctx)];
  const problems = runnerViewProblems(view, reads);
  if (problems.length) {
    const said = [...new Set(reads.map((r) => hostText(r.status)))].join(' | later: ');
    throw new Error(
      `${problems.join('; ')}; expected the Runner view to show what status --json reports: ${said}; view text: ${quote(view.text, 1500)}`,
    );
  }
  for (const op of [RUNNER_SETUP, RUNNER_ADD, RUNNER_REMOVE, RUNNER_LOGIN, RUNNER_UPGRADE])
    await mustButton(page, op, 'R9.17', 'the Runner view');
  const gauge = page
    .getByRole('meter')
    .or(page.getByRole('progressbar'))
    .or(page.getByRole('img', { name: /memory/i }));
  await reaches(gauge.first(), 'attached', DRAW_WAIT_MS);
  check(await gauge.count(), 'R9.5', 'a memory gauge', 'none');
  const gaugeText = `${(await gauge.first().getAttribute('aria-valuenow')) ?? ''} ${(await gauge.first().getAttribute('aria-label')) ?? ''} ${await visibleText(gauge.first()).catch(() => '')}`;
  check(/\d/.test(gaugeText) || /memory[^.]{0,30}\d/i.test(view.text), 'R9.5', 'a memory value on the gauge', gaugeText);
  notes.push(
    `Runner view: ${slotRows(view.rows).length} Runner(s), the host and Worker, ${providers.length} login(s), gauge and timeline area as status reports them; setup, runner add, runner remove, login and upgrade are offered`,
  );
  return { view, reads };
}

/**
 * The Worker the Dashboard shows is the one in nibfin-host's settings and in the owner's gist, and the
 * Dashboard, started without a Cloudflare credential, began no Cloudflare login (Proposal R5.89, R5.90).
 * Called while the page still shows the Runner view.
 */
async function workerWithoutLogin(
  page: Page,
  ctx: RunContext,
  dash: Dashboard,
  shown: { view: RunnerViewRead; reads: RunnerStatus[] },
  notes: string[],
) {
  const c = new Check();
  const pieces = await textPieces(page.locator('body'));
  const { rows } = await readRunnerView(page, []);
  judgeDashboardLogin(c, { output: dash.child.output(), pieces, rows });
  let settings: SettingsRead;
  try {
    settings = { value: await readSettings(runnerHostOf(ctx), (await whoami(ctx.github)).id) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    settings = { error: message(error) };
  }
  const gist = await readGistRecord(ctx.github, ctx.signal);
  judgeViewWorker(c, { text: shown.view.text, reads: shown.reads, settings, gist });
  if (c.problems.length) throw new Error(c.problems.join('; '));
  notes.push(
    "started without a Cloudflare credential, the Dashboard shows the Worker in nibfin-host's settings and in the owner's gist, its connection and queue, and in the run lists its job records, and began no Cloudflare login (R5.89, R5.90)",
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
    for (const v of ['person', 'runner'] as View[]) {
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
  rules: ['R9.14', 'R9.15', 'R9.16', 'R9.17', 'R9.19', 'R9.1', 'R9.2', 'R9.3', 'R9.4', 'R9.5', 'R9.7', 'R9.8', 'R5.89', 'R5.90'],
  requires: ['nibfin'],
  async run(ctx, secrets) {
    const notes: string[] = [];
    // Until the resolution Dashboard is delivered, R9.1 counts every Issue with pause or pending (R8.20).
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
    // The person view lists through native search (R5.48), whose index lags behind new Issues.
    await personSet(ctx, f);
    const finished = await fixtureJobs(ctx, f);
    // Every page needs its own server: a session proof is exchanged once (R9.26).
    // It reads the Worker through nibfin-host, so it gets no Cloudflare credential (Proposal R5.90).
    const dash = await startDashboard(ctx, secrets, { env: noCloudflareEnv() });
    try {
      const { page } = await openPage(ctx);
      await openDashboard(page, dash);
      const markers: Record<string, string> = {};
      const personFeatures = await personView(page, ctx, f, finished, notes, gate);
      markers.person = await readUpdateMarker(page);
      await repoView(page, ctx, f, notes);
      markers.repo = await readUpdateMarker(page);
      // The Runner view shows an Issue only while a Runner is busy with it; dashboard-updates (also R9.2) compares it there.
      const repoEl = await repoIssue(page, f.A, ctx.sandbox.execution, notes);
      const repoFeatures = await issueFeatures(repoEl, f.A);
      check(
        JSON.stringify(repoFeatures) === JSON.stringify(personFeatures),
        'R9.2',
        'the same Issue element in the person and repo views',
        JSON.stringify({ personFeatures, repoFeatures }),
      );
      const shown = await runnerView(page, ctx, notes);
      markers.runner = await readUpdateMarker(page);
      await workerWithoutLogin(page, ctx, dash, shown, notes);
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
