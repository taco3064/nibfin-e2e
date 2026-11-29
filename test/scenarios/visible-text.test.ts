// The scenarios' shared visible-text reader (scenarios/dashboard/visible-text.ts), read in real
// Chrome: element boundaries become spaces, so a repository name and its badges stay separate
// words (Proposal R9.16, R1.14); hidden text is left out and whitespace is collapsed and trimmed.
import { deepEqual, equal } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { inPage, visibleText, visibleTexts } from '../../scenarios/dashboard/visible-text.ts';
import type { ReadElement } from '../../scenarios/dashboard/visible-text.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`.
 * Its own short profile directory, because test files run in parallel, a profile admits one
 * browser, and Chrome aborts when its singleton socket path grows past 107 bytes.
 */
async function launch(): Promise<BrowserContext> {
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-text'), childEnv(process.env), {});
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

/** An entry drawn as the Dashboard draws one: no whitespace between the name and its badge elements. */
const BADGED =
  '<button id="e"><span>o/sandbox</span><span class="b">public</span><span class="b">admin</span>' +
  '<span class="b">Runs here</span></button>';

test('a name and the badge elements right after it read as separate words', async (t) => {
  const p = await render(t, BADGED);
  if (!p) return;
  equal(await visibleText(p.locator('#e')), 'o/sandbox public admin Runs here');
});

test('a name drawn as several text nodes of one element stays whole', async (t) => {
  const p = await render(t, '<p id="e"></p><script>const e = document.getElementById("e");' +
    'e.append("o", "/", "sandbox");</script>');
  if (!p) return;
  equal(await p.locator('#e').evaluate((el) => (el as unknown as ReadElement).childNodes.length), 3);
  equal(await visibleText(p.locator('#e')), 'o/sandbox');
});

test('text hidden by display, the hidden attribute or visibility is left out', async (t) => {
  const p = await render(
    t,
    '<div id="e">shown<span style="display:none">none</span><span hidden>attr</span>' +
      '<span style="visibility:hidden">invisible<b style="visibility:visible">back</b></span>' +
      '<p>inside<i style="display:none">nested</i> visible</p><script>var s = "script";</script>' +
      '<style>.x { color: red }</style></div>' +
      '<div id="gone" style="display:none"><span id="child">child</span></div>',
  );
  if (!p) return;
  equal(await visibleText(p.locator('#e')), 'shown back inside visible');
  equal(await visibleText(p.locator('#gone')), '');
  equal(await visibleText(p.locator('#child')), '');
});

test('whitespace runs and newlines are collapsed and trimmed', async (t) => {
  const p = await render(t, '<div id="e">\n   Repository \n\n\t <b>  o/x </b>   \n</div>');
  if (!p) return;
  equal(await visibleText(p.locator('#e')), 'Repository o/x');
});

test('a label prefers a non-empty aria-label, otherwise the visible text', async (t) => {
  const p = await render(
    t,
    `<button class="e" aria-label="  o/x  ">o/x<span>private</span></button>` +
      `<button class="e" aria-label="  ">o/y<span>public</span></button>${BADGED}`,
  );
  if (!p) return;
  const labels = await p
    .locator('button')
    .evaluateAll(inPage((els, _arg: unknown, read) => (els as ReadElement[]).map((el) => read.label(el))));
  deepEqual(labels, ['o/x', 'o/y public', 'o/sandbox public admin Runs here']);
});

test("a select's options read through the reader", async (t) => {
  const p = await render(
    t,
    '<select id="s"><option>  o/a  </option><optgroup label="g"><option selected>\n  o/b </option></optgroup>' +
      '</select><select id="h" style="display:none"><option>o/c</option></select>',
  );
  if (!p) return;
  deepEqual(await visibleTexts(p.locator('#s option')), ['o/a', 'o/b']);
  deepEqual(await visibleTexts(p.locator('#h option')), ['']);
  const selected = await p.locator('#s').evaluate(
    inPage((el, _arg: unknown, read) => {
      const option = (el as ReadElement & { selectedOptions: ArrayLike<ReadElement> }).selectedOptions[0];
      return option ? read.text(option) : '';
    }),
  );
  equal(selected, 'o/b');
});

test('locator reads and in-page reads give the same strings for the same elements', async (t) => {
  const p = await render(
    t,
    `<ul><li>${BADGED}</li><li>a\n  <em>b</em><span hidden>c</span></li><li style="visibility:hidden">d</li></ul>`,
  );
  if (!p) return;
  const items = p.locator('li');
  const inPageTexts = await items.evaluateAll(
    inPage((els, _arg: unknown, read) => (els as ReadElement[]).map((el) => read.text(el))),
  );
  deepEqual(inPageTexts, ['o/sandbox public admin Runs here', 'a b', '']);
  deepEqual(await visibleTexts(items), inPageTexts);
  equal(await visibleText(items), inPageTexts[0]);
});

test('an in-page read receives its argument and the reader together', async (t) => {
  const p = await render(t, '<div><span class="k">one</span><span class="k">two<i>three</i></span></div>');
  if (!p) return;
  const read = await p.locator('div').evaluate(
    inPage((root, sel: string, r) => Array.from((root as ReadElement).querySelectorAll(sel), (el) => r.text(el))),
    '.k',
  );
  deepEqual(read, ['one', 'two three']);
});

test('shown and ownText tell drawn elements with their own text apart', async (t) => {
  const p = await render(
    t,
    '<header><span id="a">Repo</span><div id="b"><span>child only</span></div>' +
      '<span id="c" style="visibility:hidden">hid</span><span id="d" style="display:none">none</span></header>',
  );
  if (!p) return;
  const flags = await p.locator('#a, #b, #c, #d').evaluateAll(
    inPage((els, _arg: unknown, read) =>
      (els as ReadElement[]).map((el) => `${el.getAttribute('id')}:${read.shown(el)}:${read.ownText(el)}`),
    ),
  );
  deepEqual(flags, ['a:true:true', 'b:true:false', 'c:false:true', 'd:false:true']);
});
