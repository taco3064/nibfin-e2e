// The switch to the read-only repository's repo view before R9.56's below-triage half: a
// dialog earlier steps left open is closed first, and a dialog that stays open or a missing
// repo view control ends as a named R9.56 failure instead of a thrown error (Proposal R9.56,
// R1.14, R8.16).
import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { Checks } from '../../scenarios/lib/analysis.ts';
import {
  clearLeftoverDialogs,
  openReadOnlyRepoView,
  viewControlsFromAriaSnapshot,
  withoutFragment,
} from '../../scenarios/dashboard/resolution.ts';
import { browserLaunchOptions, registerIssueEngine } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO = 'o/read-only';

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`.
 * Its own short profile directory, because test files run in parallel, a profile admits one
 * browser, and Chrome's singleton socket path must stay under 108 bytes.
 */
async function launch(): Promise<BrowserContext> {
  await registerIssueEngine();
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-ro'), childEnv(process.env), {});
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
    page.setDefaultTimeout(5000);
  } catch (error) {
    if (process.env.CI) throw error;
    skipped = `no browser could be launched: ${(error as Error).message.split('\n')[0]}`;
  }
});

after(async () => {
  await context?.close().catch(() => {});
});

async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body>${body}</body></html>`);
  return page;
}

/**
 * A Dashboard page served at a session URL whose fragment holds a proof, as `openDashboard`
 * opens it, so a failure is seen to leave the fragment out.
 */
async function serve(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.route('http://dash.test/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>${body}</body></html>` }),
  );
  await page.goto('http://dash.test/session#proof=secret-proof');
  return page;
}

/** Person and Runner tabs and a Refresh button, with no Repo control. */
const NO_REPO = `<div role="tablist"><button role="tab">Me</button><button role="tab">Runners</button></div>
  <button type="button">Refresh</button>`;

/** A modal dialog whose Close button and Escape do nothing. */
const STUCK_DIALOG = `<div role="dialog" aria-modal="true" aria-label="Next steps">
    <p>需要你處理: fix the invalid .nibfin.json</p><button type="button">Close</button>
  </div>`;

/**
 * Tabs for the three views; the Repo tab shows a repository list holding `REPO`. A dialog
 * whose Close button removes it is open over them.
 */
const CLOSING_DIALOG_AND_REPO = `<div role="tablist">
    <button role="tab" aria-selected="true" id="me">Me</button>
    <button role="tab" aria-selected="false" id="repo">Repositories</button>
    <button role="tab" aria-selected="false">Runners</button>
  </div>
  <section id="view" hidden><select aria-label="Repository"><option>o/other</option><option>${REPO}</option></select></section>
  <div role="dialog" aria-modal="true" id="left"><p>等你選擇: decision sent</p><button type="button">Done</button></div>
  <script>
    {
      document.querySelector('#left button').onclick = () => document.getElementById('left').remove();
      document.getElementById('repo').onclick = () => {
        document.getElementById('me').setAttribute('aria-selected', 'false');
        document.getElementById('repo').setAttribute('aria-selected', 'true');
        document.getElementById('view').hidden = false;
      };
    }
  </script>`;

test('viewControlsFromAriaSnapshot lists tabs, links and buttons once each, unnamed ones too', () => {
  const snapshot = [
    '- tablist:',
    '  - tab "Me" [selected]',
    '  - tab "Runners"',
    '- navigation:',
    '  - link "Docs":',
    '    - /url: https://example.test',
    '- button "Refresh"',
    '- button',
    '- button "Refresh"',
    '- textbox "Repository"',
    '- tabpanel "Me"',
  ].join('\n');
  deepEqual(viewControlsFromAriaSnapshot(snapshot), [
    'tab "Me"',
    'tab "Runners"',
    'link "Docs"',
    'button "Refresh"',
    'button (unnamed)',
  ]);
});

test('withoutFragment drops the session proof from a URL, also from one that does not parse', () => {
  equal(withoutFragment('http://127.0.0.1:4567/s?x=1#proof=abc'), 'http://127.0.0.1:4567/s?x=1');
  equal(withoutFragment('not a url#proof=abc'), 'not a url');
  equal(withoutFragment('about:blank'), 'about:blank');
});

test('a dialog that stays open is an R9.56 failure naming its text, not a thrown error', async (t) => {
  const p = await render(t, `${NO_REPO}${STUCK_DIALOG}`);
  if (!p) return;
  const c = new Checks();
  equal(await openReadOnlyRepoView(p, c, REPO), false);
  const out = c.outcome('passed');
  equal(out.status, 'failed');
  match(out.reason, /^R9\.56: the below-triage half was not reached: a dialog stays open after Close and Escape/);
  ok(out.reason.includes('"需要你處理: fix the invalid .nibfin.json Close"'), out.reason);
  ok(out.reason.includes('next step: rerun dashboard-resolution'), out.reason);
});

test('no Repo control and no dialog is an R9.56 failure naming the URL without fragment and the controls', async (t) => {
  const p = await serve(t, NO_REPO);
  if (!p) return;
  try {
    const c = new Checks();
    equal(await openReadOnlyRepoView(p, c, REPO), false);
    const out = c.outcome('passed');
    equal(out.status, 'failed');
    match(out.reason, /^R9\.56: no top-level control for the repo view \(looked for a tab, link or button named /);
    ok(out.reason.includes('page: http://dash.test/session;'), out.reason);
    ok(out.reason.includes('no dialog open'), out.reason);
    ok(out.reason.includes('top-level controls: tab "Me", tab "Runners", button "Refresh"'), out.reason);
    ok(out.reason.includes('file a Dashboard finding'), out.reason);
    doesNotMatch(out.reason, /#|proof/);
  } finally {
    await p.unrouteAll();
  }
});

test('a leftover dialog that closes is noted and the switch to the repo view goes ahead', async (t) => {
  const p = await render(t, CLOSING_DIALOG_AND_REPO);
  if (!p) return;
  const c = new Checks();
  equal(await openReadOnlyRepoView(p, c, REPO), true);
  equal(await p.locator('#repo').getAttribute('aria-selected'), 'true');
  equal(await p.locator('select').inputValue(), REPO);
  const out = c.outcome('passed');
  equal(out.status, 'passed');
  ok(out.reason.includes('a dialog from an earlier step was still open'), out.reason);
  ok(out.reason.includes('"等你選擇: decision sent Done"'), out.reason);
});

test('clearLeftoverDialogs closes stacked dialogs by Escape when they have no close button', async (t) => {
  const p = await render(
    t,
    `<div role="alertdialog" id="a">first</div><div role="dialog" id="b">second</div>
     <script>
       document.addEventListener('keydown', (e) => {
         if (e.key !== 'Escape') return;
         const all = document.querySelectorAll('[role=dialog], [role=alertdialog]');
         all[all.length - 1]?.remove();
       });
     </script>`,
  );
  if (!p) return;
  deepEqual(await clearLeftoverDialogs(p), { closed: ['second', 'first'] });
  deepEqual(await clearLeftoverDialogs(p), { closed: [] });
});
