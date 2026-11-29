// Server, browser and page support for the Dashboard and site scenarios.
// Elements are found by accessible role, name and visible text only (Proposal R8.14).
import { mkdirSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { chromium, selectors } from 'playwright-core';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import type { Env, Running } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { Outcome, RunContext, RuleId, Scenario } from '../../src/types.ts';
import type { Comment } from '../lib/analysis.ts';
import {
  autoProblem,
  buttonNamesFromAriaSnapshot,
  fieldsFromAriaSnapshot,
  missingButtonMessage,
  notInNibfinMarker,
  openRepoFromText,
  parseJobStarts,
  parseSessionUrl,
  redact,
  sameRepo,
  shownState,
  updateMarkerState,
} from './checks.ts';
import type { ContainerStart, FormField, LabelEvent, Reply, ResolutionState, SessionUrl } from './checks.ts';
import { sleep, until } from './github.ts';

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
  opts: { path?: string } = {},
): Promise<Dashboard> {
  const attemptStart = async (port: string) => {
    const child = ctx.startGhNibfin(['dashboard', '--no-browser', '--port', port], { path: opts.path });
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

export type View = 'person' | 'repo' | 'runner';

export const VIEW_NAME: Record<View, RegExp> = {
  person: /^\s*(me|my\b.*|mine|people|person|assigned.*|for you|you)\s*$/i,
  repo: /^\s*(repo|repos|repository|repositories)\b/i,
  runner: /^\s*(runner|runners)\s*$/i,
};

/** The top-level control that switches to a view: a tab, a navigation link or a button. */
export async function viewControl(page: Page, view: View): Promise<Locator> {
  const name = VIEW_NAME[view];
  const candidates = [
    page.getByRole('tablist').getByRole('tab', { name }),
    page.getByRole('navigation').getByRole('link', { name }),
    page.getByRole('navigation').getByRole('button', { name }),
    page.getByRole('tab', { name }),
    page.getByRole('link', { name }),
    page.getByRole('button', { name }),
  ];
  for (const c of candidates) if ((await c.count()) > 0) return c.first();
  throw new Error(`no top-level control for the ${view} view (looked for a tab, link or button named ${name})`);
}

export async function gotoView(page: Page, view: View): Promise<void> {
  await (await viewControl(page, view)).click();
  await page.waitForTimeout(500);
}

/** The view whose control is marked selected or current. */
export async function activeView(page: Page): Promise<View | undefined> {
  for (const v of ['person', 'repo', 'runner'] as View[]) {
    const c = await viewControl(page, v).catch(() => undefined);
    if (!c) continue;
    const marks = await c.evaluate((el) => [
      el.getAttribute('aria-selected'),
      el.getAttribute('aria-current'),
      el.getAttribute('aria-pressed'),
      el.getAttribute('data-state'),
    ]);
    if (marks.some((m) => m === 'true' || m === 'page' || m === 'active')) return v;
  }
  return undefined;
}

/** Opens the session URL and waits for the three views to be offered. */
export async function openDashboard(page: Page, dash: Dashboard): Promise<void> {
  await page.goto(dash.sessionUrl, { waitUntil: 'domcontentloaded' });
  const end = Date.now() + 60_000;
  for (;;) {
    const found = await Promise.all(
      (['person', 'repo', 'runner'] as View[]).map((v) =>
        viewControl(page, v).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (found.every(Boolean)) break;
    if (Date.now() > end)
      throw new Error(
        `R9.14: expected three top-level views (person, repo, Runner); the page offers ${found.filter(Boolean).length}: ${(await bodyText(page)).slice(0, 300)}`,
      );
    await sleep(500);
  }
  await markDocument(page);
}

export async function bodyText(page: Page): Promise<string> {
  return (
    await page
      .locator('body')
      .innerText()
      .catch(() => '')
  ).replace(/\s+/g, ' ');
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

/** The stage the track marks current: aria-current, or "stage: X" text. */
export async function currentStage(el: Locator): Promise<string | undefined> {
  const marked = el.locator('[aria-current="step"], [aria-current="true"], [aria-current="page"]');
  if (await marked.count())
    return (
      (await marked.first().innerText()).trim() || ((await marked.first().getAttribute('aria-label')) ?? undefined)
    );
  const m = /\b(?:stage|current)\W+(shape|deliver|done)\b/i.exec(await el.innerText());
  return m?.[1];
}

const MARKER_WAIT_MS = 20_000;
const MARKER_POLL_MS = 500;

/**
 * The visible text of each element in the header (or in `main` when there is no header)
 * that holds a non-empty text node of its own, and the scope's whole visible text.
 * Containers without their own text are skipped, so a badge and the Refresh button never merge.
 */
async function headerTexts(page: Page): Promise<{ texts: string[]; text: string }> {
  const header = page.locator('header, [role="banner"]');
  const scope = (await header.count()) ? header : page.locator('main');
  return scope.evaluateAll((roots) => {
    interface El {
      innerText?: string;
      childNodes: ArrayLike<{ nodeType: number; textContent: string | null }>;
      getClientRects(): { length: number };
      querySelectorAll(s: string): ArrayLike<El>;
    }
    const win = globalThis as unknown as { getComputedStyle(e: El): { visibility: string } };
    const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
    const visible = (e: El) => e.getClientRects().length > 0 && win.getComputedStyle(e).visibility !== 'hidden';
    const ownText = (e: El) => Array.from(e.childNodes).some((n) => n.nodeType === 3 && norm(n.textContent) !== '');
    const rs = roots as unknown as El[];
    const texts: string[] = [];
    for (const r of rs) {
      for (const e of [r, ...Array.from(r.querySelectorAll('*'))])
        if (visible(e) && ownText(e)) texts.push(norm(e.innerText));
    }
    return {
      texts,
      text: norm(
        rs
          .filter(visible)
          .map((r) => r.innerText ?? '')
          .join(' '),
      ),
    };
  });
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
    const info = await el.evaluate((e) => {
      const x = e as unknown as {
        required?: boolean;
        tagName: string;
        getAttribute(n: string): string | null;
        querySelectorAll(s: string): ArrayLike<{ textContent: string | null }>;
      };
      const opts =
        x.tagName.toLowerCase() === 'select'
          ? Array.from(x.querySelectorAll('option'), (o) => (o.textContent ?? '').trim())
          : [];
      return { required: x.required === true || x.getAttribute('aria-required') === 'true', options: opts };
    });
    f.required = info.required;
    if (info.options.length) f.options = info.options;
    if (!f.options && f.role === 'combobox') {
      await el.click();
      const listed = await d.page().getByRole('option').allInnerTexts();
      await d.page().keyboard.press('Escape');
      if (listed.length) f.options = listed.map((t) => t.trim());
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
const BUTTON_POLL_MS = 250;
/** Bound on reading the buttons shown for a failure message, so a vanished scope adds little. */
const SHOWN_READ_MS = 2_000;

/**
 * First button in `scope` whose name matches, waiting up to 15 s for one to appear.
 * When none appears, throws `<rule>: expected a <name> button in <where>; observed none`
 * followed by the buttons the scope shows.
 */
export async function mustButton(scope: Page | Locator, name: RegExp, rule: string, where: string): Promise<Locator> {
  const r = await awaitButton(scope, name);
  if ('found' in r) return r.found;
  throw new Error(missingButtonMessage(rule, name, where, r.shown));
}

/**
 * Waits up to 15 s for a button in `scope` whose name matches. Returns it, or the names of
 * the buttons the scope shows (undefined when they cannot be read) when none appears.
 */
async function awaitButton(
  scope: Page | Locator,
  name: RegExp,
): Promise<{ found: Locator } | { shown: string[] | undefined }> {
  const b = scope.getByRole('button', { name });
  const n = await until(
    () => b.count(),
    (c) => c > 0,
    BUTTON_WAIT_MS,
    BUTTON_POLL_MS,
  );
  if (n > 0) return { found: b.first() };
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
  const r = await awaitButton(page, name);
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
 * order: the collapsed picker's `Repository OWNER/REPO` text; the name of a pressed or
 * selected button or option naming OWNER/REPO (the expanded picker marks the open entry);
 * the selected option of the picker's repository list.
 */
export async function openRepo(page: Page): Promise<string | undefined> {
  const fromText = openRepoFromText((await bounded(bodyText(page), OPEN_READ_MS)) ?? '');
  if (fromText) return fromText;
  const marked = await bounded(
    page
      .locator('button[aria-pressed="true"], [role="option"][aria-selected="true"], [role="button"][aria-pressed="true"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || el.textContent || '')),
    OPEN_READ_MS,
  );
  for (const name of marked ?? []) {
    const m = OWNER_REPO.exec(name);
    if (m) return m[0];
  }
  const list = (repoBoxes(page)[0] as Locator).first();
  const selected = await bounded(
    (async () =>
      (await list.count())
        ? list.evaluate((el) =>
            el.tagName.toLowerCase() === 'select'
              ? ((el as unknown as { selectedOptions: { textContent: string | null }[] }).selectedOptions[0]
                  ?.textContent ?? '')
              : '',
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
      const option = page.getByRole('option', { name: new RegExp(`^\\s*${escapeRe(repo)}\\s*$`, 'i') });
      if (await option.count()) await option.first().click();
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

/**
 * How the repo view offered its repositories, as `repoOptions` read them. `names` are the
 * repositories offered, sorted and distinct. `via` is the kind of picker they were read from:
 * a `select`, a combobox's options, the expanded picker's entries, a listbox or navigation's
 * text, or `none` when no picker was found. For the expanded picker, `opened` says whether a
 * repository box or a new button or link appeared after its Change button was clicked, `shown`
 * holds the labels of the buttons and links that appeared, and `controls` those of them that
 * submit a form (the hand-entry OWNER/REPO form's own button), which are not entries.
 */
export interface RepoList {
  names: string[];
  via: 'select' | 'combobox' | 'picker' | 'listbox' | 'none';
  opened?: boolean;
  shown?: string[];
  controls?: string[];
}

/** One label of the page's visible buttons and links: how many carry it and whether one submits a form. */
interface Labelled {
  count: number;
  submit: boolean;
}

/**
 * The labels of the page's visible buttons and links (each one's aria-label, or else its text
 * with whitespace collapsed), with how many carry each. Bounded like `openRepo`'s reads, so a
 * vanished page yields no labels instead of hanging.
 */
async function snapshot(page: Page): Promise<Map<string, Labelled>> {
  const read = await bounded(
    page
      .getByRole('button')
      .or(page.getByRole('link'))
      .filter({ visible: true })
      .evaluateAll((els) =>
        els.map((el) => ({
          label: (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim(),
          submit: (el as unknown as { type?: string; form?: unknown }).type === 'submit' && !!(el as { form?: unknown }).form,
        })),
      ),
    OPEN_READ_MS,
  );
  const out = new Map<string, Labelled>();
  for (const { label, submit } of read ?? []) {
    if (!label) continue;
    const seen = out.get(label) ?? { count: 0, submit: false };
    out.set(label, { count: seen.count + 1, submit: seen.submit || submit });
  }
  return out;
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
 * `openRepo` reads labels, so extra text such as "(open)" or a visibility tag is ignored; a
 * HOST/ prefix is dropped, so the name compares with the sandboxes and reads as /repos/OWNER/REPO.
 */
function repoName(label: string): string | undefined {
  const m = OWNER_REPO.exec(label.replace(/\S*:\/\/\S*/g, ' '));
  return m ? m[0].split('/').slice(-2).join('/') : undefined;
}

/**
 * The repositories the repo view offers for selection (Proposal R9.16). A `select`, then a
 * combobox's options, are read as they are. Otherwise a picker collapsed to the open repository
 * is expanded through its Change button (see `expandPicker`) and read from the buttons and links
 * the expansion added, waiting up to `PICKER_OPEN_MS` for the first one naming a repository. The
 * collapsed open-repository label is text and the search and OWNER/REPO boxes are inputs, so
 * none of them counts. The picker is then closed again on the same open repository: Escape, and
 * when no Change button returns, re-selecting the open repository; a failure there is left to
 * the next `selectRepo` to report, so it never hides what the picker listed. Without any of
 * these pickers, the text of a listbox or navigation is read.
 */
export async function repoOptions(page: Page): Promise<RepoList> {
  const names = new Set<string>();
  const add = (t: string) => {
    for (const m of t.matchAll(/\b[\w.-]+\/[\w.-]+\b/g)) if (!m[0].includes('://')) names.add(m[0]);
  };
  const result = (via: RepoList['via'], extra: Partial<RepoList> = {}): RepoList => ({
    names: [...names].sort(),
    via,
    ...extra,
  });
  const select = page.locator('select');
  if (await select.count()) for (const t of await select.first().locator('option').allInnerTexts()) add(t);
  if (names.size) return result('select');
  const combo = page.getByRole('combobox');
  if (await combo.count()) {
    await combo.first().click();
    for (const t of await page.getByRole('option').allInnerTexts()) add(t);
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
  for (const t of await page.getByRole('listbox').or(page.getByRole('navigation')).allInnerTexts()) add(t);
  return result(names.size ? 'listbox' : 'none');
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
 * What the repo view's repository list showed, for a failed R9.16 check (Proposal R1.14): which
 * picker was read and the repositories it listed; for the expanded picker, whether it opened and,
 * when no entry named an OWNER/REPO, the labels it showed with the next step. Only an opened
 * picker that showed nothing but its own controls is named a gh-nibfin Dashboard defect.
 */
export function describeRepoList(list: RepoList): string {
  const within = `within ${PICKER_OPEN_MS / 1000} s`;
  if (list.via === 'picker') {
    if (list.names.length) return `the expanded repository picker listed ${list.names.join(', ')}`;
    if (!list.opened)
      return `the repository picker's Change button did not open the picker ${within}: no repository box and no repository entry appeared`;
    const shown = list.shown ?? [];
    const entries = shown.filter((l) => !(list.controls ?? []).includes(l));
    if (!entries.length)
      return `the repository picker opened but listed no repository ${within}; this is a gh-nibfin Dashboard defect`;
    return `the repository picker opened and showed ${quoted(shown)} but none names an OWNER/REPO; if these are the repositories, the harness's entry reading must follow the Dashboard's entry format`;
  }
  if (list.via === 'none')
    return 'no repository picker found: no select, combobox or Change button, and no listbox or navigation naming a repository';
  return `the repository ${list.via} listed ${list.names.join(', ') || 'nothing'}`;
}

export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- Local Job starts ----------------------------------------------------------

export interface JobWatcher {
  starts(): ContainerStart[];
  stop(): Promise<void>;
}

/** This scenario's own `podman events` child; it records starts of Nibfin image containers. */
export async function watchLocalJobStarts(ctx: RunContext): Promise<JobWatcher> {
  const child = ctx.start([
    'podman',
    'events',
    '--format',
    'json',
    '--filter',
    'type=container',
    '--filter',
    'event=start',
  ]);
  await sleep(2000);
  return { starts: () => parseJobStarts(child.output()), stop: async () => void (await child.stop()) };
}

/** `podman ps --format json` with no secret in its environment. */
export const podmanPs = (ctx: RunContext) => ctx.exec(['podman', 'ps', '--format', 'json']);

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
  const text = (await el.count()) ? await el.innerText().catch(() => '') : '';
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
