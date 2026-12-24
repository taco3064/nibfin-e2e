// What dashboard-views reads in the Dashboard's page around the person view's list (Proposal R9.14):
// its notes about the list, its sandbox Issue links and its Refresh button.
import { deepEqual, equal, match } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { readDrawnList, refreshList } from '../../scenarios/dashboard/person-compare.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. */
async function launch(): Promise<BrowserContext> {
  // Its own short profile base, so it runs beside the other browser tests.
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-person'), childEnv(process.env), {});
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

const link = (repo: string, n: number) => `<a href="https://github.com/${repo}/issues/${n}">#${n}</a>`;
const LIST = `<ul><li>Issue one ${link('o/exec', 1)}</li><li>${link('o/other', 9)}</li></ul>`;

async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body><main>${body}</main></body></html>`);
  return page;
}

const read = (p: Page, rendered: () => Promise<[]> = async () => []) => readDrawnList(p, ['o/exec'], rendered);

test('a page without a note gives a list that can be relied on', async (t) => {
  const p = await render(t, LIST);
  if (!p) return;
  deepEqual(await read(p), { listed: [], unreliable: [], truncated: [] });
});

test('each note of the page is told apart', async (t) => {
  const p = await render(t, LIST);
  if (!p) return;
  const notes: [string, RegExp][] = [
    ['<p>Issue search failed: <code>CODE</code></p>', /the Issue search failed/],
    ['<p>Status could not be read: CODE</p>', /the status could not be read/],
    ['<p>Refresh failed: CODE</p>', /the refresh failed/],
    ['<p>Reading your Issues…</p>', /still being read/],
  ];
  for (const [note, says] of notes) {
    await render(t, note + LIST);
    const found = await read(p);
    match(found.unreliable.join(), says);
    deepEqual(found.truncated, []);
  }
  await render(t, `<p>GitHub's search returns at most 1,000 Issues; some are not listed.</p>${LIST}`);
  const found = await read(p);
  deepEqual(found.unreliable, []);
  match(found.truncated.join(), /truncated/);
});

test("an Issue title with a note's words, or a hidden note, is not a note", async (t) => {
  const p = await render(
    t,
    `<h3>Why the page says Refresh failed: twice</h3><a href="https://github.com/o/exec/issues/2">Issue search failed: fix it</a>` +
      `<p style="display:none">Refresh failed: CODE</p>${LIST}`,
  );
  if (!p) return;
  deepEqual((await read(p)).unreliable, []);
});

test('a list that changes while it is read is not relied on', async (t) => {
  const p = await render(t, LIST);
  if (!p) return;
  const added = await read(p, async () => {
    await p.evaluate(`document.querySelector('ul').innerHTML += ${JSON.stringify(`<li>${link('o/exec', 3)}</li>`)}`);
    return [];
  });
  deepEqual(added.unreliable, ['the list changed while it was read']);
  const elsewhere = await read(p, async () => {
    await p.evaluate(`document.querySelector('ul').innerHTML += ${JSON.stringify(`<li>${link('o/other', 4)}</li>`)}`);
    return [];
  });
  deepEqual(elsewhere.unreliable, []);
});

test('Refresh waits until the button is enabled again, for a bounded time', async (t) => {
  const button = (script: string) => `<button>Refresh</button><script>{ const b = document.querySelector('button');
    b.onclick = () => { b.disabled = true; b.textContent = 'Refreshing…'; ${script} }; }</script>`;
  const p = await render(t, button(`setTimeout(() => { b.disabled = false; b.textContent = 'Refresh'; }, 300);`));
  if (!p) return;
  equal(await refreshList(p, 3000), undefined);
  await render(t, button(''));
  match((await refreshList(p, 700)) ?? '', /did not end/);
  await render(t, '<button disabled>Refresh</button>');
  match((await refreshList(p, 700)) ?? '', /could not be clicked/);
});
