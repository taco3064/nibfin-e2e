// The Dashboard scenarios' waits for the page to draw (Proposal R9.34, R9.53, R1.14): a check
// continues as soon as the page shows what it needs, text that was already on the page does not
// end the wait, and a state that never appears ends at the bound with the check failing on the
// page or dialog text read then, never with a hang or a raw Playwright timeout.
import { equal, match, ok, throws } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { Checks } from '../../scenarios/lib/analysis.ts';
import type { ResolutionRecord } from '../../scenarios/lib/resolution.ts';
import { check, optionOfChoice, ownWordsIndex } from '../../scenarios/dashboard/checks.ts';
import { choiceName, openRepair } from '../../scenarios/dashboard/resolution.ts';
import type { Fixture } from '../../scenarios/dashboard/resolution.ts';
import { bodyText, browserLaunchOptions, registerIssueEngine } from '../../scenarios/dashboard/support.ts';
import { awaitText, countMatches, staleAfterClockMove } from '../../scenarios/dashboard/updates.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FAIL_READ = /not found|failed|error|cannot|could not|unable/i;
const OUTDATED = /outdated|stale|offline|disconnected|stopped|reconnect|not updating|lost/i;

test('countMatches counts every match across whitespace runs, as bodyText folds them', () => {
  equal(countMatches('Runner a  stopped\n\nRunner b stopped', OUTDATED), 2);
  equal(countMatches('data out \n of   date', /out of date/i), 1);
  equal(countMatches('stale stale', /stale/gi), 2);
  equal(countMatches('all good', OUTDATED), 0);
});

test('countMatches counts the reader-shaped text of a page like its whitespace-heavy form', () => {
  const STALE = /\b(stale|outdated)\b/i;
  equal(countMatches('Data stale Runner a outdated', STALE), countMatches('  Data\n\tstale \n\n Runner a   outdated\n', STALE));
  equal(countMatches('Data stale Runner a outdated', STALE), 2);
  equal(countMatches('Data stale', /Data stale/), countMatches('Data \n  stale', /Data stale/));
});

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome as `dashboard-confirm-wait.test.ts` does, with its own short profile directory. */
async function launch(name = 'tb-draw'): Promise<BrowserContext> {
  await registerIssueEngine();
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', name), childEnv(process.env), {});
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

/** A fresh page holding `body`; `script` runs in it once loaded. */
async function fake(body: string, script = ''): Promise<Page> {
  if (!page) throw new Error('no page');
  await page.setContent(`<!doctype html><html><body>${body}<script>${script}</script></body></html>`);
  return page;
}

/** `text` as a script string literal that cannot close the `<script>` element holding it. */
const literal = (text: string) => JSON.stringify(text).replace(/</g, '\\u003c');

const draw = (ms: number, html: string) =>
  `setTimeout(() => document.body.insertAdjacentHTML('beforeend', ${literal(html)}), ${ms});`;

test('text drawn after a delay ends the wait as soon as it is shown', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await fake('<main><h1>Repo</h1></main>', draw(1000, '<p>Repository not found</p>'));
  const from = Date.now();
  const text = await awaitText(p, FAIL_READ, 10_000);
  const ms = Date.now() - from;
  ok(ms >= 800 && ms < 5000, `waited ${ms} ms`);
  match(text, /Repository not found/);
});

test('text never drawn ends at the bound, and the check fails quoting the page text', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await fake('<main><h1>Repo</h1><p>Loading taco3064/none</p></main>');
  const from = Date.now();
  const text = await awaitText(p, FAIL_READ, 500);
  const ms = Date.now() - from;
  ok(ms >= 400 && ms < 4000, `waited ${ms} ms`);
  match(text, /Repo Loading taco3064\/none/);
  throws(
    () => check(FAIL_READ.test(text), 'R9.34', 'a failed read of a missing repository marked as a failure', text.slice(0, 300)),
    /^Error: R9\.34: expected a failed read of a missing repository marked as a failure; observed .*Loading taco3064\/none/,
  );
});

test('the wait keeps polling while the page clock is installed', async (t) => {
  if (skipped) return t.skip(skipped);
  if (!page) throw new Error('no page');
  const p = page;
  await p.clock.install();
  try {
    await fake('<main><p>Updated just now</p></main>', draw(60 * 60_000, '<p>Data is stale</p>'));
    const early = await bodyText(p);
    // The page timer fires only when the clock moves, a second after the wait started.
    const moved = new Promise<void>((resolve, reject) =>
      setTimeout(() => p.clock.fastForward('02:00:00').then(resolve, reject), 1000),
    );
    const from = Date.now();
    const STALE = /\b(stale|outdated)\b/i;
    const text = await awaitText(p, STALE, 10_000, countMatches(early, STALE));
    const ms = Date.now() - from;
    await moved;
    ok(ms >= 800 && ms < 6000, `waited ${ms} ms`);
    match(text, /Data is stale/);
  } finally {
    // A fresh page, so later tests run on the real clock.
    page = await context?.newPage();
    page?.setDefaultTimeout(5000);
    await p.close();
  }
});

test('a match already on the page does not end the wait; only a new one does', async (t) => {
  if (skipped) return t.skip(skipped);
  const row = '<ul><li>Issue #4 Runner stopped yesterday</li></ul>';
  let p = await fake(row, draw(1000, '<p>Disconnected from the server</p>'));
  const before = countMatches(await bodyText(p), OUTDATED);
  equal(before, 1);
  let from = Date.now();
  let text = await awaitText(p, OUTDATED, 10_000, before);
  let ms = Date.now() - from;
  ok(ms >= 800 && ms < 5000, `waited ${ms} ms for the new match`);
  match(text, /Disconnected/);

  p = await fake(row);
  from = Date.now();
  text = await awaitText(p, OUTDATED, 500, before);
  ms = Date.now() - from;
  ok(ms >= 400 && ms < 4000, `waited ${ms} ms with no new match`);
  match(text, /Runner stopped yesterday/);
});

test('a match drawn as adjacent elements ends the wait, and counts the same in the baseline', async (t) => {
  if (skipped) return t.skip(skipped);
  const STALE = /\bstale\b/i;
  let p = await fake('<main><p>Updated just now</p></main>', draw(1000, '<p><span>Data</span><span>stale</span></p>'));
  let from = Date.now();
  let text = await awaitText(p, STALE, 10_000, countMatches(await bodyText(p), STALE));
  let ms = Date.now() - from;
  ok(ms >= 800 && ms < 5000, `waited ${ms} ms`);
  match(text, /Data stale/);

  // Already on the page: the baseline counts it, so it does not end a later wait.
  p = await fake('<main><p><span>Data</span><span>stale</span></p></main>');
  const before = countMatches(await bodyText(p), STALE);
  equal(before, 1);
  from = Date.now();
  text = await awaitText(p, STALE, 500, before);
  ms = Date.now() - from;
  ok(ms >= 400 && ms < 4000, `waited ${ms} ms with no new match`);
  match(text, /Data stale/);
});

test('hidden text that matches neither ends the wait nor counts in the baseline', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await fake(
    '<main><p>Updated just now</p></main>',
    draw(
      200,
      '<p style="display:none">Data stale</p><p hidden>Data stale</p><p style="visibility:hidden">Data stale</p>',
    ),
  );
  const STALE = /\bstale\b/i;
  equal(countMatches(await bodyText(p), STALE), 0);
  const from = Date.now();
  const text = await awaitText(p, STALE, 1000);
  const ms = Date.now() - from;
  ok(ms >= 900 && ms < 5000, `waited ${ms} ms`);
  equal(countMatches(text, STALE), 0);
  match(text, /Updated just now/);
  equal(countMatches(await bodyText(p), STALE), 0);
});

const fixture: Fixture = { name: 'product-decision', n: 7, title: '[e2e #966] Dashboard fixture R' };
const record: ResolutionRecord = {
  id: 4242,
  url: 'https://github.com/o/r/issues/7#issuecomment-4242',
  key: 'repair',
  at: 0,
  body: 'Class: 產品決策\nCause: the Issue leaves the storage format open',
  class: 'product-decision',
  cause: 'the Issue leaves the storage format open',
  options: [],
  nextSteps: false,
};

/** An Issue element whose 「排除」 button opens an empty dialog that draws `inner` after `ms` (never when `ms` is undefined). */
async function repairPage(ms: number | undefined, inner: string): Promise<Page> {
  const fill =
    ms === undefined
      ? ''
      : `setTimeout(() => { d.innerHTML = ${literal(inner)}; }, ${ms});`;
  return fake(
    `<article><h3>${fixture.title}</h3><a href="https://github.com/o/r/issues/7">#7</a>
      <button>Pause</button><button id="repair">排除</button></article>`,
    `document.getElementById('repair').addEventListener('click', () => {
       const d = document.createElement('div');
       d.setAttribute('role', 'dialog');
       d.textContent = 'Loading…';
       document.body.appendChild(d);
       ${fill}
     });`,
  );
}

const header =
  '<h2>排除</h2><p>產品決策</p><p>the Issue leaves the storage format open</p>' +
  '<button>Open log</button>' +
  '<a href="https://github.com/o/r/issues/7#issuecomment-4242">Record</a>';

test('the 「排除」 dialog drawn after a delay passes its R9.53 header checks', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await repairPage(1000, header);
  const c = new Checks();
  const { text } = await openRepair(p, c, fixture, record, 10_000);
  const out = c.outcome('shown');
  equal(out.status, 'passed', out.reason);
  match(text, /產品決策/);
});

test('the 「排除」 dialog opens the run record by any link or button named after it, never by the record comment alone', async (t) => {
  if (skipped) return t.skip(skipped);
  const judged = async (way: string) => {
    const c = new Checks();
    await openRepair(await repairPage(0, header.replace('<button>Open log</button>', way)), c, fixture, record, 500);
    return c.outcome('shown');
  };
  equal((await judged('<a href="https://github.com/o/r/actions/runs/99">Latest run</a>')).status, 'passed');
  // A label without a link or button opens nothing.
  for (const way of ['<span>Latest run</span>', '<a>Latest run</a>', '<a href="https://github.com/o/r/issues/7#issuecomment-4242">Run record</a>'])
    match((await judged(way)).reason, /R9\.53: the 「排除」 dialog of #7 has no link or button that opens a run record or log/);
});

const JOB = '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9';

test('the 「排除」 dialog accepts an opener named by a job id or 執行紀錄, never plain text or the record comment', async (t) => {
  if (skipped) return t.skip(skipped);
  const judged = async (way: string, rec: ResolutionRecord = record) => {
    const c = new Checks();
    await openRepair(await repairPage(0, header.replace('<button>Open log</button>', way)), c, fixture, rec, 500);
    return c.outcome('shown');
  };
  for (const way of [
    `<button>Job ${JOB}</button>`,
    `<a href="https://example.test/jobs/1">Job ${JOB}</a>`,
    '<a href="https://example.test/jobs/1">執行紀錄</a>',
    '<button>紀錄</button>',
  ])
    equal((await judged(way)).status, 'passed', way);
  const withJob = { ...record, body: `${record.body}\nRun: job ${JOB}` };
  equal((await judged(`<button>${JOB}</button>`, withJob)).status, 'passed');
  const opener = /R9\.53: the 「排除」 dialog of #7 has no link or button that opens a run record or log/;
  for (const way of [
    '<a href="https://github.com/o/r/issues/7#issuecomment-4242">執行紀錄</a>',
    '<span>執行紀錄</span>',
    `<span>Job ${JOB}</span>`,
  ])
    match((await judged(way)).reason, opener, way);
});

test('the R9.53 opener failure lists the links and buttons the dialog showed', async (t) => {
  if (skipped) return t.skip(skipped);
  const c = new Checks();
  await openRepair(await repairPage(0, header.replace('<button>Open log</button>', '<button>Close</button>')), c, fixture, record, 500);
  const reason = c.outcome('shown').reason ?? '';
  match(reason, /opens a run record or log; the dialog shows links: "Record \(https:\/\/github\.com\/o\/r\/issues\/7#issuecomment-4242\)"; buttons: "Close"/);
  const none = new Checks();
  await openRepair(await repairPage(undefined, header), none, fixture, record, 500);
  match(none.outcome('shown').reason ?? '', /the dialog shows no link or button/);
});

test('a dialog that never draws its header fails R9.53 at the bound, quoting the dialog text', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await repairPage(undefined, header);
  const c = new Checks();
  const from = Date.now();
  await openRepair(p, c, fixture, record, 500);
  const ms = Date.now() - from;
  ok(ms < 6000, `returned after ${ms} ms`);
  const out = c.outcome('shown');
  equal(out.status, 'failed');
  match(out.reason, /R9\.53: the 「排除」 dialog of #7 shows class none, not the record's product-decision; dialog: "Loading…"/);
  match(out.reason, /R9\.53: the 「排除」 dialog of #7 has no link or button that opens a run record or log/);
  match(out.reason, /R9\.53: the 「排除」 dialog of #7 has no link to the record comment/);
});

test('each 等你選擇 choice is named apart from its neighbours, so R9.54 finds its option and the own-words reply', async (t) => {
  if (skipped) return t.skip(skipped);
  // No whitespace between the elements: raw textContent would read "Option 1Keep JSONrecommended" and "Otherreply".
  const p = await fake(
    '<div role="dialog">' +
      '<label><input type="radio" name="o" checked><span>Option 1</span><span>Keep JSON</span><b>recommended</b><i style="display:none">hidden note</i></label>' +
      '<label><input type="radio" name="o"><span>2</span><span>Use SQLite</span></label>' +
      '<label><input type="radio" name="o"><span>Other</span><span>reply</span></label>' +
      '<div><input type="radio" name="o" aria-label="  Write your own   reply "><span>beside</span></div>' +
      '</div>',
  );
  const radios = p.getByRole('radio');
  const names: string[] = [];
  for (let i = 0; i < (await radios.count()); i++) names.push(await choiceName(radios.nth(i)));
  equal(JSON.stringify(names), JSON.stringify(['Option 1 Keep JSON recommended', '2 Use SQLite', 'Other reply', 'Write your own reply']));
  const options = [
    { n: 1, text: 'Keep JSON', recommended: true, line: '1. Keep JSON (recommended)' },
    { n: 2, text: 'Use SQLite', recommended: false, line: '2. Use SQLite' },
  ];
  equal(optionOfChoice(names[0] ?? '', options), 1);
  equal(optionOfChoice(names[1] ?? '', options), 2);
  equal(ownWordsIndex(names.slice(0, 3).map((name) => ({ name })), { options }), 2);
});

/** A page whose script arms `ms` timer that marks a freshness element stale, as the Dashboard's indicator does. */
const freshnessPage = (ms: number) =>
  `<!doctype html><html><body><main><p>Data from 05:12:30</p>
    <span data-slot="freshness" data-state="current">Current</span></main>
    <script>setTimeout(() => {
      const f = document.querySelector('[data-slot="freshness"]');
      f.dataset.state = 'stale'; f.textContent = 'Stale: over 5 minutes old';
    }, ${ms});</script></body></html>`;

test('a page timer armed after a clock installed before the load fires when the clock moves, and a failure names the freshness state', async (t) => {
  if (skipped) return t.skip(skipped);
  const own = await launch('tb-clock');
  try {
    const p = own.pages()[0] ?? (await own.newPage());
    p.setDefaultTimeout(5000);
    const clock = { installedAt: Date.now(), loadAt: 0 };
    await p.clock.install();
    clock.loadAt = Date.now();
    await p.setContent(freshnessPage(5 * 60_000));
    const moved = await staleAfterClockMove(p, clock, 5000);
    equal(moved.stale, true, moved.observed);
    match(moved.observed, /data-state="stale"/);

    await p.setContent(freshnessPage(3 * 60 * 60_000));
    const kept = await staleAfterClockMove(p, clock, 1000);
    equal(kept.stale, false);
    match(kept.observed, /freshness element "Current" data-state="current"/);
    match(kept.observed, /page clock installed \d+ ms before the Dashboard load began/);
  } finally {
    await own.close().catch(() => {});
  }
});
