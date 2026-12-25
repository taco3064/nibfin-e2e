// How the person view's `pending` marker is judged, on lists of text pieces and on markup drawn
// like the Dashboard's Issue element: a title link, a badge and a reason paragraph.
import { equal, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { checkPendingMarker, showsPendingMarker } from '../../scenarios/dashboard/pending-marker.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const OLD_REASON = 'No repair record covers this stop yet; see the pending comment';
const NEW_REASON = 'No current Nibfin comment explains this stop. To let Nibfin go on, use resume.';

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. */
async function launch(): Promise<BrowserContext> {
  // Its own short profile base, so it runs beside the other browser tests.
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-pending'), childEnv(process.env), {});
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

const badge = (text: string) => `<span><svg aria-hidden="true" width="8" height="8"></svg>${text}</span>`;
const reason = (text: string) => `<p>${text}</p>`;

/** An Issue element as the person view draws it: title link, stage track, then the given markers. */
const element = (markers: string, title = 'Fixture D') =>
  `<article><a href="#i">${title}</a><ol><li>Shape</li><li>Deliver</li><li>Done</li></ol>${markers}</article>`;

/** The element drawn from `body`; undefined when no browser could be launched. */
async function drawn(t: { skip(m: string): void }, body: string): Promise<Locator | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body>${body}</body></html>`);
  return page.locator('article');
}

test('a piece is a marker only when it is one whole badge text', () => {
  for (const text of ['Pending', 'Repairing', 'Waiting for your choice', 'Needs your action', ' needs YOUR action ', '等你選擇'])
    equal(showsPendingMarker(['Fixture', text]), true, text);
  for (const text of [OLD_REASON, NEW_REASON, 'Choose an option to act on', 'It needs your action soon', 'Pending comment'])
    equal(showsPendingMarker([text]), false, text);
  equal(showsPendingMarker([]), false);
});

const PASSING: [string, string][] = [
  ['"Needs your action" with the new reason', badge('Needs your action') + reason(NEW_REASON)],
  ['"Needs your action" with the old reason', badge('Needs your action') + reason(OLD_REASON)],
  ['"Pending" alone', badge('Pending')],
  ['"Pending" beside a reason link', `${badge('Pending')}<p><a href="#c">see the comment</a></p>`],
  ['"Repairing"', badge('Repairing') + reason(NEW_REASON)],
  ['"Waiting for your choice"', badge('Waiting for your choice') + reason(NEW_REASON)],
];

for (const [name, markers] of PASSING)
  test(`an element showing ${name} has its pending marker`, async (t) => {
    const el = await drawn(t, element(markers));
    if (el) await checkPendingMarker(el, 'D');
  });

const FAILING: [string, string][] = [
  ['only the old reason', element(reason(OLD_REASON))],
  ['only the new reason', element(reason(NEW_REASON))],
  ['"pending" only in the title', element('', 'Pending')],
  ['"pending" only in a link', element(`${reason('See')}<a href="#c"><span>Pending</span></a>`)],
  ['a reason with a state\'s words', element(reason('You can choose what to do, or it needs your action.'))],
  ['a badge that is not shown', element('<span style="display:none">Pending</span>')],
];

for (const [name, body] of FAILING)
  test(`an element showing ${name} has no pending marker`, async (t) => {
    const el = await drawn(t, body);
    if (el) await rejects(checkPendingMarker(el, 'D'), /^Error: R9\.2: expected a pending marker on fixture D; observed none; element text: "/);
  });

test('the failure quotes what the element showed', async (t) => {
  const el = await drawn(t, element(reason(NEW_REASON)));
  if (el)
    await rejects(checkPendingMarker(el, 'D'), {
      message: `R9.2: expected a pending marker on fixture D; observed none; element text: "Fixture D Shape Deliver Done ${NEW_REASON}"`,
    });
});
