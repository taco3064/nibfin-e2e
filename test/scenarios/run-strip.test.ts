// The Dashboard scenarios' run-strip wait (Proposal R9.19, R9.2): an Issue element whose run
// strip is still loading is judged once it has loaded, and a missing run control says whether
// the strip was still loading or finished loading without one.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { browserLaunchOptions, issueElement, registerIssueEngine } from '../../scenarios/dashboard/support.ts';
import {
  issueFeatures,
  runConclusion,
  runRowParts,
  runStrip,
  runsMissing,
  stoppedShownAsFailure,
  textPieces,
} from '../../scenarios/dashboard/views.ts';
import type { Issue } from '../../scenarios/dashboard/github.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const URL_A = 'https://github.com/o/r/issues/1';
const A = '[e2e #298] Dashboard fixture A';
const issueA: Issue = {
  id: 1,
  node_id: 'I_1',
  number: 1,
  title: A,
  state: 'open',
  html_url: URL_A,
  labels: [],
  repo: 'o/r',
};
const WAIT = { timeoutMs: 1500, everyMs: 100 };

const card = (strip: string, title?: string, blocker?: string) =>
  `<article><h3>${title === undefined ? A : `<a href="${URL_A}">${title}</a>`}</h3><a href="${URL_A}">#1</a>` +
  `<ol><li>Shape</li><li>Deliver</li><li>Done</li></ol><div id="strip">${strip}</div>` +
  `${blocker === undefined ? '' : `<p>Waiting on <a href="https://github.com/o/r/issues/9">#9 ${blocker}</a></p>`}` +
  `<button>Resume</button></article>`;

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. */
async function launch(): Promise<BrowserContext> {
  await registerIssueEngine();
  // Its own profile, so it can run beside the other browser tests. The name stays short:
  // Chrome puts its singleton socket under `<base>/tmp`, and a Unix socket path longer than
  // 107 bytes (as in a CI checkout under /home/runner/work/...) makes Chrome abort at launch.
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-strip'), childEnv(process.env), {});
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

test('a strip that loads shortly after is judged to offer its runs', async (t) => {
  const p = await render(
    t,
    `${card('<span>Reading runs…</span>')}<script>setTimeout(() => {
      document.getElementById('strip').innerHTML = '<button>Latest run: success</button>';
    }, 300)</script>`,
  );
  if (!p) return;
  const el = issueElement(p, A);
  const s = await runStrip(el, WAIT);
  equal(s.state, 'shown');
  ok(s.strip, 'the strip button');
  ok(s.waitedMs < WAIT.timeoutMs, `waited ${s.waitedMs} ms`);
  equal((await issueFeatures(el, issueA, s)).runs, true);
});

for (const [what, strip] of [
  ['loading text', '<span>Reading runs…</span>'],
  ['an aria-busy marker', '<span aria-busy="true"></span>'],
] as const) {
  test(`a strip that keeps loading fails as still loading (${what})`, async (t) => {
    const p = await render(t, card(strip));
    if (!p) return;
    const el = issueElement(p, A);
    const s = await runStrip(el, WAIT);
    equal(s.state, 'loading');
    equal(s.strip, undefined);
    ok(s.waitedMs >= WAIT.timeoutMs, `waited ${s.waitedMs} ms`);
    match(runsMissing(s), /still loading after \d+ s/);
    const feats = await issueFeatures(el, issueA, s);
    equal(feats.runs, false);
    ok(feats.track && feats.toggle && feats.link, JSON.stringify(feats));
  });
}

test('an element with no loading state and no run control fails at once as having no run control', async (t) => {
  const p = await render(t, card(''));
  if (!p) return;
  const s = await runStrip(issueElement(p, A), WAIT);
  equal(s.state, 'none');
  ok(s.waitedMs < WAIT.timeoutMs / 2, `waited ${s.waitedMs} ms`);
  match(runsMissing(s), /finished loading with no run control/);
});

test('a strip already shown is judged on the first read, and unrelated loading text does not hold it', async (t) => {
  const p = await render(t, card('<button>Latest run: failure</button><span>Loading avatars</span>'));
  if (!p) return;
  const s = await runStrip(issueElement(p, A), WAIT);
  equal(s.state, 'shown');
  ok(s.waitedMs < WAIT.timeoutMs / 2, `waited ${s.waitedMs} ms`);
});

test('a run link alone offers the runs but is not the clickable strip', async (t) => {
  const p = await render(t, card('<a href="https://github.com/o/r/actions/runs/7">Latest run</a>'));
  if (!p) return;
  const el = issueElement(p, A);
  const s = await runStrip(el, WAIT);
  equal(s.state, 'shown');
  equal(s.strip, undefined);
  equal((await issueFeatures(el, issueA, s)).runs, true);
});

test('a strip that swaps from loading to its controls between the reads of one poll is judged shown', async () => {
  // A fake element whose content swaps right after the first control count, which a real
  // browser cannot time between two Playwright calls.
  let swapped = false;
  const controls = {
    or: () => controls,
    and: () => controls,
    first: () => controls,
    count: async () => {
      if (swapped) return 1;
      swapped = true;
      return 0;
    },
  };
  const fake = {
    getByRole: () => controls,
    locator: () => ({ count: async () => (swapped ? 0 : 1), evaluateAll: async () => [] }),
    getAttribute: async () => null,
    first: () => ({ evaluate: async () => (swapped ? 'Latest run: success' : 'Reading runs…') }),
  } as unknown as Locator;
  const s = await runStrip(fake, WAIT);
  equal(s.state, 'shown');
  ok(s.waitedMs < WAIT.timeoutMs, `waited ${s.waitedMs} ms`);
});

/** A title with "Runner" in it, as the hold fixture's has. */
const HOLD = 'e2e hold: keep one Runner slot busy for 240 s';
/** Draws the strip's button shortly after the page is rendered. */
const LATER = `<script>setTimeout(() => {
  document.getElementById('strip').innerHTML =
    '<button aria-label="Run history of #1 (2 runs)" onclick="this.dataset.clicked = 1">runs</button>';
}, 300)</script>`;

for (const [what, title, blocker] of [
  ['title link', HOLD, undefined],
  ['blocker link', 'Fixture', HOLD],
] as const) {
  test(`a ${what} naming "Runner" does not end the wait while the runs load`, async (t) => {
    const p = await render(t, card('<span>Reading runs…</span>', title, blocker) + LATER);
    if (!p) return;
    const el = issueElement(p, title);
    const s = await runStrip(el, WAIT);
    equal(s.state, 'shown');
    ok(s.strip, 'the strip button');
    await s.strip.click();
    equal(await el.locator('#strip button').getAttribute('data-clicked'), '1');
  });
}

test('an Issue titled with "Runner" whose runs keep loading is still loading, and one with no control has none', async (t) => {
  for (const [strip, state] of [
    ['<span>Reading runs…</span>', 'loading'],
    ['', 'none'],
  ] as const) {
    const p = await render(t, card(strip, HOLD, HOLD));
    if (!p) return;
    equal((await runStrip(issueElement(p, HOLD), WAIT)).state, state);
  }
});

test('a title that reads like loading runs does not hold the wait', async (t) => {
  const title = 'Stop loading runs twice';
  const p = await render(t, card('', title));
  if (!p) return;
  const s = await runStrip(issueElement(p, title), WAIT);
  equal(s.state, 'none');
  ok(s.waitedMs < WAIT.timeoutMs / 2, `waited ${s.waitedMs} ms`);
});

/** A run row whose conclusion badge sits right before the start time and repository, as the Dashboard draws it; a Nibfin job has no link. */
const runRow = (badge: string) =>
  `<li><span style="position:absolute;clip:rect(0 0 0 0)">Conclusion:</span><span>${badge}</span>` +
  `<time>28 Nov 2026, 10:00</time><span>o/r</span></li>`;

test('each run row without a link reads its conclusion as a word of its own, next to the start time (R9.1)', async (t) => {
  const badges = ['success', 'failure', 'cancelled', 'skipped', 'in progress', 'Queued'];
  const p = await render(t, `<ul>${badges.map(runRow).join('')}<li><span>Done</span><time>28 Nov 2026, 10:00</time></li></ul>`);
  if (!p) return;
  const rows = await runRowParts(p.locator('li'));
  equal(rows[0]?.[0], 'Conclusion: success 28 Nov 2026, 10:00 o/r');
  deepEqual(rows.map(runConclusion), [
    'success',
    'failure',
    'cancelled',
    'skipped',
    'in progress',
    'in progress',
    'unknown:Done 28 Nov 2026, 10:00',
  ]);
});

test('drawn rows of a run stopped by its closed Issue read as stopped, or as a failure when they say so (R9.76)', async (t) => {
  const p = await render(t, `<ul>${['Stopped: Issue closed', '已停止：Issue 已關閉', 'failure'].map(runRow).join('')}</ul>`);
  if (!p) return;
  const rows = await runRowParts(p.locator('li'));
  deepEqual(rows.map(runConclusion), ['stopped', 'stopped', 'failure']);
  deepEqual(stoppedShownAsFailure(rows), []);
  const failed = await render(t, `<ul>${runRow('<span>ISSUE_CLOSED</span> <span>failure</span>')}</ul>`);
  if (!failed) return;
  equal(stoppedShownAsFailure(await runRowParts(failed.locator('li'))).length, 1);
});

test('a run row leaves out hidden text (R9.1)', async (t) => {
  const p = await render(t, `<ul><li><span hidden>failure</span><span>success</span><button>Open log</button></li></ul>`);
  if (!p) return;
  deepEqual((await runRowParts(p.locator('li'))).map(runConclusion), ['success']);
});

test('text pieces split a heading from its list and keep one paragraph whole (R9.2, R9.7)', async (t) => {
  const p = await render(t, `<div id="b"><p>Waiting on</p><ul><li>#1 A</li></ul></div>` +
    `<div id="f"><p>Waiting on <a>#1 A</a> <a>#9 P</a></p><p hidden>Waiting on #3 C</p>` +
    `<p style="visibility:hidden">Waiting on #4 D</p></div>`);
  if (!p) return;
  deepEqual(await textPieces(p.locator('#b')), ['Waiting on', '#1 A']);
  // The paragraph is one piece; its links, which hold text of their own, follow as pieces of their
  // own, while the hidden paragraphs give none.
  deepEqual(await textPieces(p.locator('#f')), ['Waiting on #1 A #9 P', '#1 A', '#9 P']);
});
