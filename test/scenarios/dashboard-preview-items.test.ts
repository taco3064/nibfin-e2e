// The Dashboard scenarios' R9.21 preview judgment: each changed item shows its current → next,
// read from the item's transition element as the Dashboard draws it, not from an arrow glyph.
import { equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { checkPreviewItems, previewProblem } from '../../scenarios/dashboard/operations.ts';
import type { PreviewItem } from '../../scenarios/dashboard/operations.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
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
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-preview'), childEnv(process.env), {});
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

type Row =
  | { kind: 'change'; action: string; target: string; current: string; next: string }
  | { kind: 'in-place'; action: string; target: string }
  | { kind: 'bare'; action: string; target: string }
  | { kind: 'sr-only'; action: string; target: string; current: string; next: string };

const ARROW = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h14"></path></svg>';

/**
 * One preview row in the Dashboard's markup: the action and target line, then for a changed row
 * the `data-slot="transition"` paragraph (screen-reader "State: ", current value, aria-hidden
 * arrow icon, screen-reader "becomes ", next value) with no whitespace between the elements, as
 * JSX renders them; for an in-place row the "No change needed" badge. A `bare` row is a changed
 * row with no transition; an `sr-only` row carries the accessible text without the `data-slot`.
 */
function row(r: Row): string {
  const head = `<div><span>${r.action}</span><span>${r.target}</span></div>`;
  const body =
    r.kind === 'change'
      ? `<p data-slot="transition"><span class="sr-only">State: </span><span>${r.current}</span>${ARROW}<span class="sr-only">becomes </span><span>${r.next}</span></p>`
      : r.kind === 'in-place'
        ? `<span data-badge="no-change">${ARROW}No change needed</span>`
        : r.kind === 'sr-only'
          ? `<p><span class="sr-only">State: </span><span>${r.current}</span>${ARROW}<span class="sr-only">becomes </span><span>${r.next}</span></p>`
          : '';
  return `<li data-item="${r.target}">${head}${body}</li>`;
}

/** The operation dialog at its preview step: the items list (or the empty-plan line) and Confirm. */
function previewDialog(rows: Row[]): string {
  const list = rows.length
    ? `<ul aria-label="Items">${rows.map(row).join('')}</ul>`
    : '<p>The plan lists no items.</p>';
  return `<style>.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}</style>
<div role="dialog" aria-label="Upgrade">${list}<button>Confirm</button></div>`;
}

async function dialogOf(rows: Row[]) {
  if (!page) throw new Error('no page');
  await page.setContent(previewDialog(rows));
  return page.getByRole('dialog');
}

const WORKFLOW: Row = {
  kind: 'change',
  action: 'update',
  target: '.github/workflows/nibfin-issue.yml',
  current: 'v1.2.0',
  next: 'v1.3.0',
};
const VARIABLE: Row = { kind: 'change', action: 'set', target: 'NIBFIN_RUNNER', current: 'absent', next: 'present' };
const LABEL: Row = { kind: 'in-place', action: 'create', target: 'label nibfin:shape' };

test('a preview whose changed items all show current → next passes without an arrow glyph', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogOf([WORKFLOW, VARIABLE, LABEL]);
  const text = await d.innerText();
  ok(!/→|->/.test(text), `the fixture has no arrow glyph: ${text}`);
  await checkPreviewItems(d, 'upgrade');
});

test('a changed item without a transition fails R9.21 and is named', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogOf([
    WORKFLOW,
    { kind: 'bare', action: 'start', target: 'runner machine Known after the machine starts' },
    LABEL,
  ]);
  await rejects(checkPreviewItems(d, 'upgrade'), (error: Error) => {
    match(error.message, /^R9\.21: /);
    match(error.message, /3 items read, 2 change, 1 without current → next: start ?runner machine Known after/);
    ok(!error.message.includes('nibfin-issue.yml'), error.message);
    return true;
  });
});

test('a preview with no changed item fails R9.21 naming why', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogOf([LABEL, { ...LABEL, target: 'label nibfin:deliver' }]);
  await rejects(checkPreviewItems(d, 'runner remove'), /R9\.21: .*runner remove.*2 items read, none changes/);
});

test('the accessible "State: … becomes …" text alone counts as a transition', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogOf([{ ...VARIABLE, kind: 'sr-only' }, LABEL]);
  await checkPreviewItems(d, 'runner add');
});

test('a dialog with no items fails R9.21 with 0 items read and an excerpt', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogOf([]);
  await rejects(checkPreviewItems(d, 'upgrade'), /R9\.21: .*0 items read.*; dialog: The plan lists no items\./s);
});

test('previewProblem counts the items and bounds the named list', () => {
  const changed = (text: string, transition: boolean): PreviewItem => ({ text, noChange: false, transition });
  const inPlace: PreviewItem = { text: 'create label No change needed', noChange: true, transition: false };
  equal(previewProblem([changed('a', true), inPlace]), undefined);
  equal(previewProblem([]), '0 items read (no [data-item] element in the dialog)');
  equal(previewProblem([inPlace]), '1 items read, none changes (all marked No change needed)');
  equal(
    previewProblem([changed('a', true), changed('b', false), inPlace]),
    '3 items read, 2 change, 1 without current → next: b',
  );
  const many = Array.from({ length: 40 }, (_, i) => changed(`update workflow file number ${i} of the repository`, false));
  const problem = previewProblem(many) ?? '';
  match(problem, /^40 items read, 40 change, 40 without current → next: update workflow file number 0 /);
  match(problem, /… \(\d+ more items\)$/);
  ok(problem.length < 700, `bounded: ${problem.length}`);
});
