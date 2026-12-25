// Which Issues dashboard-views takes the person view's page to list (Proposal R9.1): an Issue named
// only as a blocker inside another Issue's element is not listed.
import { deepEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { visibleHrefs } from '../../scenarios/dashboard/views.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. */
async function launch(): Promise<BrowserContext> {
  // Its own short profile base, so it runs beside the other browser tests.
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-links'), childEnv(process.env), {});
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

const url = (n: number) => `https://github.com/o/exec/issues/${n}`;
const link = (n: number) => `<a href="${url(n)}">#${n}</a>`;

test('a blocker link in an entry nested inside another Issue does not list its Issue', async (t) => {
  if (!page) return t.skip(skipped);
  await page.setContent(`<!doctype html><html><body><main><ul>
    <li>repository<ul>
      <li>One ${link(1)}<p>Waiting on</p><ul><li>${link(2)}</li></ul></li>
      <li role="listitem">Three ${link(3)}</li>
      <li style="display:none">Four ${link(4)}</li>
    </ul></li>
  </ul><div>${link(5)}</div></main></body></html>`);
  deepEqual([...(await visibleHrefs(page))].sort(), [url(1), url(3), url(5)]);
});
