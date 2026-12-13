// What issue-closed-run reads in the Dashboard's page (Proposal R9.76): the colour the "Run colors"
// list gives to "Failed", and the colours and text of a run's bar and row, on markup drawn like the
// Dashboard's.
import { deepEqual, equal, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { drawnColours, failedColours } from '../../scenarios/dashboard/issue-closed-colours.ts';
import { colourProblem, shownProblem } from '../../scenarios/dashboard/issue-closed-checks.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { runRowParts } from '../../scenarios/dashboard/views.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. */
async function launch(): Promise<BrowserContext> {
  // Its own short profile base, so it runs beside the other browser tests.
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-closed'), childEnv(process.env), {});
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

const STYLE =
  '<style>:root{--danger:rgb(200, 0, 0);--muted:rgb(90, 90, 90)}body{color:rgb(10, 10, 10)}' +
  '.bar{display:inline-block;width:6px;height:12px}.bg-danger{background:var(--danger)}' +
  '.bg-muted{background:var(--muted)}.text-danger{color:var(--danger)}.edge-danger{border:1px solid var(--danger)}' +
  '.idle{border:0 solid var(--danger)}</style>';

const LEGEND =
  '<ul aria-label="Run colors" style="color:var(--muted)">' +
  '<li><span aria-hidden="true"><span class="bar bg-muted"></span></span>Succeeded</li>' +
  '<li><span aria-hidden="true"><span class="bar bg-danger"></span></span>Failed</li></ul>';

async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><head>${STYLE}</head><body><main>${body}</main></body></html>`);
  return page;
}

test('the "Failed" colour is that of its swatch, not of its name', async (t) => {
  const p = await render(t, LEGEND);
  if (!p) return;
  deepEqual(await failedColours(p), ['rgb(200, 0, 0)']);
  await p.setContent('<ul aria-label="Other"><li>Failed</li></ul>');
  deepEqual(await failedColours(p), []);
});

test('the "Failed" colour is waited for, for a bounded time, until the "Run colors" list is drawn', async (t) => {
  const p = await render(
    t,
    `<div id="slot"></div><script>setTimeout(() => {
      document.getElementById('slot').innerHTML = ${JSON.stringify(LEGEND)};
    }, 300)</script>`,
  );
  if (!p) return;
  deepEqual(await failedColours(p, 5000), ['rgb(200, 0, 0)']);
  await p.setContent('<p>Reading runs…</p>');
  const started = Date.now();
  deepEqual(await failedColours(p, 300), []);
  ok(Date.now() - started >= 250);
});

test('a bar or row drawn in the "Failed" colour by background, text or border is found', async (t) => {
  const p = await render(
    t,
    `${LEGEND}<span class="bar bg-muted" id="neutral"></span><span class="bar bg-danger" id="bar"></span>` +
      '<div id="text"><span class="text-danger">Stopped</span></div><div id="border" class="edge-danger">x</div>' +
      '<div id="quiet" class="idle"><span>Stopped</span><span class="text-danger" hidden>x</span></div>',
  );
  if (!p) return;
  const failed = await failedColours(p);
  const shares = async (id: string) => colourProblem(id, await drawnColours(p.locator(`#${id}`)), failed);
  for (const id of ['bar', 'text', 'border']) ok(await shares(id), id);
  for (const id of ['neutral', 'quiet']) equal(await shares(id), undefined, id);
});

test('a run row of the stopped run reads as the neutral stop with its badges and hidden labels', async (t) => {
  const badge = (label: string, text: string) =>
    `<span><span style="position:absolute;clip:rect(0 0 0 0)">${label}: </span>${text}</span>`;
  const p = await render(
    t,
    `<ul><li>shape${badge('Status', 'completed')}${badge('Conclusion', 'Stopped: Issue closed')}<time>12 Dec 2026</time></li></ul>`,
  );
  if (!p) return;
  const [parts = []] = await runRowParts(p.locator('li'));
  equal(shownProblem('the row', parts.join(' ')), undefined);
});
