// The Dashboard helpers wait with Playwright's own locator waits (Proposal R9.14, R1.14): an
// element drawn a moment late is accepted, and one that never appears fails when its time
// limit passes, never hangs, and the failure names what the page showed.
import { equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { browserLaunchOptions, gotoView, mustButton, openDashboard } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** The time limit given to the helpers under test, and the slack allowed on top of it. */
const WAIT_MS = 1_000;
const SLACK_MS = 3_000;

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. Its
 * own short profile directory lets it run beside the other browser tests (see login-relay.test.ts
 * for why the name stays short).
 */
async function launch(): Promise<BrowserContext> {
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-waits'), childEnv(process.env), {});
  try {
    return await chromium.launchPersistentContext(profileDir, { ...options, channel: 'chrome' });
  } catch (error) {
    let path: string;
    try {
      path = execFileSync('which', ['google-chrome'], { encoding: 'utf8' }).trim();
    } catch {
      throw new Error(`cannot launch Google Chrome: ${(error as Error).message.split('\n')[0]}`, { cause: error });
    }
    return chromium.launchPersistentContext(profileDir, { ...options, executablePath: path });
  }
}

before(async () => {
  try {
    context = await launch();
    page = context.pages()[0] ?? (await context.newPage());
  } catch (error) {
    if (process.env.CI) throw error;
    skipped = `no browser could be launched: ${(error as Error).message.split('\n')[0]}`;
  }
});

after(async () => {
  await context?.close().catch(() => {});
});

/** The page, or undefined when no browser could be launched and the test is skipped. */
function browserPage(t: { skip(m: string): void }): Page | undefined {
  if (!page) t.skip(skipped);
  else page.setDefaultTimeout(5_000);
  return page;
}

/** A session URL serving `body`, whose `script` runs after the page loads. */
const sessionUrl = (body: string, script = '') =>
  `data:text/html,${encodeURIComponent(`<!doctype html><html><body>${body}<script>${script}</script></body></html>`)}`;

const TWO_VIEWS = '<div role="tablist"><button role="tab">Me</button><button role="tab">Repos</button></div>';
const ADD_STATION_TAB = `setTimeout(() => {
  const t = document.createElement('button');
  t.setAttribute('role', 'tab');
  t.textContent = 'Station';
  document.querySelector('[role=tablist]').append(t);
}, 300);`;

/** Runs `fn` and returns how long it took to settle, in ms, with its error if it rejected. */
async function timed(fn: () => Promise<unknown>): Promise<{ ms: number; error?: Error }> {
  const start = Date.now();
  try {
    await fn();
    return { ms: Date.now() - start };
  } catch (error) {
    return { ms: Date.now() - start, error: error as Error };
  }
}

test('openDashboard accepts a view control drawn after the page loads', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  const r = await timed(() => openDashboard(p, { sessionUrl: sessionUrl(TWO_VIEWS, ADD_STATION_TAB) }, { waitMs: 5_000 }));
  equal(r.error, undefined);
  ok(r.ms >= 250, `resolved after ${r.ms} ms, before the third view was drawn`);
});

test('openDashboard fails within its limit when a view never appears, naming the views offered and the page text', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  const r = await timed(() =>
    openDashboard(p, { sessionUrl: sessionUrl(`${TWO_VIEWS}<p>Starting up</p>`) }, { waitMs: WAIT_MS }),
  );
  ok(r.error, 'expected openDashboard to fail');
  match(r.error.message, /^R9\.14: expected three top-level views \(person, repo, Station\); the page offers 2: /);
  match(r.error.message, /Starting up/);
  ok(r.ms >= WAIT_MS && r.ms < WAIT_MS + SLACK_MS, `settled after ${r.ms} ms`);
});

const VIEWS = `<div role="tablist">
  <button role="tab" aria-selected="true">Me</button>
  <button role="tab" aria-selected="false" id="repo">Repos</button>
  <button role="tab" aria-selected="false">Station</button>
</div>`;

test('openDashboard names Proposal R5.103 when the third view is still called Runners', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  const r = await timed(() =>
    openDashboard(p, { sessionUrl: sessionUrl(`${TWO_VIEWS.replace('</div>', '<button role="tab">Runners</button></div>')}`) }, { waitMs: WAIT_MS }),
  );
  ok(r.error, 'expected openDashboard to fail');
  match(r.error.message, /^R9\.14 \(R5\.103\): the third view is named "Runners", not Station; the page offers 2 of the three views/);
});

test('gotoView waits until the clicked view control is marked selected', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  await p.goto(
    sessionUrl(
      VIEWS,
      `document.getElementById('repo').addEventListener('click', (e) =>
        setTimeout(() => e.target.setAttribute('aria-selected', 'true'), 400));`,
    ),
  );
  const r = await timed(() => gotoView(p, 'repo', { waitMs: 5_000 }));
  equal(r.error, undefined);
  ok(r.ms >= 350, `resolved after ${r.ms} ms, before the control was marked selected`);
  equal(await p.getByRole('tab', { name: 'Repos' }).getAttribute('aria-selected'), 'true');
});

test('gotoView does not fail when the view control is never marked selected, and returns within its limit', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  await p.goto(sessionUrl(VIEWS));
  const r = await timed(() => gotoView(p, 'repo', { waitMs: WAIT_MS }));
  equal(r.error, undefined);
  ok(r.ms >= WAIT_MS && r.ms < WAIT_MS + SLACK_MS, `settled after ${r.ms} ms`);
});

test('mustButton finds a button drawn after a delay', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  await p.goto(
    sessionUrl(
      '<main><button>Refresh</button></main>',
      `setTimeout(() => {
        const b = document.createElement('button');
        b.textContent = 'Add runner';
        document.querySelector('main').append(b);
      }, 400);`,
    ),
  );
  const b = await mustButton(p, /add/i, 'R9.17', 'the Station view');
  equal(await b.innerText(), 'Add runner');
});

test('mustButton fails after its 15 s limit when the button never appears, naming the buttons shown', async (t) => {
  const p = browserPage(t);
  if (!p) return;
  await p.goto(sessionUrl('<main><button>Refresh</button><button>Log in</button></main>'));
  const start = Date.now();
  await rejects(mustButton(p, /add/i, 'R9.17', 'the Station view'), (error: Error) => {
    match(error.message, /^R9\.17: /);
    match(error.message, /Refresh/);
    match(error.message, /Log in/);
    return true;
  });
  const ms = Date.now() - start;
  ok(ms >= 15_000 && ms < 15_000 + SLACK_MS, `settled after ${ms} ms`);
});
