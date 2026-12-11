// dashboard-updates' Runner-row read (scenarios/dashboard/support.ts `readRunnerRows`), read in
// real Chrome: every Runner row's text and `aria-current` stage come back in one read that never
// waits for a missing stage element, so each busy-check poll judges fresh text (Proposal R9.23,
// R9.5, R1.14) instead of stalling for the page timeout.
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { busyRow, guideInOrder, guideSteps, judgeRows, rowsWithin, slotRows } from '../../scenarios/dashboard/runner-checks.ts';
import type { JudgeRead } from '../../scenarios/dashboard/runner-checks.ts';
import { browserLaunchOptions, labelTexts, readLists, readRunnerRows, readRunnerView } from '../../scenarios/dashboard/support.ts';
import { localLog } from '../../scenarios/dashboard/updates.ts';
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

test('a Runner row without an aria-current element is read and judged at once, its text standing in for the stage', async (t) => {
  const p = await render(
    t,
    '<ul><li><span>claude-1</span><span>Busy</span><a href="#">o/sandbox#967</a><span>shape</span>' +
      '<span>for &lt;1m</span><span hidden>secret</span></li><li>claude-2 idle</li></ul>',
  );
  if (!p) return;
  const from = Date.now();
  const rows = await readRunnerRows(p);
  const judged = await judgeRows(() => readRunnerRows(p), (r) => busyRow(r, 967), Date.now);
  const took = Date.now() - from;
  ok(took < 5000, `the read and judge took ${took} ms, near the ${PAGE_TIMEOUT_MS} ms page timeout`);
  deepEqual(rows, [
    { text: 'claude-1 Busy o/sandbox#967 shape for <1m', stage: '' },
    { text: 'claude-2 idle', stage: '' },
  ]);
  deepEqual(judged.misses, []);
  equal(judged.row, 'claude-1 Busy o/sandbox#967 shape for <1m');
});

test("a row's aria-current step is read as its stage", async (t) => {
  const p = await render(
    t,
    '<div role="row">claude-1 busy #967 <ol><li>Scope</li><li aria-current="step">Deliver</li></ol> 0:12</div><p>x</p>',
  );
  if (!p) return;
  const rows = await readRunnerRows(p);
  deepEqual(rows, [
    { text: 'claude-1 busy #967 Scope Deliver 0:12', stage: 'Deliver' },
    { text: 'Scope', stage: '', within: 0 },
    { text: 'Deliver', stage: '', within: 0 },
  ]);
  const judged = await judgeRows(() => readRunnerRows(p), (r) => busyRow(r, 967), Date.now);
  deepEqual(judged.misses, ['stage not Shape (read: "Deliver")']);
});

test('a page with no Runner row reads as none without waiting', async (t) => {
  const p = await render(t, '<p>no Runner yet</p>');
  if (!p) return;
  const from = Date.now();
  deepEqual(await readRunnerRows(p), []);
  ok(Date.now() - from < 5000);
});

test('a row the page completes partway through the window is judged on a fresh read within it', async (t) => {
  const p = await render(
    t,
    '<ul><li id="r">claude-1 busy #967</li></ul><script>setTimeout(() => {' +
      'document.getElementById("r").textContent = "claude-1 busy #967 Shape 0:02"; }, 1500);</script>',
  );
  if (!p) return;
  const reads: JudgeRead[] = [];
  const from = Date.now();
  const at = await rowsWithin({
    read: () => readRunnerRows(p),
    judge: (rows) => busyRow(rows, 967),
    deadline: from + 8000,
    everyMs: 500,
    reads,
    now: Date.now,
    sleep: (n) => new Promise((r) => setTimeout(r, n)),
  });
  ok(at !== undefined && at - from < 8000, `seen at ${at}`);
  deepEqual(reads.at(-1)?.misses, []);
  deepEqual(reads[0]?.misses, ['stage not Shape (read: none)', 'no time']);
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
});

test('the Runner view is read with its slot rows, one section per provider and each label on its own', async (t) => {
  const p = await render(
    t,
    '<article><ul aria-label="Claude Runners"><li>Claude 1 Idle</li><li>Claude 2 Offline</li></ul></article>' +
      '<section role="region" aria-labelledby="c"><h2 id="c">Claude</h2><span>Logged in</span></section>' +
      '<section role="region" aria-labelledby="x"><h2 id="x">Codex</h2><span>Not logged in</span></section>' +
      '<ul aria-label="Legend"><li>Succeeded</li></ul>' +
      '<span role="img" title="o/r#7 · shape · success · 10:00–10:08" aria-label="o/r#7 · shape · success · 10:00–10:08"></span>' +
      '<span role="img" title="o/r#8 · shape · success · 11:00–11:08"></span>',
  );
  if (!p) return;
  const v = await readRunnerView(p, ['claude', 'codex', 'other']);
  deepEqual(v.sections, { claude: 'Claude Logged in', codex: 'Codex Not logged in', other: undefined });
  deepEqual(
    slotRows(v.rows).map((r) => r.state),
    ['idle', 'offline'],
  );
  ok(v.text.includes('Claude 1 Idle'));
  deepEqual(await labelTexts(p.locator('body')), [
    'Claude Runners',
    'Legend',
    'o/r#7 · shape · success · 10:00–10:08',
    'o/r#8 · shape · success · 11:00–11:08',
  ]);
});

test('the guide is read from its own list, not from the commands named elsewhere on the page', async (t) => {
  const p = await render(
    t,
    '<nav><ul><li>Runners</li></ul></nav><p>gh nibfin init, then runner add, then setup</p><ol>' +
      '<li><p>Run <code>gh nibfin setup</code> once</p><button>Set up…</button></li>' +
      '<li><p>Run <code>gh nibfin runner add &lt;claude|codex&gt;</code></p><ul><li>Add Claude Runners…</li></ul></li>' +
      '<li><p>Run <code>gh nibfin init</code> in each repository</p></li></ol>',
  );
  if (!p) return;
  equal(guideInOrder(guideSteps(await readLists(p))), true);
});

/** Two busy slots and an idle one as the Dashboard draws them: no whitespace between adjacent elements. */
const slotCards = (log: string) => {
  const busy = (slot: number, n: number, text: string) =>
    `<li><div><p>Scripted ${slot}</p><p>Busy</p></div><div><a href="#">o/exec#${n}<span> (opens GitHub)</span></a>` +
    `<span> · shape · 3m</span></div><button onclick="document.getElementById('log').textContent='${text}';` +
    `document.querySelector('dialog').showModal()">Open log</button></li>`;
  return (
    `<ul>${busy(1, 70, 'another job')}${busy(2, 7, log)}<li><p>Scripted 3</p><p>Idle</p></li></ul>` +
    '<dialog><h2>Job log</h2><pre id="log"></pre><button onclick="this.closest(\'dialog\').close()">Close</button></dialog>'
  );
};

test("a job's local log is opened from its own busy row, whose elements have no whitespace between them (R9.5)", async (t) => {
  const p = await render(t, slotCards('image ok agent started'));
  if (!p) return;
  const h = setup();
  h.nibfin.logs.set(jobId(1), 'image ok\nagent started\n');
  await localLog(h.kit, p, 7, jobId(1), []);
  equal(await p.locator('dialog').isVisible(), false);
});

test("a dialog with another job's log, and a busy row without a log control, fail R9.5 with what was shown", async (t) => {
  const waits = { logMs: 1000, drawMs: 1000 };
  const h = setup();
  h.nibfin.logs.set(jobId(1), 'image ok\nagent started\n');
  const other = await render(t, slotCards('some other log'));
  if (!other) return;
  await rejects(localLog(h.kit, other, 7, jobId(1), [], waits), /R9\.5: .*some other log.*not the first lines of the host log: "image ok agent started"/s);
  const bare = await render(t, '<ul><li><p>Scripted 1</p><p>Busy</p><a href="#">o/exec#7</a></li></ul>');
  if (!bare) return;
  await rejects(localLog(h.kit, bare, 7, jobId(1), [], waits), /R9\.5: .*none; the row: "Scripted 1 Busy o\/exec#7"/s);
  await rejects(localLog(h.kit, bare, 8, jobId(1), [], waits), /R9\.5: .*no such row; the Runner rows: "Scripted 1 Busy o\/exec#7"/s);
});
