// Server, browser and page support for the Dashboard and site scenarios.
// Elements are found by accessible role, name and visible text only (Proposal R8.14).
import { mkdirSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { chromium, selectors } from 'playwright-core';
import type { BrowserContext, ElementHandle, Locator, Page, Request } from 'playwright-core';
import type { Env, Running } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { Outcome, RunContext, RuleId, Scenario } from '../../src/types.ts';
import type { Comment } from '../lib/analysis.ts';
import { message } from '../lib/check.ts';
import {
  autoProblem,
  buttonNamesFromAriaSnapshot,
  buttonsFromAriaSnapshot,
  failedAnswer,
  fieldsFromAriaSnapshot,
  missingButtonMessage,
  notInNibfinMarker,
  openRepoFromText,
  parseSessionUrl,
  redact,
  sameRepo,
  seconds,
  servedStatus,
  shownState,
  updateMarkerState,
} from './checks.ts';
import type {
  ElementRead,
  ServedRead,
  FormField,
  IssueRead,
  LabelEvent,
  RepoShown,
  RowOpening,
  Reply,
  ResolutionState,
  SessionUrl,
} from './checks.ts';
import { sleep, until } from './github.ts';
import { guideSteps, guideText, RUNNER_ROW } from './runner-checks.ts';
import type { MeterRead, RunnerRow, StationRead, StationViewRead } from './runner-checks.ts';
import { inPage, visibleText, visibleTexts } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

// ---- Scenario wrapper ---------------------------------------------------------

export interface Secrets {
  /** Registers a value that must never reach a reason or a log line. */
  add(value: string): void;
}

/**
 * A linux scenario whose reasons never carry a session proof or a registered secret.
 * `run` returns the passed reason or throws the failure. An optional `gate` runs first; the
 * outcome it returns (for example `waiting`, Proposal R8.20) is the result and `run` is skipped.
 */
export function defineScenario(def: {
  id: string;
  rules: RuleId[];
  requires?: string[];
  /** Starts together with consecutive concurrent neighbours (see `Scenario.concurrent`). */
  concurrent?: boolean;
  /** A real-AI smoke scenario, run only in a full run with real AI (see `Scenario.realAi`). */
  realAi?: boolean;
  /** The scenario's own time limit in ms (see `Scenario.limitMs`); without it the harness default applies. */
  limitMs?: number;
  gate?(ctx: RunContext): Promise<Outcome | undefined>;
  run(ctx: RunContext, secrets: Secrets): Promise<string>;
}): Scenario {
  return {
    id: def.id,
    rules: def.rules,
    platforms: ['linux'],
    requires: def.requires,
    ...(def.concurrent ? { concurrent: true } : {}),
    ...(def.realAi ? { realAi: true } : {}),
    ...(def.limitMs !== undefined ? { limitMs: def.limitMs } : {}),
    async run(ctx): Promise<Outcome> {
      const seen = new Set<string>();
      const secrets: Secrets = { add: (v) => void seen.add(v) };
      const safeCtx: RunContext = { ...ctx, log: (m) => ctx.log(redact(m, seen)) };
      try {
        const gated = def.gate && (await def.gate(safeCtx));
        if (gated) return { status: gated.status, reason: redact(gated.reason, seen) };
        return { status: 'passed', reason: redact(await def.run(safeCtx, secrets), seen) };
      } catch (error) {
        return { status: 'failed', reason: redact(error instanceof Error ? error.message : String(error), seen) };
      }
    },
  };
}

// ---- Dashboard server ---------------------------------------------------------

export interface Dashboard extends SessionUrl {
  child: Running;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (typeof a === 'object' && a ? resolve(a.port) : reject(new Error('no free port'))));
    });
  });
}

/** True when nothing accepts connections on 127.0.0.1:<port> any more. */
export function portClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port, timeout: 3000 });
    s.once('connect', () => (s.destroy(), resolve(false)));
    s.once('timeout', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(true));
  });
}

/** One HTTP request to the Dashboard on 127.0.0.1 with exactly the given headers. */
export function call(port: number, method: string, path: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, timeout: 15_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d: string) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });
}

const SESSION = /http:\/\/127\.0\.0\.1:\d+\/\S*#\S*proof=\S+/;

/** Starts `gh nibfin dashboard --no-browser` and reads its session URL. The proof stays in memory. */
export async function startDashboard(
  ctx: RunContext,
  secrets: Secrets,
  opts: { path?: string; env?: Record<string, string> } = {},
): Promise<Dashboard> {
  const attemptStart = async (port: string) => {
    const child = ctx.startGhNibfin(['dashboard', '--no-browser', '--port', port], { path: opts.path, env: opts.env });
    try {
      const m = await child.waitFor(SESSION, 90_000);
      const parsed = parseSessionUrl(m[0]);
      if (!parsed)
        throw new Error(
          'R9.26: expected the session proof only in the URL fragment; observed a session URL without it there',
        );
      secrets.add(parsed.proof);
      return { ...parsed, child, stop: async () => void (await child.stop()) };
    } catch (error) {
      await child.stop();
      throw error;
    }
  };
  try {
    return await attemptStart('0');
  } catch (first) {
    try {
      return await attemptStart(String(await freePort()));
    } catch (second) {
      throw new Error(
        `gh nibfin dashboard did not start: with --port 0: ${redact(String(first))}; with a free port: ${redact(String(second))}`,
        { cause: second },
      );
    }
  }
}

// ---- Browser --------------------------------------------------------------------

export interface OpenedPage {
  page: Page;
  context: BrowserContext;
  close(): Promise<void>;
}

let profiles = 0;

export interface BrowserOptions {
  width?: number;
  height?: number;
  locale?: string;
  timezoneId?: string;
}

/**
 * Options for `chromium.launchPersistentContext` that keep every browser write under `base`:
 * a fresh profile `<base>/<n>`, temporary files and downloads in `<base>/tmp`, artifacts in
 * `<base>/artifacts`, and HOME with the XDG directories under `<base>/home`, merged over `env`.
 */
export function browserLaunchOptions(base: string, env: Env, opts: BrowserOptions = {}) {
  const profileDir = join(base, String(++profiles));
  const tmp = join(base, 'tmp');
  // Chrome and fontconfig write under HOME and the XDG directories (for example ~/.pki/nssdb).
  const home = join(base, 'home');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(home, { recursive: true });
  const options = {
    headless: true,
    env: {
      ...env,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
    },
    viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 },
    locale: opts.locale ?? 'en-US',
    timezoneId: opts.timezoneId ?? 'UTC',
    downloadsPath: tmp,
    artifactsDir: join(base, 'artifacts'),
  };
  return { profileDir, options };
}

/** A headless Google Chrome page with a fresh profile under `.e2e-work/browser/`, closed when the scenario ends. */
export async function openPage(ctx: RunContext, opts: BrowserOptions = {}): Promise<OpenedPage> {
  await registerIssueEngine();
  const { profileDir: dir, options } = browserLaunchOptions(join(ctx.workDir(), 'browser'), ctx.browserEnv(), opts);
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(dir, { ...options, channel: 'chrome' });
  } catch (error) {
    const which = await ctx.exec(['which', 'google-chrome']);
    if (which.code !== 0)
      throw new Error(`cannot launch Google Chrome: ${(error as Error).message.split('\n')[0]}`, { cause: error });
    context = await chromium.launchPersistentContext(dir, { ...options, executablePath: which.stdout.trim() });
  }
  const close = async () => {
    await context.close().catch(() => {});
  };
  ctx.defer(close);
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(15_000);
  return { page, context, close };
}

/** Marks the current document so a later reload can be detected (Proposal R9.23, R9.24 "without a reload"). */
export async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => ((globalThis as unknown as Record<string, string>).__e2eDocument = 'e2e-298'));
}

export async function sameDocument(page: Page): Promise<boolean> {
  return page.evaluate(() => (globalThis as unknown as Record<string, string>).__e2eDocument === 'e2e-298');
}

// ---- Views and elements ----------------------------------------------------------

export type View = 'person' | 'repo' | 'station';

export const VIEW_NAME: Record<View, RegExp> = {
  person: /^\s*(me|my\b.*|mine|people|person|assigned.*|for you|you)\s*$/i,
  repo: /^\s*(repo|repos|repository|repositories)\b/i,
  // The third view is the station view (Proposal R5.103, R5.19), never Runner.
  station: /^\s*stations?\s*$/i,
};

/** Each kind of top-level control that may switch to a view, in the order `viewControl` prefers them. */
function viewCandidates(page: Page, view: View): Locator[] {
  const name = VIEW_NAME[view];
  return [
    page.getByRole('tablist').getByRole('tab', { name }),
    page.getByRole('navigation').getByRole('link', { name }),
    page.getByRole('navigation').getByRole('button', { name }),
    page.getByRole('tab', { name }),
    page.getByRole('link', { name }),
    page.getByRole('button', { name }),
  ];
}

/** The top-level control that switches to a view: a tab, a navigation link or a button. */
export async function viewControl(page: Page, view: View): Promise<Locator> {
  for (const c of viewCandidates(page, view)) if ((await c.count()) > 0) return c.first();
  throw new Error(
    `no top-level control for the ${view} view (looked for a tab, link or button named ${VIEW_NAME[view]})`,
  );
}

/** Any one control for `view`, of whichever kind; the locator to wait on until the view is offered. */
export function anyViewControl(page: Page, view: View): Locator {
  return viewCandidates(page, view)
    .reduce((all, c) => all.or(c))
    .first();
}

/** The attribute values by which a view control is marked selected or current (see `activeView`). */
const SELECTED_MARK = ['aria-selected', 'aria-current', 'aria-pressed', 'data-state']
  .flatMap((a) => ['true', 'page', 'active'].map((v) => `[${a}="${v}"]`))
  .join(', ');

/** How long `gotoView` waits for the clicked control to be marked selected. */
const SELECT_WAIT_MS = 5_000;

/**
 * Clicks the control for `view`, then waits up to `waitMs` for that control to be marked
 * selected, so the caller reads the view the Dashboard switched to. The wait never fails:
 * when no mark appears, the caller's own checks judge what the page shows.
 */
export async function gotoView(
  page: Page,
  view: View,
  { waitMs = SELECT_WAIT_MS }: { waitMs?: number } = {},
): Promise<void> {
  const control = await viewControl(page, view);
  await control.click();
  await reaches(control.and(page.locator(SELECTED_MARK)), 'attached', waitMs);
}

/** The view whose control is marked selected or current. */
export async function activeView(page: Page): Promise<View | undefined> {
  for (const v of ['person', 'repo', 'station'] as View[]) {
    const c = await viewControl(page, v).catch(() => undefined);
    if (!c) continue;
    if (await c.evaluate((el, mark) => el.matches(mark), SELECTED_MARK)) return v;
  }
  return undefined;
}

/** The names of the controls that may switch a top-level view: tabs, navigation links and buttons. */
async function viewNames(page: Page): Promise<string[]> {
  const controls = page
    .getByRole('tab')
    .or(page.getByRole('navigation').getByRole('link'))
    .or(page.getByRole('navigation').getByRole('button'));
  return visibleTexts(controls).catch(() => []);
}

/**
 * Why the Dashboard does not offer the three views: how many it offers and, when its third view is
 * still named Runner or Runners, that Proposal R5.103 and R5.19 name it Station.
 */
export function missingViewsMessage(offered: number, names: string[], body: string): string {
  const old = names.find((n) => /^\s*runners?\s*$/i.test(n));
  const station = names.some((n) => VIEW_NAME.station.test(n));
  const excerpt = body.slice(0, 300);
  if (old !== undefined && !station)
    return `R9.14 (R5.103): the third view is named "${old.trim()}", not Station; the page offers ${offered} of the three views (person, repo, Station): ${excerpt}`;
  return `R9.14: expected three top-level views (person, repo, Station); the page offers ${offered}: ${excerpt}`;
}

/**
 * Opens the session URL and waits up to `waitMs` (60 s) for the three views to be offered.
 * When one is still missing at the deadline, throws `R9.14: …` naming how many views the
 * page offers and quoting its text.
 */
export async function openDashboard(
  page: Page,
  dash: Pick<Dashboard, 'sessionUrl'>,
  { waitMs = 60_000 }: { waitMs?: number } = {},
): Promise<void> {
  await page.goto(dash.sessionUrl, { waitUntil: 'domcontentloaded' });
  const found = await Promise.allSettled(
    (['person', 'repo', 'station'] as View[]).map((v) =>
      anyViewControl(page, v).waitFor({ state: 'attached', timeout: waitMs }),
    ),
  );
  const offered = found.filter((f) => f.status === 'fulfilled').length;
  if (offered < found.length)
    throw new Error(missingViewsMessage(offered, await viewNames(page), await bodyText(page)));
  await markDocument(page);
}

/** The text the page body shows (see `pageReader`), or '' when it cannot be read. */
export async function bodyText(page: Page): Promise<string> {
  return visibleText(page.locator('body')).catch(() => '');
}

/**
 * Every element that may be a Runner row (`RUNNER_ROW`) in a page or inside a locator, in document order: its visible text, the
 * text of its first `aria-current` step ('' when it has none) and, when another row is around it,
 * the index of the nearest one. Given `issueUrl`, each row also says whether it holds an `a[href]`
 * whose absolute URL is `issueUrl`, optionally followed by a query or fragment, the URL rule of the
 * Issue selector engine. One `evaluateAll`, so it never waits for a row or a step element to appear;
 * it throws only when the page cannot be evaluated.
 */
export function readRunnerRows(p: Page | Locator, issueUrl?: string): Promise<RunnerRow[]> {
  return p.locator(RUNNER_ROW).evaluateAll(
    inPage((els, arg: { url: string | null; rows: string }, read) => {
      const all = els as unknown as ReadElement[];
      return all.map((el) => {
        const step = el.querySelectorAll('[aria-current="step"], [aria-current="true"]')[0];
        const row = { text: read.text(el), stage: step ? read.text(step) : '' };
        const around = el.parentElement?.closest(arg.rows);
        const nested = around ? { ...row, within: all.indexOf(around) } : row;
        if (arg.url === null) return nested;
        const url = arg.url;
        const link = Array.from(el.querySelectorAll('a[href]')).some((a) => {
          const href = (a as unknown as { href?: string }).href ?? '';
          return href === url || href.startsWith(`${url}?`) || href.startsWith(`${url}#`);
        });
        return { ...nested, link };
      });
    }),
    { url: issueUrl ?? null, rows: RUNNER_ROW },
  );
}

/** The region of the Station view named `name` (its Concurrent jobs card, its Last 24 hours card): its text, undefined when there is none. */
async function regionText(p: Page, name: RegExp): Promise<string | undefined> {
  const region = p.getByRole('region', { name });
  return (await region.count()) ? visibleText(region) : undefined;
}

/**
 * The text of the Station view's Concurrent jobs card without its Running jobs list, which the card
 * holds: the count, the Automatic or Fixed mark and Offline. An Issue title in the list that holds a
 * word of those is no mark of the card. Undefined when the view draws no such card.
 */
async function countText(p: Page): Promise<string | undefined> {
  const region = p.getByRole('region', { name: /^\s*concurrent jobs\b/i });
  if (!(await region.count())) return undefined;
  const all = await visibleText(region);
  const list = region.getByRole('list', { name: RUNNING_JOBS });
  const inside = (await list.count()) ? await visibleText(list) : '';
  return (inside ? all.replace(inside, ' ') : all).replace(/\s+/g, ' ').trim();
}

/** The accessible name of the Station view's list of running jobs. */
export const RUNNING_JOBS = /^\s*running jobs\s*$/i;

/** The text of the Station view's Last 24 hours card; undefined when it draws none. */
export const readChartText = (p: Page) => regionText(p, /^\s*last 24 hours\b/i);

/** The items of the Station view's Running jobs list, read in one evaluation; with `issueUrl` each also says whether it links to that Issue. */
export async function readRunningItems(p: Page, issueUrl?: string): Promise<RunnerRow[]> {
  const list = p.getByRole('list', { name: RUNNING_JOBS });
  if (!(await list.count())) return [];
  const rows = await readRunnerRows(list.first(), issueUrl);
  // An item nested in another one is part of it.
  return rows.filter((r) => r.within === undefined || r.within < 0);
}

/** What the Station view shows now of its count and its running jobs; the part dashboard-updates polls. */
export async function readStationNow(p: Page): Promise<StationRead> {
  const count = await countText(p);
  return { ...(count === undefined ? {} : { count }), running: await readRunningItems(p) };
}

/** The memory meter of the Station view (Memory budget, or Host memory without a budget); undefined when there is none. */
async function readMeter(p: Page): Promise<MeterRead | undefined> {
  const meter = p.getByRole('meter', { name: /^\s*(memory budget|host memory)\s*$/i });
  if (!(await meter.count())) return undefined;
  return meter.first().evaluate(
    inPage((el, _a: unknown, read) => {
      const e = el as unknown as ReadElement;
      return {
        label: e.getAttribute('aria-label') ?? '',
        valueNow: e.getAttribute('aria-valuenow'),
        valueText: e.getAttribute('aria-valuetext'),
        text: `${read.text(e)} ${e.parentElement ? read.text(e.parentElement) : ''}`.trim(),
      };
    }),
    null,
  );
}

/**
 * Reads the Station view once: its text, the section of each of `providers` (undefined when it has
 * none), its Concurrent jobs and Last 24 hours cards, its Running jobs items and its memory meter.
 */
export async function readStationView(p: Page, providers: string[]): Promise<StationViewRead> {
  const sections: StationViewRead['sections'] = {};
  for (const name of providers) sections[name] = await regionText(p, new RegExp(`^\\s*${escapeRe(name)}\\b`, 'i'));
  const [count, chart, meter] = [await countText(p), await readChartText(p), await readMeter(p)];
  return {
    text: await bodyText(p),
    sections,
    ...(count === undefined ? {} : { count }),
    ...(chart === undefined ? {} : { chart }),
    ...(meter === undefined ? {} : { meter }),
    running: await readRunningItems(p),
  };
}

/** The shown lists of a page, each as the texts of its own items. */
export function readLists(p: Page): Promise<string[][]> {
  return p.locator('ol, ul, [role="list"]').evaluateAll(
    inPage((els, _a: unknown, read) =>
      (els as unknown as ReadElement[]).map((list) =>
        Array.from(list.querySelectorAll('li, [role="listitem"]'))
          .filter((i) => i.parentElement?.closest('ol, ul, [role="list"]') === list)
          .map((i) => read.text(i))
          .filter(Boolean),
      ),
    ),
  );
}

/** The `title` and `aria-label` texts inside `scope`, each on its own, so two labels are never read as one. */
export async function labelTexts(scope: Locator): Promise<string[]> {
  const labels = await scope
    .locator('[title], [aria-label]')
    .evaluateAll((els) => els.flatMap((e) => [e.getAttribute('title') ?? '', e.getAttribute('aria-label') ?? '']));
  return [...new Set(labels.map((l) => l.trim()).filter(Boolean))];
}

/** The minimal DOM the Issue selector engine reads; the project has no DOM typings. */
interface EngineNode {
  nodeType: number;
  nodeName: string;
  data?: string;
  childNodes: ArrayLike<EngineNode>;
}
interface EngineElement extends EngineNode {
  href?: string;
  parentElement: EngineElement | null;
  matches(s: string): boolean;
  closest(s: string): EngineElement | null;
  querySelectorAll(s: string): ArrayLike<EngineElement>;
}

/**
 * The Issue selector engine (`nibfin_issue="<title>"`), evaluated in the page. It must stay
 * self-contained: Playwright sends its source text, so it cannot use imports or outer names.
 *
 * - A candidate is a list item, article or row; an Issue link is an `a[href]` to
 *   `https://github.com/<owner>/<repo>/issues/<n>`; a link's owner is its nearest candidate.
 * - An Issue element is a candidate that owns an Issue link; it is top-level when no Issue
 *   element inside the scope root contains it. Its own text leaves out nested Issue elements.
 * - The match is the top-level Issue element whose own text contains the title (whitespace
 *   collapsed, case-insensitive); among several, the one owning the fewest distinct Issue
 *   URLs, then the first. Without one, the last candidate outside every Issue element whose
 *   own text contains the title; otherwise nothing.
 */
export function issueEngine() {
  const SEL = 'li, article, [role="listitem"], [role="row"], [role="article"]';
  const ISSUE = /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/issues\/\d+(?=$|[?#])/;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const titleOf = (body: string) => {
    try {
      const v: unknown = JSON.parse(body);
      return typeof v === 'string' ? v : body;
    } catch {
      return body;
    }
  };
  const queryAll = (root: EngineElement, body: string): EngineElement[] => {
    const title = norm(titleOf(body));
    if (!title) return [];
    const candidates = Array.from(root.querySelectorAll(SEL));
    const owned = new Map<EngineElement, Set<string>>();
    for (const a of Array.from(root.querySelectorAll('a[href]'))) {
      const m = ISSUE.exec(a.href ?? '');
      const owner = m ? a.closest(SEL) : null;
      if (!m || !owner || !candidates.includes(owner)) continue;
      const urls = owned.get(owner) ?? new Set<string>();
      urls.add(m[0]);
      owned.set(owner, urls);
    }
    /** The nearest Issue element strictly above `el`, inside the scope root. */
    const issueAncestor = (el: EngineElement): EngineElement | undefined => {
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (owned.has(p)) return p;
      return undefined;
    };
    const ownText = (el: EngineElement): string => {
      let out = '';
      const walk = (n: EngineNode) => {
        for (const c of Array.from(n.childNodes)) {
          if (c.nodeType === 3) out += c.data ?? '';
          else if (c.nodeType === 1 && !SKIP.has(c.nodeName.toUpperCase()) && !owned.has(c as EngineElement)) walk(c);
        }
      };
      walk(el);
      return norm(out);
    };
    const top = candidates.filter((el) => owned.has(el) && !issueAncestor(el) && ownText(el).includes(title));
    if (top.length) {
      let best = top[0] as EngineElement;
      for (const el of top) if ((owned.get(el)?.size ?? 0) < (owned.get(best)?.size ?? 0)) best = el;
      return [best];
    }
    const plain = candidates.filter((el) => !owned.has(el) && !issueAncestor(el) && ownText(el).includes(title));
    const last = plain[plain.length - 1];
    return last ? [last] : [];
  };
  return {
    query: (root: EngineElement, body: string) => queryAll(root, body)[0] ?? null,
    queryAll,
  };
}

let issueEngineRegistered: Promise<void> | undefined;

/**
 * Registers the Issue selector engine once per process; later calls share the first
 * registration. Call it before creating the browser context that uses `issueElement`.
 */
export function registerIssueEngine(): Promise<void> {
  issueEngineRegistered ??= selectors
    .register('nibfin_issue', issueEngine, { contentScript: true })
    .catch((error: unknown) => {
      issueEngineRegistered = undefined;
      throw error;
    });
  return issueEngineRegistered;
}

/**
 * The Issue's own element: the list item, article or row that holds its Issue link and its
 * title and is not nested inside another Issue's element, so a "Waiting on" entry naming the
 * Issue is never returned (see `issueEngine`). Matches nothing when the Issue is not shown.
 * Needs `registerIssueEngine`, which `openPage` awaits.
 */
export function issueElement(scope: Page | Locator, title: string): Locator {
  return scope.locator(`nibfin_issue=${JSON.stringify(title)}`);
}

/** A pause or resume control's accessible name (Proposal R9.19). */
export const PAUSE_RESUME = /^(pause|resume)\b/i;

/** What `readRepoIssues` saw of a repository's open Issues in the repo view. */
export interface RepoIssuesRead {
  /** The expected Issues whose own element is drawn, each with that element. */
  drawn: { title: string; el: Locator }[];
  /** The pause/resume controls inside the drawn Issues' elements; may match several. */
  toggles: Locator;
  /** The buttons of the first drawn elements, read only when no control was found. */
  reads: IssueRead[];
  /** How many drawn elements were not read for their buttons. */
  unread: number;
  /** How many collapsed Issue groups were opened to draw their Issues. */
  groupsOpened: number;
  /** How many collapsed Issue rows were opened to draw their full items with their controls. */
  rowsOpened: number;
}

/**
 * The accessible name of a disclosure that holds a group of Issues: it ends in their count, such
 * as "Not started · 35 Issues". A long list of Issues without dependencies starts with such
 * groups collapsed, and a closed group does not draw its Issues at all.
 */
export const ISSUE_GROUP = /\b\d+\s+Issues?\s*$/i;
/** Most collapsed Issue groups one read opens; a repository's groups are a handful of stages. */
const GROUPS_OPEN_MAX = 12;
/** How often the draw wait looks for an expected Issue or a collapsed Issue group. */
const DRAW_POLL_MS = 250;
/** Longest part of the toggle wait, at most a quarter of it, that runs before collapsed Issue rows are opened. */
const TOGGLE_FIRST_MS = 2_000;

/** `s` as a regular expression matching it literally, case-insensitive. */
const literal = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

/** The time left until `end`, at least 1 ms, because a Playwright timeout of 0 means no timeout. */
const left = (end: number) => Math.max(1, end - Date.now());

/** Clicks `l` within the short read bound and says whether the click happened; never throws. */
const clicked = (l: Locator) =>
  l.click({ timeout: SHOWN_READ_MS }).then(
    () => true,
    () => false,
  );

/**
 * Waits up to `drawMs` for any of the Issues titled `titles` to be drawn as its own element,
 * then up to `toggleMs` for a pause or resume control inside those elements (a control may draw
 * after its card). Every wait targets the first match, because Playwright's waits are strict and
 * would otherwise fail as soon as two elements matched.
 *
 * A long list draws its Issues in collapsed disclosures: a group per stage (see {@link ISSUE_GROUP})
 * that draws nothing while closed, and in it a compact row per Issue that draws the full item,
 * with its controls, only when opened. So the draw wait also ends when a collapsed Issue group is
 * shown; each one is then clicked open (at most 12) and the rest of `drawMs` waits for the Issues.
 * When no control is found in the first part of `toggleMs`, the collapsed disclosure inside each
 * of the first `maxRead` drawn elements whose name holds that Issue's title is clicked open, and
 * the rest of `toggleMs` waits for a control. Only these UI disclosures are clicked; a click that
 * fails counts as not opened.
 *
 * When no control is found, the buttons of at most `maxRead` drawn elements are read, with their
 * disabled state, so the caller can name them. Never throws, so the caller always reaches its own
 * named failure.
 */
export async function readRepoIssues(
  page: Page,
  titles: string[],
  opts: { drawMs: number; toggleMs: number; maxRead: number },
): Promise<RepoIssuesRead> {
  const each = titles.map((t) => issueElement(page, t));
  const union = each.reduce((a, b) => a.or(b));
  const toggles = union.getByRole('button', { name: PAUSE_RESUME });
  const groups = issueGroups(page);
  const none = { toggles, reads: [], unread: 0 };

  const drawEnd = Date.now() + opts.drawMs;
  const shown = await until(
    async () => ({ issues: await counted(union), groups: await counted(groups) }),
    (x) => x.issues > 0 || x.groups > 0,
    opts.drawMs,
    DRAW_POLL_MS,
  );
  const groupsOpened = shown.groups > 0 ? await openIssueGroups(page) : 0;
  if (!(await reaches(union.first(), 'attached', left(drawEnd))))
    return { drawn: [], ...none, groupsOpened, rowsOpened: 0 };

  const drawnNow = async () => {
    const drawn: RepoIssuesRead['drawn'] = [];
    for (const [i, el] of each.entries())
      if ((await counted(el)) > 0) drawn.push({ title: titles[i] as string, el: el.first() });
    return drawn;
  };
  const toggleEnd = Date.now() + opts.toggleMs;
  let found = await reaches(toggles.first(), 'attached', Math.max(1, Math.min(TOGGLE_FIRST_MS, opts.toggleMs / 4)));
  let drawn = await drawnNow();
  let rowsOpened = 0;
  if (!found) {
    for (const d of drawn.slice(0, opts.maxRead)) {
      const row = collapsedRow(d.el, d.title);
      if ((await counted(row)) > 0 && (await clicked(row.first()))) rowsOpened++;
    }
    found = await reaches(toggles.first(), 'attached', left(toggleEnd));
    if (rowsOpened) drawn = await drawnNow();
  }
  if (found) return { drawn, ...none, groupsOpened, rowsOpened };
  const reads: IssueRead[] = [];
  for (const d of drawn.slice(0, opts.maxRead))
    reads.push({
      title: d.title,
      buttons: await d.el.ariaSnapshot({ timeout: SHOWN_READ_MS }).then(buttonsFromAriaSnapshot, () => undefined),
    });
  return { drawn, toggles, reads, unread: drawn.length - reads.length, groupsOpened, rowsOpened };
}

/** How many elements `l` matches, read within the short read bound; 0 when unreadable. */
const counted = async (l: Locator) => (await bounded(l.count(), SHOWN_READ_MS)) ?? 0;

/** The collapsed Issue groups of the page (see {@link ISSUE_GROUP}). */
const issueGroups = (page: Page) => page.getByRole('button', { expanded: false, name: ISSUE_GROUP });

/**
 * Clicks open the page's collapsed Issue groups, at most 12, and returns how many opened. Only
 * these UI disclosures are clicked; a click that fails counts as not opened. Never throws.
 */
export async function openIssueGroups(page: Page): Promise<number> {
  const groups = issueGroups(page);
  const n = Math.min(await counted(groups), GROUPS_OPEN_MAX);
  let opened = 0;
  // An opened group no longer matches, so the next collapsed one is always the first.
  for (let i = 0; i < n; i++) if (await clicked(groups.first())) opened++;
  return opened;
}

/** The collapsed compact row inside an Issue's element: the closed disclosure named by its title. */
export const collapsedRow = (el: Locator, title: string) =>
  el.getByRole('button', { expanded: false, name: literal(title) });

/** How `openIssue` found an Issue's element and what it did to open it. */
export interface IssueOpening {
  /** Whether the Issue's own element is drawn. */
  drawn: boolean;
  /** Whether the element was a collapsed compact row. */
  collapsed: boolean;
  /** Whether opening the row was tried and worked. */
  opened: RowOpening;
  /** How many collapsed Issue groups were clicked open to draw the element; 0 when none were. */
  groupsOpened: number;
}

/**
 * Makes an Issue's element draw its controls, the way `readRepoIssues` does: when the element is
 * not drawn, opens the collapsed Issue groups and waits up to `ms` for it; when it is a collapsed
 * compact row, clicks that row open. An element already drawn and not collapsed is left as it is,
 * with nothing clicked and no wait. Only UI disclosures are clicked. Never throws.
 */
export async function openIssue(page: Page, title: string, ms: number): Promise<IssueOpening> {
  const el = issueElement(page, title).first();
  let drawn = (await counted(el)) > 0;
  let groupsOpened = 0;
  if (!drawn) {
    groupsOpened = await openIssueGroups(page);
    drawn = await reaches(el, 'attached', ms);
  }
  if (!drawn) return { drawn, collapsed: false, opened: 'not tried', groupsOpened };
  const row = collapsedRow(el, title);
  const collapsed = (await counted(row)) > 0;
  if (!collapsed) return { drawn, collapsed, opened: 'not tried', groupsOpened };
  return { drawn, collapsed, opened: (await clicked(row.first())) ? 'opened' : 'click failed', groupsOpened };
}

/** Bound on one `elementRead`, so a vanished page returns an absent read instead of hanging. */
const ELEMENT_READ_MS = 5_000;

/**
 * One read of an Issue's own element: its visible text and the visible text of each link in it.
 * An element that is absent or cannot be read within 5 s reads as not present. Never throws.
 */
export async function elementRead(page: Page, title: string): Promise<ElementRead> {
  const el = issueElement(page, title).first();
  const read = async (): Promise<ElementRead | undefined> => {
    if (!(await el.count())) return undefined;
    const [text, linkTexts] = await Promise.all([visibleText(el), visibleTexts(el.locator('a'))]);
    return { present: true, text, linkTexts };
  };
  return (await bounded(read(), ELEMENT_READ_MS)) ?? { present: false, text: '', linkTexts: [] };
}

/** How many link texts, headings and disclosure names `readRepoShown` returns at most. */
const SHOWN_LINKS_MAX = 3;
const SHOWN_PARTS_MAX = 8;
/** Bound on `readRepoShown`'s page read. */
const REPO_SHOWN_READ_MS = 5_000;

/**
 * What the repo view shows of `repo` (OWNER/REPO), for a failure that found none of its expected
 * Issues: the distinct `https://github.com/<repo>/issues/<n>` links (compared case-insensitively)
 * and the texts of up to three of their owners (the nearest list item, article or row, else the
 * link itself); the visible `h1`–`h4` headings; the names of the collapsed disclosures shown
 * (`aria-expanded="false"` buttons), Issue groups (see {@link ISSUE_GROUP}) first; and the texts of the visible `role=status` and
 * `role=alert` elements; and how many distinct list items, articles or rows own an Issue link of any
 * repository (the view's Issue elements). One bounded page read; undefined when the page cannot be read.
 */
export function readRepoShown(page: Page, repo: string): Promise<RepoShown | undefined> {
  return bounded(
    page.locator('body').evaluateAll(
      inPage((bodies, arg: { repo: string; links: number; parts: number; group: string }, read): RepoShown => {
        const SEL = 'li, article, [role="listitem"], [role="row"], [role="article"]';
        const out: RepoShown = { links: 0, linkTexts: [], headings: [], collapsed: [], status: [] };
        const prefix = `https://github.com/${arg.repo}/issues/`.toLowerCase();
        const add = (list: string[], t: string, max: number) => {
          if (t && list.length < max && !list.includes(t)) list.push(t);
        };
        const urls = new Set<string>();
        const elements = new Set<ReadElement>();
        for (const body of bodies as ReadElement[]) {
          for (const a of Array.from(body.querySelectorAll('a[href]'))) {
            const href = ((a as unknown as { href?: string }).href ?? '').toLowerCase();
            const m = /^(https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/issues\/\d+)(?=$|[?#])/.exec(href);
            const owner = m ? a.closest(SEL) : null;
            if (owner) elements.add(owner);
            if (!m || !href.startsWith(prefix) || urls.has(m[1] as string)) continue;
            urls.add(m[1] as string);
            add(out.linkTexts, (owner ? read.text(owner) : '') || read.label(a), arg.links);
          }
          for (const h of Array.from(body.querySelectorAll('h1, h2, h3, h4')))
            if (read.shown(h)) add(out.headings, read.text(h), arg.parts);
          const group = new RegExp(arg.group, 'i');
          const closed = Array.from(body.querySelectorAll('button[aria-expanded="false"], [role="button"][aria-expanded="false"]'))
            .filter((b) => read.shown(b))
            .map((b) => read.label(b));
          for (const t of [...closed.filter((t) => group.test(t)), ...closed.filter((t) => !group.test(t))])
            add(out.collapsed, t, arg.parts);
          for (const st of Array.from(body.querySelectorAll('[role="status"], [role="alert"]')))
            if (read.shown(st)) add(out.status, read.text(st), arg.parts);
        }
        out.links = urls.size;
        out.elements = elements.size;
        return out;
      }),
      { repo, links: SHOWN_LINKS_MAX, parts: SHOWN_PARTS_MAX, group: ISSUE_GROUP.source },
    ),
    REPO_SHOWN_READ_MS,
  );
}

/** The stage the track marks current: aria-current, or "stage: X" text. */
export async function currentStage(el: Locator): Promise<string | undefined> {
  const marked = el.locator('[aria-current="step"], [aria-current="true"], [aria-current="page"]');
  if (await marked.count())
    return (
      (await visibleText(marked.first())) || ((await marked.first().getAttribute('aria-label')) ?? undefined)
    );
  const m = /\b(?:stage|current)\W+(shape|deliver|done)\b/i.exec(await visibleText(el));
  return m?.[1];
}

const MARKER_WAIT_MS = 20_000;
const MARKER_POLL_MS = 500;

/**
 * The visible text of each element in the header (or in `main` when there is no header)
 * that holds a non-empty text node of its own, and the scope's whole visible text.
 * Containers without their own text are skipped, so a badge and the Refresh button never merge.
 */
export async function headerTexts(page: Page): Promise<{ texts: string[]; text: string }> {
  const header = page.locator('header, [role="banner"]');
  const scope = (await header.count()) ? header : page.locator('main');
  return scope.evaluateAll(
    inPage((roots, _arg: unknown, read) => {
      const rs = roots as ReadElement[];
      const texts: string[] = [];
      for (const r of rs) {
        for (const e of [r, ...Array.from(r.querySelectorAll('*'))])
          if (read.shown(e) && read.ownText(e)) texts.push(read.text(e));
      }
      return {
        texts,
        text: rs
          .filter((r) => read.shown(r))
          .map((r) => read.text(r))
          .filter((t) => t !== '')
          .join(' '),
      };
    }),
  );
}

/** Longest wait for a view's first read to finish; the harness's bound for the Dashboard to start. */
const FIRST_READ_WAIT_MS = 90_000;

/**
 * The current view header's update marker (Proposal R9.8): `live` for an exact `Live`;
 * `manual` for `Updates on Refresh`, `Live updates off` or other manual wording.
 * First waits up to 90 s while the view visibly has not finished its first read ("No data
 * yet", or a header showing only "Refreshing…"); R9.8 sets no time limit, so that wait
 * failing throws a first-read error quoting the page text, not an R9.8 failure. Once loaded,
 * waits up to 20 s for the marker and throws `R9.8: …`, quoting the header text, when
 * neither or both are shown.
 */
export async function readUpdateMarker(page: Page): Promise<'live' | 'manual'> {
  const read = async () => {
    const r = await headerTexts(page).catch(() => ({ texts: [] as string[], text: '' }));
    const body = await bodyText(page);
    return { ...r, body, kind: updateMarkerState(r.texts, body) };
  };
  const firstRead = (body: string) =>
    new Error(
      `the Dashboard view's first read did not finish within ${FIRST_READ_WAIT_MS / 1000} s; the view still shows no loaded data: "${body.slice(0, 300)}"`,
    );
  const loaded = await until(read, (x) => x.kind !== 'loading', FIRST_READ_WAIT_MS, MARKER_POLL_MS);
  if (loaded.kind === 'loading') throw firstRead(loaded.body);
  const r = await until(read, (x) => x.kind === 'live' || x.kind === 'manual', MARKER_WAIT_MS, MARKER_POLL_MS);
  if (r.kind === 'live' || r.kind === 'manual') return r.kind;
  if (r.kind === 'loading') throw firstRead(r.body);
  throw new Error(
    `R9.8: expected the view header to show exactly one of Live or manual refresh within ${MARKER_WAIT_MS / 1000} s; observed ${r.kind}: "${r.text.slice(0, 300)}"`,
  );
}

/**
 * Waits up to `ms` for `l` to reach `state` and says whether it did. Never throws, so the
 * caller's own check reads the page and names what it shows when the wait runs out.
 */
export function reaches(
  l: Locator,
  state: 'attached' | 'detached' | 'visible' | 'hidden',
  ms: number,
): Promise<boolean> {
  return l.waitFor({ state, timeout: ms }).then(
    () => true,
    () => false,
  );
}

/**
 * Waits up to `ms` for the page to show `expectedHex` (an image digest's leading hex) and then
 * reads the page text, so an image section drawn after a load is judged once it is drawn. The
 * wait never throws; with no hex to look for, the page is read at once.
 */
export async function repoImageRead(page: Page, expectedHex: string | undefined, ms: number): Promise<string> {
  if (expectedHex) await reaches(page.getByText(expectedHex).first(), 'visible', ms);
  return bodyText(page);
}

/** The open dialog, after it appears. */
export async function dialog(page: Page): Promise<Locator> {
  const d = page.getByRole('dialog').or(page.getByRole('alertdialog')).last();
  await d.waitFor({ state: 'visible', timeout: 15_000 });
  return d;
}

export async function closeDialog(page: Page): Promise<void> {
  const d = page.getByRole('dialog').or(page.getByRole('alertdialog')).last();
  if (!(await d.isVisible().catch(() => false))) return;
  const close = d.getByRole('button', { name: /^(close|cancel|done|dismiss)$/i });
  if (await close.count()) await close.first().click();
  else await page.keyboard.press('Escape');
  await d.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
}

/**
 * A dialog's form fields by role and accessible name, each with its element's required
 * flag (`required` or `aria-required`) and its options: a select's options, nested options
 * or radios, or the listbox a combobox opens. A required mark in the name, such as
 * "(required)", is read by `fieldProblems`, not here.
 */
export async function dialogFields(d: Locator): Promise<FormField[]> {
  const fields = fieldsFromAriaSnapshot(await d.ariaSnapshot());
  for (const f of fields) {
    const el = d.getByRole(f.role as Parameters<Locator['getByRole']>[0], { name: f.name, exact: true }).first();
    if (!(await el.count())) continue;
    const info = await el.evaluate(
      inPage((e, _arg: unknown, read) => {
        const x = e as ReadElement & { required?: boolean };
        const opts =
          x.tagName.toLowerCase() === 'select' ? Array.from(x.querySelectorAll('option'), (o) => read.text(o)) : [];
        return { required: x.required === true || x.getAttribute('aria-required') === 'true', options: opts };
      }),
    );
    f.required = info.required;
    if (info.options.length) f.options = info.options;
    if (!f.options && f.role === 'combobox') {
      await el.click();
      const listed = await visibleTexts(d.page().getByRole('option'));
      await d.page().keyboard.press('Escape');
      if (listed.length) f.options = listed;
    }
  }
  return fields;
}

/** First button in `scope` whose name matches, or undefined. */
export async function button(scope: Page | Locator, name: RegExp): Promise<Locator | undefined> {
  const b = scope.getByRole('button', { name });
  return (await b.count()) ? b.first() : undefined;
}

/** How long `mustButton` waits for its button; the page's default action timeout (see `openPage`). */
const BUTTON_WAIT_MS = 15_000;
/** Bound on reading the buttons shown for a failure message, so a vanished scope adds little. */
const SHOWN_READ_MS = 2_000;

/**
 * First button in `scope` whose name matches, waiting up to 15 s for one to appear.
 * When none appears, throws `<rule>: expected a <name> button in <where>; observed none`
 * followed by the buttons the scope shows.
 */
export async function mustButton(scope: Page | Locator, name: RegExp, rule: string, where: string): Promise<Locator> {
  const r = await findButton(scope, name);
  if ('found' in r) return r.found;
  throw new Error(missingButtonMessage(rule, name, where, r.shown));
}

/**
 * Waits up to 15 s for a button in `scope` whose name matches. Returns it, or the names of
 * the buttons the scope shows (undefined when they cannot be read) when none appears.
 */
export async function findButton(
  scope: Page | Locator,
  name: RegExp,
): Promise<{ found: Locator } | { shown: string[] | undefined }> {
  const b = scope.getByRole('button', { name }).first();
  if (await reaches(b, 'attached', BUTTON_WAIT_MS)) return { found: b };
  const root = 'goto' in scope ? scope.locator('body') : scope;
  const shown = await root.ariaSnapshot({ timeout: SHOWN_READ_MS }).then(buttonNamesFromAriaSnapshot, () => undefined);
  return { shown };
}

/** The `where` of a repo-view lookup, naming the repository selected. */
export const repoViewOf = (repo: string) => `the repo view of ${repo}`;

/**
 * `mustButton` in the repo view of `repo`. When the button does not appear, the failure also
 * names the repository the view shows as open (or that none could be read) and whether the
 * view marks it as not using Nibfin, before the buttons shown. A view still on another
 * repository is thereby told apart from one that misreads `repo`.
 */
export async function mustRepoButton(page: Page, name: RegExp, rule: string, repo: string): Promise<Locator> {
  const r = await findButton(page, name);
  if ('found' in r) return r.found;
  const open = await openRepo(page);
  const notInNibfin = notInNibfinMarker([...(r.shown ?? []), (await bounded(bodyText(page), OPEN_READ_MS)) ?? '']);
  throw new Error(missingButtonMessage(rule, name, repoViewOf(repo), r.shown, { open, notInNibfin }));
}

/** Bound on each read of the open repository, so a vanished page returns nothing instead of hanging. */
const OPEN_READ_MS = 2_000;
const OWNER_REPO = /(?:[\w.-]+\/)?[\w.-]+\/[\w.-]+/;

/** `p`'s value, or undefined when it rejects or has not settled within `ms`. */
export function bounded<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([p.catch(() => undefined), timeout]).finally(() => clearTimeout(timer));
}

/**
 * The repository the repo view shows as open, or undefined when none can be read. Tried in
 * order: the collapsed picker's `Repository OWNER/REPO` text; the first OWNER/REPO in the label
 * of a pressed or selected button or option (the expanded picker marks the open entry), read as
 * an entry label (see `Entry`) so the entry's badges never join the name;
 * the selected option of the picker's repository list.
 */
export async function openRepo(page: Page): Promise<string | undefined> {
  const fromText = openRepoFromText((await bounded(bodyText(page), OPEN_READ_MS)) ?? '');
  if (fromText) return fromText;
  const marked = await entryLabels(
    page.locator('button[aria-pressed="true"], [role="option"][aria-selected="true"], [role="button"][aria-pressed="true"]'),
  );
  for (const { label } of marked ?? []) {
    const m = OWNER_REPO.exec(label);
    if (m) return m[0];
  }
  const list = (repoBoxes(page)[0] as Locator).first();
  const selected = await bounded(
    (async () =>
      (await list.count())
        ? list.evaluate(
            inPage((el, _arg: unknown, read) => {
              const x = el as ReadElement & { selectedOptions?: ArrayLike<ReadElement> };
              const option = x.tagName.toLowerCase() === 'select' ? x.selectedOptions?.[0] : undefined;
              return option ? read.text(option) : '';
            }),
          )
        : '')(),
    OPEN_READ_MS,
  );
  return selected ? OWNER_REPO.exec(selected)?.[0] : undefined;
}

/** Wait for the repository box after expanding a collapsed picker. */
const PICKER_OPEN_MS = 5_000;

/**
 * A name for repositories: "Repository", "Open another repository", "Search repositories" or the
 * OWNER/REPO placeholder. Whole words, so "Report…" or "Search Issues" does not match.
 */
const REPO_NAME = /\b(repo|repos|repository|repositories|owner)\b/i;

/**
 * The kinds of repository box, in the order they are preferred, each scoped to the picker: a box
 * named for repositories, or any box inside a form, region or group named for repositories. An
 * unrelated filter elsewhere in the repo view, such as the dependency graph's "Search Issues"
 * box, must never receive the repository: typing into it opens nothing.
 */
const repoBoxes = (page: Page): Locator[] => {
  const scope = page
    .getByRole('form', { name: REPO_NAME })
    .or(page.getByRole('region', { name: REPO_NAME }))
    .or(page.getByRole('group', { name: REPO_NAME }));
  return (['combobox', 'textbox', 'searchbox'] as const).map((kind) =>
    page.getByRole(kind, { name: REPO_NAME }).or(scope.getByRole(kind)),
  );
};

/**
 * The repository picker's box: a list or combobox first, then a textbox (the hand-entry
 * OWNER/REPO box), then a searchbox, all scoped to the picker as `repoBoxes` describes. The
 * order matters when the picker's search filter and the hand-entry box are both shown: typing
 * into the filter opens nothing.
 */
async function repoBox(page: Page): Promise<Locator | undefined> {
  for (const box of repoBoxes(page)) if (await box.count()) return box.first();
  return undefined;
}

/**
 * Expands a repository picker collapsed to the open repository by clicking its Change button,
 * when one is shown. Without `ready`, it then waits up to `PICKER_OPEN_MS` for a repository box
 * (see `repoBoxes`) to appear; with `ready`, it polls `ready` for as long instead, so a reader
 * waiting for the picker's list entries neither reads before they appear nor waits the whole
 * time on a picker that shows its list but no box. Neither wait fails on a timeout: the caller
 * judges what the picker shows. `clicked` says whether a Change button was there; `boxShown`,
 * whether a repository box is visible at the end.
 */
async function expandPicker(
  page: Page,
  ready?: () => Promise<boolean>,
): Promise<{ clicked: boolean; boxShown: boolean }> {
  const change = page.getByRole('button', { name: /^change\b/i });
  const clicked = (await change.count()) > 0;
  const [list, entry, search] = repoBoxes(page) as [Locator, Locator, Locator];
  const box = list.or(entry).or(search).first();
  if (clicked) {
    await change.first().click();
    if (ready) await until(ready, (shown) => shown, PICKER_OPEN_MS, OPEN_POLL_MS);
    else await box.waitFor({ state: 'visible', timeout: PICKER_OPEN_MS }).catch(() => {});
  }
  return { clicked, boxShown: (await bounded(box.isVisible(), OPEN_READ_MS)) ?? false };
}

/**
 * Selects or types a repository in the repo view. A picker collapsed to the open repository
 * is expanded through its Change button first, before any box is taken, so another
 * repository, or one not using Nibfin yet (R9.16), can be typed as OWNER/REPO. When the
 * expanded picker shows no repository box, this fails naming the repository rather than
 * typing it anywhere else, so the caller reports that cause and not a later missing button.
 *
 * With `confirm` (the default) it then waits up to `waitMs` until the view shows `repo` as
 * the open repository (see `openRepo`); a repository already open returns at once. When the
 * view does not, it fails naming `repo` and the repository the view shows, or that none could
 * be read, so a view still on the previous repository is reported as such. `confirm: false`
 * only selects, for a repository whose read is expected to fail.
 */
export async function selectRepo(
  page: Page,
  repo: string,
  { waitMs = 15_000, confirm = true }: { waitMs?: number; confirm?: boolean } = {},
): Promise<void> {
  const { clicked: expanded } = await expandPicker(page);
  const b = await repoBox(page);
  if (!b && expanded)
    throw new Error(`no repository box found for ${repo} in the repo view after expanding the repository picker`);
  if (b) {
    const tag = await b.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'select') {
      const ok = await b.selectOption({ label: repo }).then(
        () => true,
        () => false,
      );
      if (!ok) throw new Error(`the repository list does not offer ${repo}`);
    } else {
      await b.click();
      // The list may draw a moment after the click; a short wait keeps it from being skipped.
      const option = page.getByRole('option', { name: new RegExp(`^\\s*${escapeRe(repo)}\\s*$`, 'i') }).first();
      if (await reaches(option, 'visible', OPTION_WAIT_MS)) await option.click();
      else {
        await b.fill(repo);
        await b.press('Enter');
      }
    }
  } else {
    const link = page
      .getByRole('link', { name: new RegExp(escapeRe(repo), 'i') })
      .or(page.getByRole('button', { name: new RegExp(escapeRe(repo), 'i') }));
    if (!(await link.count())) throw new Error(`no repository picker and no entry for ${repo} in the repo view`);
    await link.first().click();
  }
  if (!confirm) return;
  const shown = await until(
    () => openRepo(page),
    (s) => s !== undefined && sameRepo(s, repo),
    waitMs,
    OPEN_POLL_MS,
  );
  if (shown !== undefined && sameRepo(shown, repo)) return;
  const what = shown === undefined ? 'no open repository could be read' : `it shows ${shown} as the open repository`;
  throw new Error(`the repo view did not open ${repo} within ${waitMs / 1000} s; ${what}`);
}

const OPEN_POLL_MS = 250;
/** How long `selectRepo` waits for the clicked repository box to list the repository. */
const OPTION_WAIT_MS = 3_000;

/**
 * How long `repoOptions` waits after the switch to the repo view for one of the pickers it reads
 * to appear, so a view still drawing is not read as one without a picker.
 */
const REPO_VIEW_MS = 10_000;
/** Bound on reading which view is marked active: up to three view-control lookups. */
const VIEW_READ_MS = 5_000;

/**
 * What the page showed when `repoOptions` found no picker, for the failure message. Each field
 * is undefined when its read failed or did not answer in time. `view` is the view whose control
 * is marked active, or null when none is marked. `dialog` says whether a dialog or alertdialog
 * is visible and its name. `shown` holds the labels of the visible buttons and links, `entries`
 * those of them that name an OWNER/REPO, and `boxes` the labels of the repository boxes shown
 * (see `repoBoxes`).
 */
export interface PageState {
  view?: View | null;
  dialog?: { open: boolean; name?: string };
  shown?: string[];
  entries?: string[];
  boxes?: string[];
}

/**
 * How the repo view offered its repositories, as `repoOptions` read them. `names` are the
 * repositories offered, sorted and distinct. `via` is the kind of picker they were read from:
 * a `select`, a combobox's options, the expanded picker's entries, a picker that was already
 * open (`open`), a listbox or navigation's text, or `none` when no picker was found. `waitMs` is
 * how long `repoOptions` waited for a picker to appear.
 *
 * For the expanded picker, `opened` says whether a repository box or a new button or link
 * appeared after its Change button was clicked and `shown` holds the labels of the buttons and
 * links that appeared. For an already-open picker, `shown` holds the labels read inside it and
 * `boxes` the label of its repository box, if it has one. For both, `controls` holds the labels
 * that submit a form (the hand-entry OWNER/REPO form's own button), which are not entries. For
 * `none`, `page` holds what the page showed instead.
 */
export interface RepoList {
  names: string[];
  via: 'select' | 'combobox' | 'picker' | 'open' | 'listbox' | 'none';
  waitMs?: number;
  opened?: boolean;
  shown?: string[];
  controls?: string[];
  boxes?: string[];
  page?: PageState;
}

/** One label of the page's visible buttons and links: how many carry it and whether one submits a form. */
interface Labelled {
  count: number;
  submit: boolean;
}

/**
 * The labels of the page's visible buttons and links (each read as an entry label, see `Entry`),
 * with how many carry each. Bounded like `openRepo`'s reads, so a vanished page yields no labels
 * instead of hanging. `undefined` when the read failed.
 */
async function snapshotRead(page: Page): Promise<Map<string, Labelled> | undefined> {
  const read = await entryLabels(page.getByRole('button').or(page.getByRole('link')).filter({ visible: true }));
  if (!read) return undefined;
  const out = new Map<string, Labelled>();
  for (const { label, submit } of read) {
    if (!label) continue;
    const seen = out.get(label) ?? { count: 0, submit: false };
    out.set(label, { count: seen.count + 1, submit: seen.submit || submit });
  }
  return out;
}

/** `snapshotRead`, with a failed read giving no labels. */
async function snapshot(page: Page): Promise<Map<string, Labelled>> {
  return (await snapshotRead(page)) ?? new Map();
}

/**
 * The labels carried by more buttons and links in `after` than in `before`: what expanding the
 * picker added. Elements the expansion leaves alone, such as those outside the picker, cancel out.
 */
const newLabels = (before: Map<string, Labelled>, after: Map<string, Labelled>): string[] =>
  [...after].filter(([label, { count }]) => count > (before.get(label)?.count ?? 0)).map(([label]) => label);

/**
 * The bare OWNER/REPO an entry label names, or undefined. URLs are removed first so a link's
 * address is never read as a repository; the first OWNER/REPO inside the label is taken, as
 * `openRepo` reads labels, so extra text such as "(open)" is ignored. An entry's badges (its
 * visibility, role and "Runs here" tags) are separate words in its label (see `Entry`), and an
 * OWNER/REPO never spans whitespace, so the name ends before them. A HOST/ prefix is dropped, so
 * the name compares with the sandboxes and reads as /repos/OWNER/REPO.
 */
function repoName(label: string): string | undefined {
  const m = OWNER_REPO.exec(label.replace(/\S*:\/\/\S*/g, ' '));
  return m ? m[0].split('/').slice(-2).join('/') : undefined;
}

/**
 * A visible entry's label and whether it submits a form. The label is the entry's aria-label when
 * that is non-empty, otherwise the text it shows (see `pageReader`): a space goes at every
 * element's start and end, so text in separate elements never runs together, while a name drawn
 * as several text nodes (such as `{owner}/{repo}`) stays whole. The Dashboard puts no whitespace
 * between an entry's name and its badge elements, which a raw text read joins as
 * `o/sandboxpublicadminRuns here`; the label reads `o/sandbox public admin Runs here`. The label
 * is the whole text the entry shows, badges included, so failure messages can quote it.
 */
interface Entry {
  label: string;
  submit: boolean;
}

/** Each element of `entries` read as an `Entry`, bounded like `openRepo`'s reads; undefined when the read failed. */
async function entryLabels(entries: Locator): Promise<Entry[] | undefined> {
  return bounded(
    entries.evaluateAll(
      inPage((els, _arg: unknown, read) =>
        (els as EntryElement[]).map((el) => ({ label: read.label(el), submit: el.type === 'submit' && !!el.form })),
      ),
    ),
    OPEN_READ_MS,
  );
}

/** The minimal DOM the entry reads use beyond the reader's; the project has no DOM typings. */
interface EntryElement extends ReadElement {
  type?: string;
  form?: unknown;
  parentElement: EntryElement | null;
  closest(s: string): EntryElement | null;
  querySelectorAll(s: string): ArrayLike<EntryElement>;
}

/** What a picker entry can be: a button, a link or an option. */
const ENTRY = 'button, a, [role="button"], [role="link"], [role="option"]';
/** What a list of entries can be. */
const LIST = 'ul, ol, [role="list"], [role="listbox"]';

/**
 * The visible entries inside each list on the page (see `LIST`, `ENTRY`), one array per list,
 * with lists that hold no visible entry left out; undefined when the read failed.
 */
async function listEntries(page: Page): Promise<Entry[][] | undefined> {
  return bounded(
    page.locator(LIST).evaluateAll(
      inPage((lists, entry: string, read) =>
        (lists as EntryElement[])
          .map((list) =>
            Array.from(list.querySelectorAll(entry))
              .filter((el) => read.shown(el))
              .map((el) => ({ label: read.label(el), submit: el.type === 'submit' && !!el.form }))
              .filter((e) => e.label !== ''),
          )
          .filter((entries) => entries.length > 0),
      ),
      ENTRY,
    ),
    OPEN_READ_MS,
  );
}

/** The entries of the lists that hold at least one entry naming an OWNER/REPO. */
const repoListEntries = (lists: Entry[][] | undefined): Entry[] =>
  (lists ?? []).filter((l) => l.some((e) => repoName(e.label) !== undefined)).flat();

/** `activeView`, bounded: null when no view is marked active, undefined when the read failed. */
const readView = (page: Page): Promise<View | null | undefined> =>
  bounded(
    activeView(page).then((v) => v ?? null),
    VIEW_READ_MS,
  );

// ---- Entry view (Proposal R9.18) ---------------------------------------------------------

/** One read of the active view: `at` is ms since page open; null = none marked, undefined = unreadable. */
export interface EntryViewSample {
  at: number;
  view: View | null | undefined;
}

/** Whether the last two reads both mark `expected`: the view was marked and stayed on the next read. */
export function entryViewSettled(samples: EntryViewSample[], expected: View): boolean {
  return samples.length >= 2 && samples.slice(-2).every((s) => s.view === expected);
}

const viewName = (v: View | null | undefined) => (v === null ? 'none marked' : v === undefined ? 'unreadable' : v);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The reads as changes in order, consecutive repeats collapsed, each with when it was first seen. */
function viewsSeen(samples: EntryViewSample[]): string {
  const changes = samples.filter((s, i) => i === 0 || s.view !== samples[i - 1]?.view);
  return changes.length ? changes.map((s) => `${viewName(s.view)} at ${secs(s.at)}`).join(', ') : 'no read';
}

/**
 * The failure text for an entry-view wait that did not settle on `expected`: whether the view
 * was never marked or did not stay, the views seen in order with times since page open, the
 * view at the deadline, the guide steps the page shows (undefined lists: unread), nibfin-host as
 * `status` reported it before the page was opened, and an excerpt of the page text.
 */
export function describeEntryView(
  expected: View,
  samples: EntryViewSample[],
  deadlineMs: number,
  state: { text: string | undefined; lists: string[][] | undefined; status: string },
): string {
  const first = samples.find((s) => s.view === expected);
  const verdict = first
    ? `showed the ${expected} view (first at ${secs(first.at)}) but did not stay on it`
    : `never marked the ${expected} view`;
  const last = samples.at(-1);
  const atDeadline = `at the ${Math.round(deadlineMs / 1000)} s deadline: ${last ? viewName(last.view) : 'no read'}`;
  const { text, lists, status } = state;
  const guide = `guide steps shown: ${lists ? guideText(guideSteps(lists)) : 'unread'}`;
  const excerpt = text ? `page text: ${JSON.stringify(text.slice(0, 300))}` : 'page text: unread';
  return `${verdict}; views seen: ${viewsSeen(samples)}; ${atDeadline}; ${guide}; status before the page opened: ${status}; ${excerpt}`;
}

/**
 * Waits up to `timeoutMs` for the view the Dashboard opens on to be `expected` on two
 * consecutive reads, without clicking or navigating, since R9.18 is about the view the
 * Dashboard settles on by itself. Each read is bounded, so a hung page ends the wait at most
 * one bounded read past the deadline. `openedAt` is the `Date.now()` taken just before the
 * page was opened; `status` is the nibfin-host text (`hostText`) the failure quotes.
 */
export async function waitForEntryView(
  page: Page,
  expected: View,
  opts: { openedAt: number; status: string; timeoutMs?: number; everyMs?: number },
): Promise<{ settled: boolean; observed: string }> {
  const { openedAt, status, timeoutMs = 20_000, everyMs = 500 } = opts;
  const samples: EntryViewSample[] = [];
  await until(
    async () => {
      samples.push({ at: Date.now() - openedAt, view: await readView(page) });
      return samples;
    },
    (s) => entryViewSettled(s, expected),
    timeoutMs,
    everyMs,
  );
  if (entryViewSettled(samples, expected)) return { settled: true, observed: `${expected}; views seen: ${viewsSeen(samples)}` };
  const text = await bounded(bodyText(page), VIEW_READ_MS);
  const lists = await bounded(readLists(page), VIEW_READ_MS);
  return { settled: false, observed: describeEntryView(expected, samples, timeoutMs, { text, lists, status }) };
}

/**
 * Whether the page shows one of the repo view's pickers `repoOptions` reads: a `select` with an
 * option, a combobox, a Change button, a repository box (see `repoBoxes`), or, only while the
 * repo view is marked active, a list holding an entry that names an OWNER/REPO. A listbox or
 * navigation naming a repository does not count, so neither a link elsewhere on the page nor
 * another view's Issue lists end the wait.
 */
async function pickerShown(page: Page): Promise<boolean> {
  const count = (l: Locator) => bounded(l.count(), OPEN_READ_MS).then((n) => (n ?? 0) > 0);
  if (await count(page.locator('select option'))) return true;
  if (await count(page.getByRole('combobox'))) return true;
  if (await count(page.getByRole('button', { name: /^change\b/i }))) return true;
  for (const box of repoBoxes(page)) if (await count(box)) return true;
  if (!repoListEntries(await listEntries(page)).length) return false;
  return (await readView(page)) === 'repo';
}

/**
 * The labels of the repository boxes shown (see `repoBoxes`): each box's aria-label, or else its
 * placeholder, or else its kind; undefined when the read failed.
 */
async function boxLabels(page: Page): Promise<string[] | undefined> {
  const [list, entry, search] = repoBoxes(page) as [Locator, Locator, Locator];
  return bounded(
    list
      .or(entry)
      .or(search)
      .evaluateAll((els) =>
        (els as unknown as EntryElement[]).map(
          (el) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName.toLowerCase()).trim(),
        ),
      ),
    OPEN_READ_MS,
  );
}

/** Whether a dialog or alertdialog is visible, and its name; undefined when the read failed. */
async function readDialog(page: Page): Promise<PageState['dialog']> {
  const d = page.getByRole('dialog').or(page.getByRole('alertdialog')).filter({ visible: true });
  const n = await bounded(d.count(), OPEN_READ_MS);
  if (n === undefined) return undefined;
  if (n === 0) return { open: false };
  const name = await bounded(
    d.last().evaluate(
      inPage((el, _arg: unknown, read) => {
        const x = el as ReadElement;
        const heading = x.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')[0];
        return (x.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim() || (heading ? read.text(heading) : '');
      }),
    ),
    OPEN_READ_MS,
  );
  return name ? { open: true, name } : { open: true };
}

/** What the page shows, for a `none` result (see `PageState`). */
async function pageState(page: Page): Promise<PageState> {
  const view = await readView(page);
  const dialog = await readDialog(page);
  const labels = await snapshotRead(page);
  const shown = labels && [...labels.keys()];
  const entries = shown?.filter((l) => repoName(l) !== undefined);
  const boxes = await boxLabels(page);
  return { view, dialog, shown, entries, boxes };
}

/**
 * The picker container around a repository box: its nearest enclosing section, aside, dialog,
 * fieldset, region, group or dialog role; without one, the box's parent, or the parent of the
 * form holding it, since the hand-entry form holds the box but not the entries. None when that is
 * `main`, `body` or `html`, which would take in the whole view. Fixed once, so a list still
 * drawing cannot widen it and nothing outside the picker is read.
 */
async function pickerContainer(box: Locator): Promise<ElementHandle | undefined> {
  const handle = await bounded(
    box.evaluateHandle((el) => {
      const x = el as unknown as EntryElement;
      const found =
        x.parentElement?.closest('section, aside, dialog, fieldset, [role="region"], [role="group"], [role="dialog"]') ??
        (x.closest('form')?.parentElement ?? x.parentElement);
      return found && !['main', 'body', 'html'].includes(found.tagName.toLowerCase()) ? found : null;
    }),
    OPEN_READ_MS,
  );
  const container = (handle?.asElement() as ElementHandle | null | undefined) ?? undefined;
  if (!container) await handle?.dispose().catch(() => {});
  return container;
}

/** The visible entries inside a fixed picker container (see `ENTRY`); undefined when the read failed. */
async function containerEntries(container: ElementHandle): Promise<Entry[] | undefined> {
  return bounded(
    container.evaluate(
      inPage((root, entry: string, read) =>
        Array.from((root as EntryElement).querySelectorAll(entry))
          .filter((el) => read.shown(el))
          .map((el) => ({ label: read.label(el), submit: el.type === 'submit' && !!el.form }))
          .filter((e) => e.label !== ''),
      ),
      ENTRY,
    ),
    OPEN_READ_MS,
  );
}

/**
 * Reads a repository picker that is already open, with no Change button: either the picker
 * container around its repository box (see `pickerContainer`), waiting up to `PICKER_OPEN_MS`
 * there for an entry naming an OWNER/REPO, or, only while the repo view is marked active, the
 * lists holding such entries. Undefined when neither applies, so a box with nothing around it
 * and entries outside a list or another view are never read as the picker.
 */
async function readOpenPicker(page: Page): Promise<{ entries: Entry[]; boxes: string[] } | undefined> {
  const box = await bounded(repoBox(page), OPEN_READ_MS);
  const container = box && (await pickerContainer(box));
  if (box && container) {
    try {
      // A box's label: its aria-label, or else its placeholder, or else its kind, as `boxLabels` reads it.
      const label = await bounded(
        box.evaluate((el) => {
          const x = el as unknown as EntryElement;
          return (x.getAttribute('aria-label') || x.getAttribute('placeholder') || x.tagName.toLowerCase()).trim();
        }),
        OPEN_READ_MS,
      );
      const entries =
        (await until(
          () => containerEntries(container),
          (es) => (es ?? []).some((e) => repoName(e.label) !== undefined),
          PICKER_OPEN_MS,
          OPEN_POLL_MS,
        )) ?? [];
      return { entries, boxes: label ? [label] : [] };
    } finally {
      await container.dispose().catch(() => {});
    }
  }
  if ((await readView(page)) !== 'repo') return undefined;
  const entries = repoListEntries(await listEntries(page));
  return entries.length ? { entries, boxes: [] } : undefined;
}

/**
 * The repositories the repo view offers for selection (Proposal R9.16). It first waits up to
 * `waitMs` for one of the pickers below to appear (see `pickerShown`), so a view still drawing
 * is not read as one without a picker; the wait never fails on its own.
 *
 * A `select`'s options are read as they are, then a combobox's options as entry labels (see
 * `Entry`), so their badges never join a name. Otherwise a picker collapsed to
 * the open repository is expanded through its Change button (see `expandPicker`) and read from
 * the buttons and links the expansion added, waiting up to `PICKER_OPEN_MS` for the first one
 * naming a repository. The collapsed open-repository label is text and the search and
 * OWNER/REPO boxes are inputs, so none of them counts. Without a Change button, a picker that is
 * already open is read from inside it (see `readOpenPicker`). Either picker is then closed again
 * on the same open repository: Escape, and when no Change button returns, re-selecting the open
 * repository; a failure there is left to the next `selectRepo` to report, so it never hides what
 * the picker listed. Without any of these pickers, the text of a listbox or navigation is read,
 * and failing that the result is `none` with what the page showed (see `PageState`).
 */
export async function repoOptions(
  page: Page,
  { waitMs = REPO_VIEW_MS }: { waitMs?: number } = {},
): Promise<RepoList> {
  const names = new Set<string>();
  const add = (t: string) => {
    for (const m of t.matchAll(/\b[\w.-]+\/[\w.-]+\b/g)) if (!m[0].includes('://')) names.add(m[0]);
  };
  const result = (via: RepoList['via'], extra: Partial<RepoList> = {}): RepoList => ({
    names: [...names].sort(),
    via,
    waitMs,
    ...extra,
  });
  await until(
    () => pickerShown(page).catch(() => false),
    (shown) => shown,
    waitMs,
    OPEN_POLL_MS,
  );
  const select = page.locator('select');
  if (await select.count()) for (const t of await visibleTexts(select.first().locator('option'))) add(t);
  if (names.size) return result('select');
  const combo = page.getByRole('combobox');
  if (await combo.count()) {
    await combo.first().click();
    for (const { label } of (await entryLabels(page.getByRole('option'))) ?? []) add(label);
    await page.keyboard.press('Escape');
  }
  if (names.size) return result('combobox');
  if (await page.getByRole('button', { name: /^change\b/i }).count()) {
    const open = await openRepo(page);
    const before = await snapshot(page);
    const { boxShown } = await expandPicker(page, async () =>
      newLabels(before, await snapshot(page)).some((l) => repoName(l) !== undefined),
    );
    const after = await snapshot(page);
    const shown = newLabels(before, after);
    for (const l of shown) {
      const name = repoName(l);
      if (name) names.add(name);
    }
    const controls = shown.filter((l) => after.get(l)?.submit && !repoName(l));
    await closePicker(page, open);
    return result('picker', { opened: boxShown || shown.length > 0, shown, controls });
  }
  const open = await openRepo(page);
  const picker = await readOpenPicker(page);
  if (picker) {
    for (const { label } of picker.entries) {
      const name = repoName(label);
      if (name) names.add(name);
    }
    const shown = [...new Set(picker.entries.map((e) => e.label))];
    const controls = [...new Set(picker.entries.filter((e) => e.submit && !repoName(e.label)).map((e) => e.label))];
    await closePicker(page, open);
    return result('open', { shown, controls, boxes: picker.boxes });
  }
  for (const t of await visibleTexts(page.getByRole('listbox').or(page.getByRole('navigation')))) add(t);
  if (names.size) return result('listbox');
  return result('none', { page: await pageState(page) });
}

/**
 * Closes an expanded repository picker on `open`, the repository it showed before: Escape, then,
 * when no Change button is shown again, `open` re-selected through `selectRepo`. Errors are
 * swallowed: a picker left open is taken by the next `selectRepo` directly, which reports its own
 * cause if it cannot.
 */
async function closePicker(page: Page, open: string | undefined): Promise<void> {
  try {
    await page.keyboard.press('Escape');
    if (open && !(await page.getByRole('button', { name: /^change\b/i }).count()))
      await selectRepo(page, open, { waitMs: PICKER_OPEN_MS });
  } catch {
    // Left to the next selectRepo, as above.
  }
}

/** Labels quoted in a failure, at most `MAX_QUOTED`, then "…". */
const MAX_QUOTED = 10;
const quoted = (labels: string[]) =>
  labels
    .slice(0, MAX_QUOTED)
    .map((l) => JSON.stringify(l))
    .join(', ') + (labels.length > MAX_QUOTED ? ', …' : '');

/**
 * The observations a `none` result's page state supports, each with its next step, in a fixed
 * order: a dialog open, another view or no view marked active, a repository box with no picker
 * around it, repository entries outside any picker or list, and fields that could not be read.
 * None of them asserts or rules out a Dashboard defect; when none applies, the page is plainly
 * the repo view with no picker, which `describeRepoList` names a gh-nibfin Dashboard defect.
 */
function pageObservations(state: PageState): string[] {
  const out: string[] = [];
  const unread: string[] = [];
  if (state.dialog === undefined) unread.push('whether a dialog is open');
  else if (state.dialog.open)
    out.push(
      `a dialog${state.dialog.name ? ` ${JSON.stringify(state.dialog.name)}` : ''} is open over the view, so the repo view's picker was not checked; next step: find which earlier step left the dialog open and close it before switching views`,
    );
  if (state.view === undefined) unread.push('which view is marked active');
  else if (state.view === null)
    out.push(
      'no view control is marked active, so the harness cannot tell whether the repo view is shown, and list entries are not read as its repositories; next step: check the switch to the repo view and whether the Dashboard marks its active view',
    );
  else if (state.view !== 'repo')
    out.push(
      `the ${state.view} view is marked active, so the repo view was not reached; next step: check the switch to the repo view`,
    );
  if (state.boxes === undefined) unread.push('the repository boxes');
  else if (state.boxes.length)
    out.push(
      `a repository box is shown (${quoted(state.boxes)}) but the harness found no picker container or list of repository entries around it; next step: check how the Dashboard lays out its picker around that box and adapt the harness's picker reading to it`,
    );
  if (state.shown === undefined) unread.push('the visible buttons and links');
  else if (state.entries?.length)
    out.push(
      `buttons or links naming repositories are visible (${quoted(state.entries)}) but not inside a picker or list the harness reads; next step: check how the Dashboard draws those entries and adapt the harness's picker reading to it`,
    );
  if (unread.length)
    out.push(
      `${unread.join(', ')} could not be read; next step: check whether the Dashboard page is still open and answering`,
    );
  return out;
}

/**
 * For an expanded or already-open picker that listed names: its entries (the labels shown, less
 * its controls) as they were shown, when at least one names a repository but shows more than its
 * bare name, such as its badges or a host. A name misread from an entry can then be told apart
 * from a repository the picker does not list. Empty when every entry shows only its name.
 */
function shownEntries(list: RepoList): string {
  const entries = (list.shown ?? []).filter((l) => !(list.controls ?? []).includes(l));
  const more = entries.some((l) => {
    const name = repoName(l);
    return name !== undefined && name !== l;
  });
  return more ? `; its entries showed ${quoted(entries)}` : '';
}

/**
 * What the repo view's repository list showed, for a failed R9.16 check (Proposal R1.14): which
 * picker was read and the repositories it listed, with its entries as shown when they hold more
 * than the names (see `shownEntries`); for the expanded or already-open picker,
 * whether it opened and, when no entry named an OWNER/REPO, the labels it showed with the next
 * step. When no picker was found, every observation of the page state that applies, each with
 * its next step, then the active view, the dialog, the visible buttons and links and the
 * repository boxes. Only a picker that showed nothing but its own controls, or a page that is
 * plainly the repo view (marked active, no dialog, no repository box or entry) with no picker, is
 * named a gh-nibfin Dashboard defect.
 */
export function describeRepoList(list: RepoList): string {
  const within = `within ${PICKER_OPEN_MS / 1000} s`;
  if (list.via === 'picker') {
    if (list.names.length)
      return `the expanded repository picker listed ${list.names.join(', ')}${shownEntries(list)}`;
    if (!list.opened)
      return `the repository picker's Change button did not open the picker ${within}: no repository box and no repository entry appeared`;
    const shown = list.shown ?? [];
    const entries = shown.filter((l) => !(list.controls ?? []).includes(l));
    if (!entries.length)
      return `the repository picker opened but listed no repository ${within}; this is a gh-nibfin Dashboard defect`;
    return `the repository picker opened and showed ${quoted(shown)} but none names an OWNER/REPO; if these are the repositories, the harness's entry reading must follow the Dashboard's entry format`;
  }
  if (list.via === 'open') {
    if (list.names.length) return `the open repository picker listed ${list.names.join(', ')}${shownEntries(list)}`;
    const shown = list.shown ?? [];
    const entries = shown.filter((l) => !(list.controls ?? []).includes(l));
    const around = `the open repository picker around the repository box ${quoted(list.boxes ?? [])}`;
    if (!entries.length)
      return `${around} listed no repository ${within} (it showed ${shown.length ? quoted(shown) : 'no button or link'}); this is a gh-nibfin Dashboard defect`;
    return `${around} showed ${quoted(shown)} ${within} but none names an OWNER/REPO; if these are the repositories, the harness's entry reading must follow the Dashboard's entry format`;
  }
  if (list.via === 'none') {
    const state = list.page ?? {};
    const waited = list.waitMs === undefined ? '' : ` within ${list.waitMs / 1000} s`;
    const observed = pageObservations(state);
    const cause = observed.length
      ? observed
      : ['this is a gh-nibfin Dashboard defect: the repo view shows no repository picker or list (R9.16)'];
    const view =
      state.view === undefined ? 'could not be read' : state.view === null ? 'none marked' : state.view;
    const dialog =
      state.dialog === undefined
        ? 'could not be read'
        : state.dialog.open
          ? `open${state.dialog.name ? ` (${JSON.stringify(state.dialog.name)})` : ''}`
          : 'none open';
    const shown =
      state.shown === undefined ? 'could not be read' : state.shown.length ? quoted(state.shown) : 'none';
    const boxes =
      state.boxes === undefined ? 'could not be read' : state.boxes.length ? quoted(state.boxes) : 'none';
    return [
      `no repository picker found${waited} (no select, combobox, Change button, or picker or list of repository entries the harness reads)`,
      ...cause,
      `active view: ${view}`,
      `dialog: ${dialog}`,
      `visible buttons and links: ${shown}`,
      `repository boxes: ${boxes}`,
    ].join('; ');
  }
  return `the repository ${list.via} listed ${list.names.join(', ') || 'nothing'}`;
}

export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- gh nibfin status ------------------------------------------------------------

/** `gh nibfin status [-R repo] --json`, parsed. */
export async function statusJson(ctx: RunContext, repo?: string): Promise<unknown> {
  const r = await ctx.ghNibfin(['status', ...(repo ? ['-R', repo] : []), '--json']);
  if (r.code !== 0)
    throw new Error(
      `gh nibfin status${repo ? ` -R ${repo}` : ''} --json exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-1000)}`,
    );
  return JSON.parse(r.stdout);
}

const LOGIN_KEY = /logged|login|signed|auth/i;

function loginValue(x: unknown): boolean | undefined {
  if (x === true) return true;
  if (x === false) return false;
  if (typeof x !== 'string') return undefined;
  if (/^(true|yes|ok|logged[ _-]?in|signed[ _-]?in|valid)$/i.test(x)) return true;
  if (/^(false|no|none|logged[ _-]?out|not[ _-]?logged[ _-]?in|signed[ _-]?out|invalid)$/i.test(x)) return false;
  return undefined;
}

/**
 * Whether the status reports `provider` logged in: true when some object that names the
 * provider (`{provider, loggedIn}`, or a `{<provider>: {loggedIn}}` entry) says so, false
 * when such objects only say it is not, and undefined when the status names no login of
 * the provider.
 */
export function providerLogin(status: unknown, provider: string): boolean | undefined {
  const seen: boolean[] = [];
  const read = (o: object) => {
    for (const [k, x] of Object.entries(o)) {
      if (!LOGIN_KEY.test(k)) continue;
      const v = loginValue(x);
      if (v !== undefined) seen.push(v);
    }
  };
  const visit = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.forEach(visit);
    const o = v as Record<string, unknown>;
    if (Object.values(o).includes(provider)) read(o);
    for (const [k, x] of Object.entries(o)) {
      if (k === provider && x && typeof x === 'object' && !Array.isArray(x)) read(x);
      visit(x);
    }
  };
  visit(status);
  if (seen.includes(true)) return true;
  return seen.length ? false : undefined;
}

/** True when some object in the status names claude and reports it logged in. */
export function claudeLoggedIn(status: unknown): boolean {
  return providerLogin(status, 'claude') === true;
}

// ---- Pending resolution states (Proposal R9.52, R9.1) ------------------------------

/** An Issue's labels, events and comments, read fresh from GitHub. */
export interface IssueHistory {
  labels: string[];
  events: LabelEvent[];
  comments: Comment[];
}

export async function issueHistory(gh: GitHub, repo: string, n: number): Promise<IssueHistory> {
  const [issue, events, comments] = await Promise.all([
    gh.rest<{ labels: ({ name: string } | string)[] }>('GET', `/repos/${repo}/issues/${n}`),
    gh.list<LabelEvent>(`/repos/${repo}/issues/${n}/events`),
    gh.list<Comment>(`/repos/${repo}/issues/${n}/comments`),
  ]);
  return { labels: issue.data.labels.map((l) => (typeof l === 'string' ? l : l.name)), events, comments };
}

/** The state an Issue's element shows (R9.52), or undefined when it is not shown or names no single state. */
export async function elementState(
  page: Page,
  title: string,
): Promise<{ state: ResolutionState | undefined; text: string }> {
  const el = issueElement(page, title);
  const text = (await el.count()) ? await visibleText(el).catch(() => '') : '';
  return { state: shownState(text), text };
}

export interface AutoShown<T> {
  issue: T;
  /** Why it may not show 自動排除中 (see `autoProblem`), or undefined when it may. */
  problem: string | undefined;
  readAt: number;
}

/** The given Issues whose element the page shows as 自動排除中, each judged against a fresh GitHub read. */
export async function readAutoShown<T extends { repo: string; number: number; title: string }>(
  page: Page,
  gh: GitHub,
  issues: T[],
): Promise<AutoShown<T>[]> {
  const out: AutoShown<T>[] = [];
  for (const issue of issues) {
    const readAt = Date.now();
    if ((await elementState(page, issue.title)).state !== 'auto') continue;
    const h = await issueHistory(gh, issue.repo, issue.number);
    out.push({ issue, readAt, problem: autoProblem({ labels: h.labels }, h.events, h.comments, readAt) });
  }
  return out;
}

// ---- The page's own status reads ----------------------------------------------

/** One `status/read` request the page sent for a repository, with how it ended. */
export interface PageRead {
  request: Request;
  endedAt?: number;
  failure?: string;
}

/**
 * Records the page's own `POST /api/commands/status/read` requests for `repo` (the reads the repo
 * view draws from) as Playwright reports them; it reads no headers. `stop` removes the listeners.
 */
export function watchStatusReads(page: Page, repo: string): { list: PageRead[]; stop: () => void } {
  const list: PageRead[] = [];
  const find = (r: Request) => list.find((x) => x.request === r);
  const onRequest = (r: Request) => {
    if (r.method() !== 'POST' || new URL(r.url()).pathname !== '/api/commands/status/read') return;
    let body: unknown;
    try {
      body = r.postDataJSON();
    } catch {
      return;
    }
    const asked = (body as { repo?: unknown } | null)?.repo;
    if (typeof asked === 'string' && sameRepo(asked, repo)) list.push({ request: r });
  };
  const onFinished = (r: Request) => {
    const x = find(r);
    if (x) x.endedAt = Date.now();
  };
  const onFailed = (r: Request) => {
    const x = find(r);
    if (x) [x.endedAt, x.failure] = [Date.now(), r.failure()?.errorText ?? 'the request failed'];
  };
  page.on('request', onRequest);
  page.on('requestfinished', onFinished);
  page.on('requestfailed', onFailed);
  return {
    list,
    stop: () => {
      page.off('request', onRequest);
      page.off('requestfinished', onFinished);
      page.off('requestfailed', onFailed);
    },
  };
}

/** Waits until `deadline` for every read in `set` to end; false when one is still open. */
export async function readsEnded(set: PageRead[], deadline: number): Promise<boolean> {
  while (set.some((r) => r.endedAt === undefined)) {
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

/** Each page read as a `ServedRead`: its served document, or why none can be read. */
export async function servedReads(set: PageRead[], deadline: number, waitMs: number): Promise<ServedRead[]> {
  await readsEnded(set, deadline);
  return Promise.all(
    set.map(async (r): Promise<ServedRead> => {
      if (r.endedAt === undefined)
        return { unreadable: `the Dashboard's status read had not finished within ${seconds(waitMs)}` };
      if (r.failure) return { unreadable: `the Dashboard's status read failed: ${r.failure}` };
      try {
        const response = await r.request.response();
        if (!response) return { unreadable: "the Dashboard's status read got no response" };
        const body = await response.text();
        if (response.ok()) return servedStatus(body);
        return { unreadable: failedAnswer(response.status(), body) };
      } catch (e) {
        return { unreadable: `the Dashboard's status read body could not be read: ${message(e)}` };
      }
    }),
  );
}
