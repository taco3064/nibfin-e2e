// dashboard-updates' reads of the Station view (scenarios/dashboard/support.ts `readRunnerRows`,
// `readStationNow`, `readStationView`), read in real Chrome: the Concurrent jobs card and every Running
// jobs item come back in one read that never waits for a missing element, so each busy-check poll judges
// fresh text (Proposal R9.23, R9.5, R1.14) instead of stalling for the page timeout.
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { guideInOrder, guideSteps, judgeRows, rowsWithin, slotRows, stationBusy, stationIdle } from '../../scenarios/dashboard/runner-checks.ts';
import type { JudgeRead } from '../../scenarios/dashboard/runner-checks.ts';
import { browserLaunchOptions, readLists, readRunnerRows, readStationNow, readStationView } from '../../scenarios/dashboard/support.ts';
import { localLog } from '../../scenarios/dashboard/updates.ts';
import { readCapacity } from '../../scenarios/site/live-capacity.ts';
import { childEnv } from '../../src/host/exec.ts';
import { setup } from './kit.ts';
import { jobId } from './nibfin-host.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Longer than any judge may take, like the scenarios' 15 s page timeout. */
const PAGE_TIMEOUT_MS = 30_000;

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome as visible-text.test.ts does, with its own short profile directory. */
async function launch(): Promise<BrowserContext> {
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-rows'), childEnv(process.env), {});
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
    page.setDefaultTimeout(PAGE_TIMEOUT_MS);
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

/** The Station view as the Dashboard draws it: no whitespace between adjacent elements. */
const CARD = (busy: number, items: string) =>
  `<section aria-label="Concurrent jobs"><p><span>${busy} busy of 2</span><span>Fixed</span></p>` +
  `<ul aria-label="Running jobs">${items}</ul></section>`;

test('a Running jobs item without an aria-current element is read and judged at once, its text standing in for the stage', async (t) => {
  const p = await render(
    t,
    CARD(1, '<li><span>claude</span><a href="#">o/sandbox#967</a><span>shape</span><span>for &lt;1m</span><span hidden>secret</span></li>'),
  );
  if (!p) return;
  const from = Date.now();
  const read = await readStationNow(p);
  const judged = await judgeRows(() => readStationNow(p), (r) => stationBusy(r, 967), Date.now);
  const took = Date.now() - from;
  ok(took < 5000, `the read and judge took ${took} ms, near the ${PAGE_TIMEOUT_MS} ms page timeout`);
  deepEqual(read, { count: '1 busy of 2 Fixed', running: [{ text: 'claude o/sandbox#967 shape for <1m', stage: '' }] });
  deepEqual(judged.misses, []);
  equal(judged.row, 'claude o/sandbox#967 shape for <1m');
});

test("an item's aria-current step is read as its stage", async (t) => {
  const p = await render(
    t,
    CARD(1, '<li>claude #967 <ol><li>Scope</li><li aria-current="step">Deliver</li></ol> 0:12</li>'),
  );
  if (!p) return;
  const { running } = await readStationNow(p);
  // The steps inside the item are part of it, not items of their own.
  deepEqual(running, [{ text: 'claude #967 Scope Deliver 0:12', stage: 'Deliver' }]);
  const judged = await judgeRows(() => readStationNow(p), (r) => stationBusy(r, 967), Date.now);
  deepEqual(judged.misses, ['stage not Shape (read: "Deliver")']);
});

test('a page with no Station card reads as none without waiting', async (t) => {
  const p = await render(t, '<p>no station yet</p>');
  if (!p) return;
  const from = Date.now();
  deepEqual(await readStationNow(p), { running: [] });
  ok(Date.now() - from < 5000);
});

test('a count the page completes partway through the window is judged on a fresh read within it', async (t) => {
  const p = await render(
    t,
    CARD(0, '<li id="r">claude #967</li>') +
      '<script>setTimeout(() => {' +
      'document.getElementById("r").textContent = "claude #967 Shape 0:02";' +
      'document.querySelector("section span").textContent = "1 busy of 2"; }, 1500);</script>',
  );
  if (!p) return;
  const reads: JudgeRead[] = [];
  const from = Date.now();
  const at = await rowsWithin({
    read: () => readStationNow(p),
    judge: (read) => stationBusy(read, 967),
    deadline: from + 8000,
    everyMs: 500,
    reads,
    now: Date.now,
    sleep: (n) => new Promise((r) => setTimeout(r, n)),
  });
  ok(at !== undefined && at - from < 8000, `seen at ${at}`);
  deepEqual(reads.at(-1)?.misses, []);
  deepEqual(reads[0]?.misses, ['the count shows 0 busy of 2', 'stage not Shape (read: none)', 'no time']);
});

test('after the job the card says 0 busy and the list names no item of E', async (t) => {
  const p = await render(t, CARD(0, ''));
  if (!p) return;
  deepEqual((await judgeRows(() => readStationNow(p), (r) => stationIdle(r, 967, 2), Date.now)).misses, []);
});

test("given E's Issue URL, each row says whether it links to it, with a query or fragment but not a longer number", async (t) => {
  const url = 'https://github.com/o/sandbox/issues/967';
  const p = await render(
    t,
    `<ul><li>a <a href="${url}">#967</a></li><li>b <a href="${url}?x=1">#967</a></li>` +
      `<li>c <a href="${url}#top">#967</a></li><li>d <a href="${url}0">#9670</a></li><li>e busy #967</li></ul>`,
  );
  if (!p) return;
  const rows = await readRunnerRows(p, url);
  deepEqual(
    rows.map((r) => r.link),
    [true, true, true, false, false],
  );
  deepEqual((await readRunnerRows(p))[0], { text: 'a #967', stage: '' });
});

test('rows are read inside a given region only', async (t) => {
  const p = await render(
    t,
    '<ul><li>o/r#1 busy</li></ul><section aria-labelledby="h"><h2 id="h">Capacity</h2>' +
      '<ul><li>Job 1 Busy</li><li>Job 2 Idle</li></ul></section>',
  );
  if (!p) return;
  deepEqual(await readRunnerRows(p.getByRole('region', { name: /^capacity$/i })), [
    { text: 'Job 1 Busy', stage: '' },
    { text: 'Job 2 Idle', stage: '' },
  ]);
  deepEqual(slotRows(await readRunnerRows(p)).map((r) => r.state), ['busy', 'idle']);
});

test('a Capacity region with hidden content is told apart from a shown one', async (t) => {
  const area = (body: string) => `<section aria-labelledby="h"><h2 id="h">Capacity</h2>${body}</section>`;
  const waiting = (old: string) =>
    area(`<div style="visibility:hidden" aria-hidden="true">${old}</div><p>Waiting for the current data…</p>`);
  const read = async (body: string) => {
    const p = await render(t, body);
    return p && readCapacity(p.getByRole('region', { name: /^capacity$/i }));
  };
  if (!(await render(t, ''))) return;
  deepEqual(await read(waiting('<ul><li>Job 1 Busy</li></ul>')), { state: 'hidden' });
  // A station with no cells draws only a sentence.
  deepEqual(await read(waiting('<p>No station is online.</p>')), { state: 'hidden' });
  // An element that is not displayed, and an empty one that is not visible, hide nothing.
  deepEqual(
    await read(area('<p style="display:none">old</p><span style="visibility:hidden"></span><ul><li>Job 1 Idle</li></ul>')),
    { state: 'shown', rows: [{ text: 'Job 1 Idle', stage: '' }] },
  );
  deepEqual(await read('<p>no area</p>'), { state: 'missing' });
});

test('the Station view is read with its cards, meter, running items and one section per provider', async (t) => {
  const p = await render(
    t,
    CARD(1, '<li>claude o/r#7 shape · 3m</li>') +
      '<section role="region" aria-labelledby="c"><h2 id="c">Claude</h2><span>Logged in</span></section>' +
      '<section role="region" aria-labelledby="x"><h2 id="x">Other</h2><span>Not logged in</span></section>' +
      '<div><div role="meter" aria-label="Memory budget" aria-valuenow="25" aria-valuemin="0" aria-valuemax="100"></div>' +
      '<p>2.0 GiB used of 8.0 GiB · Podman machine</p></div>' +
      '<section aria-label="Last 24 hours"><p>Peak 1 job at once, first at 10:00.</p>' +
      '<svg role="img" aria-label="Jobs running at once in the last 24 hours"></svg></section>' +
      '<span role="img" title="o/r#7 · shape · success · 10:00–10:08" aria-label="o/r#7 · shape · success · 10:00–10:08"></span>',
  );
  if (!p) return;
  const v = await readStationView(p, ['claude', 'other', 'absent']);
  deepEqual(v.sections, { claude: 'Claude Logged in', other: 'Other Not logged in', absent: undefined });
  equal(v.count, '1 busy of 2 Fixed');
  deepEqual(v.running, [{ text: 'claude o/r#7 shape · 3m', stage: '' }]);
  equal(v.chart, 'Peak 1 job at once, first at 10:00.');
  deepEqual(v.meter, { label: 'Memory budget', valueNow: '25', valueText: null, text: '2.0 GiB used of 8.0 GiB · Podman machine' });
  ok(v.text.includes('Peak 1 job at once'));
  deepEqual([...new Set((await p.locator('body').locator('[title], [aria-label]').evaluateAll((els) => els.flatMap((e) => [e.getAttribute('title') ?? '', e.getAttribute('aria-label') ?? '']))).map((l) => l.trim()).filter(Boolean))], [
    'Concurrent jobs',
    'Running jobs',
    'Memory budget',
    'Last 24 hours',
    'Jobs running at once in the last 24 hours',
    'o/r#7 · shape · success · 10:00–10:08',
  ]);
});

test('a view without a meter or cards reads them as none', async (t) => {
  const p = await render(t, '<p>No station on this machine</p>');
  if (!p) return;
  const v = await readStationView(p, []);
  deepEqual(v, { text: 'No station on this machine', sections: {}, running: [] });
});

test('the guide is read from its own list, not from the commands named elsewhere on the page', async (t) => {
  const p = await render(
    t,
    '<nav><ul><li>Station</li></ul></nav><p>gh nibfin init, then station add, then setup</p><ol>' +
      '<li><p>Run <code>gh nibfin setup</code> once</p><button>Set up…</button></li>' +
      '<li><p>Run <code>gh nibfin station add &lt;claude|other&gt;</code></p><ul><li>Add Claude…</li></ul></li>' +
      '<li><p>Run <code>gh nibfin init</code> in each repository</p></li></ol>',
  );
  if (!p) return;
  equal(guideInOrder(guideSteps(await readLists(p))), true);
});

/** Two running jobs of the Running jobs list as the Dashboard draws them: no whitespace between adjacent elements. */
const jobCards = (log: string) => {
  const item = (n: number, text: string) =>
    `<li><div><p>claude</p></div><div><a href="#">o/exec#${n}<span> (opens GitHub)</span></a>` +
    `<span> · shape · 3m</span></div><button onclick="document.getElementById('log').textContent='${text}';` +
    `document.querySelector('dialog').showModal()">Open log</button></li>`;
  return (
    `<section aria-label="Concurrent jobs"><p>2 busy of 3</p><ul aria-label="Running jobs">${item(70, 'another job')}${item(7, log)}</ul></section>` +
    '<dialog><h2>Job log</h2><pre id="log"></pre><button onclick="this.closest(\'dialog\').close()">Close</button></dialog>'
  );
};

test("a job's local log is opened from its own item of the Running jobs list, whose elements have no whitespace between them (R9.5)", async (t) => {
  const p = await render(t, jobCards('image ok agent started'));
  if (!p) return;
  const h = setup();
  h.nibfin.logs.set(jobId(1), 'image ok\nagent started\n');
  await localLog(h.kit, p, 7, jobId(1), []);
  equal(await p.locator('dialog').isVisible(), false);
});

test("a dialog with another job's log, and an item without a log control, fail R9.5 with what was shown", async (t) => {
  const waits = { logMs: 1000, drawMs: 1000 };
  const h = setup();
  h.nibfin.logs.set(jobId(1), 'image ok\nagent started\n');
  const other = await render(t, jobCards('some other log'));
  if (!other) return;
  await rejects(localLog(h.kit, other, 7, jobId(1), [], waits), /R9\.5: .*some other log.*not the first lines of the host log: "image ok agent started"/s);
  const bare = await render(t, '<ul aria-label="Running jobs"><li><p>claude</p><a href="#">o/exec#7</a></li></ul>');
  if (!bare) return;
  await rejects(localLog(h.kit, bare, 7, jobId(1), [], waits), /R9\.5: .*none; the item: "claude o\/exec#7"/s);
  await rejects(localLog(h.kit, bare, 8, jobId(1), [], waits), /R9\.5: .*no such item; the Running jobs items: "claude o\/exec#7"/s);
});

test('the card text leaves out the Running jobs list, so a title with Offline or Fixed marks nothing (R9.5)', async (t) => {
  const p = await render(t, CARD(1, '<li>claude o/r#7 Fixed offline mode · shape · 3m</li>'));
  if (!p) return;
  const { count, running } = await readStationNow(p);
  equal(count, '1 busy of 2 Fixed');
  deepEqual(running, [{ text: 'claude o/r#7 Fixed offline mode · shape · 3m', stage: '' }]);
});
