// The below-triage pause/resume read (Proposal R9.19, R9.20): the read-only repository's own
// Issue elements are awaited, and only controls inside them count, with one or many drawn.
import { equal, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { browserLaunchOptions, readRepoIssues, registerIssueEngine } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO = 'https://github.com/o/r/issues';
const TITLES = ['First open Issue', 'Second open Issue', 'Third open Issue'];
const OPTS = { drawMs: 1500, toggleMs: 500, maxRead: 2 };

const card = (n: number, buttons: string) =>
  `<article><h3>${TITLES[n - 1]}</h3><a href="${REPO}/${n}">#${n}</a>${buttons}</article>`;
const disabledPause = '<button disabled title="Needs triage permission">Pause</button>';

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`.
 * Its own profile directory, because test files run in parallel and a profile admits one browser.
 * The directory name is kept short: Chrome puts its singleton socket under `<base>/tmp/`, and a
 * Unix socket path longer than 107 bytes (as `test-browser-repo-issues` made it on CI) aborts Chrome.
 */
async function launch(): Promise<BrowserContext> {
  await registerIssueEngine();
  const { profileDir, options } = browserLaunchOptions(
    join(ROOT, '.e2e-work', 'tb-issues'),
    childEnv(process.env),
    {},
  );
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

/** Renders `body` and returns the page, or undefined when the test is skipped. */
async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body><main>${body}</main></body></html>`);
  return page;
}

test('no Issue element drawn reads as none drawn, even with a pause button elsewhere', async (t) => {
  const p = await render(t, `<p>Loading…</p>${disabledPause}`);
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 0);
  equal(r.reads.length, 0);
});

test('drawn Issues without a control are read for their buttons, bounded', async (t) => {
  const p = await render(
    t,
    card(1, '<button>Open</button><button disabled>Exclude</button>') + card(2, '') + card(3, '<button>Open</button>') +
      disabledPause,
  );
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 3);
  equal(await r.toggles.count(), 0);
  equal(r.reads.length, 2);
  equal(r.unread, 1);
  equal(r.reads[0]?.title, TITLES[0]);
  const names = r.reads[0]?.buttons?.map((b) => `${b.name}:${b.disabled}`);
  ok(names?.includes('Open:false') && names.includes('Exclude:true'), JSON.stringify(names));
  equal(r.reads[1]?.buttons?.length, 0);
});

test('one drawn Issue with a disabled control finds it', async (t) => {
  const p = await render(t, card(1, disabledPause));
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 1);
  equal(await r.toggles.count(), 1);
  ok(await r.toggles.first().isDisabled());
  equal(r.reads.length, 0);
});

test('several drawn Issues, each with a disabled control, find them all', async (t) => {
  const resume = '<button disabled>Resume</button>';
  const p = await render(t, card(1, disabledPause) + card(2, resume) + card(3, disabledPause));
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 3);
  const n = await r.toggles.count();
  equal(n, 3);
  for (let i = 0; i < n; i++) ok(await r.toggles.nth(i).isDisabled());
});

test('an Issue drawn after a delay is awaited', async (t) => {
  const p = await render(t, '');
  if (!p) return;
  // A page script, so the test needs no DOM types: draws the card 300 ms after the read starts.
  await p.evaluate(`setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(card(2, disabledPause))}; }, 300)`);
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 1);
  equal(r.drawn[0]?.title, TITLES[1]);
  equal(await r.toggles.count(), 1);
});
