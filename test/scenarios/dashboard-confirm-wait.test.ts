// The Dashboard scenarios' waits in an operation dialog. When no confirm button appears after
// Preview, the failure names the dialog's state (closed or replaced, planning failure, still
// planning, an unmatched confirm wording, all No change needed, changed items without a confirm
// step) instead of Playwright's raw timeout; the preview items are read only to name that state.
// The upgrade step alone notes, instead of failing, a preview whose items are all No change
// needed with no confirm step, which R9.21 leaves open; runner add and remove still fail on it.
// After Confirm, a read-back that draws late still passes, and one that never comes fails within
// its bound naming the dialog text (R9.21, R9.22, R1.14).
import { equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import {
  awaitConfirm,
  confirmWaitKind,
  confirmedRun,
  describeConfirmWait,
  stillPlanning,
  upgradeConfirmOrNothingToChange,
  withoutItems,
} from '../../scenarios/dashboard/operations.ts';
import type { ConfirmWaitState, PreviewItem } from '../../scenarios/dashboard/operations.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const changed: PreviewItem = { text: 'update nibfin-issue.yml State: v1 becomes v2', noChange: false, badges: ['update'] };
const inPlace: PreviewItem = { text: 'create label nibfin:shape No change needed', noChange: true, badges: ['no-change'] };

const base: ConfirmWaitState = {
  open: true,
  headingBefore: 'Upgrade',
  heading: 'Upgrade',
  confirmHidden: false,
  planning: false,
  items: [],
  buttons: ['Cancel'],
  excerpt: '',
  elapsedMs: 180_400,
};
const state = (s: Partial<ConfirmWaitState>): ConfirmWaitState => ({ ...base, ...s });

test('still planning needs Cancel, no confirm, and no preview row yet or an elapsed-time line', () => {
  equal(stillPlanning({ cancel: true, confirms: 0, items: 0 }), true);
  equal(stillPlanning({ cancel: true, confirms: 0, items: 2, checking: 'Checking image (3 s)' }), true);
  // A finished preview keeps its Cancel button: rows without an elapsed time are a preview.
  equal(stillPlanning({ cancel: true, confirms: 0, items: 2 }), false);
  equal(stillPlanning({ cancel: false, confirms: 0, items: 0 }), false);
  equal(stillPlanning({ cancel: true, confirms: 1, items: 0 }), false);
});

test('still planning names the item being checked and the checked count, under the caller rule', () => {
  const r = describeConfirmWait(state({ planning: true, checking: 'Checking image (3 s)', items: [inPlace, changed] }), 'R9.21');
  equal(r.rule, 'R9.21');
  match(r.observed, /^still planning at the deadline: checking "Checking image \(3 s\)", 2 items checked; /);
  match(r.observed, /heading "Upgrade"; 1 items change, 1 No change needed; buttons shown: "Cancel"; after 180 s from the Preview click$/);
});

test('a failure code is named with its next step as a Dashboard fault', () => {
  const r = describeConfirmWait(
    state({ code: 'permission_denied', nextStep: 'Ask an admin to grant access', planning: true }),
    'R9.21',
  );
  equal(r.rule, 'R9.21');
  match(r.observed, /^a planning failure with code permission_denied; next step: "Ask an admin to grant access"; this is a gh-nibfin Dashboard fault; /);
  match(describeConfirmWait(state({ code: 'plan_failed' }), 'R9.21').observed, /next step: none shown/);
});

test('a preview with every item No change needed and no confirm step', () => {
  const r = describeConfirmWait(state({ items: [inPlace, inPlace], buttons: ['Close'] }), 'R9.21');
  match(r.observed, /^a preview with all 2 items No change needed and no confirm step; .*0 items change, 2 No change needed/);
});

test('a confirm-like button CONFIRM does not match is quoted', () => {
  const r = describeConfirmWait(state({ items: [changed, inPlace], buttons: ['Cancel', 'Back', 'Execute'] }), 'R9.21');
  match(r.observed, /^a confirm-like button that CONFIRM .* does not match: "Execute"; /);
  const hidden = describeConfirmWait(state({ items: [changed], buttons: ['Cancel'], confirmHidden: true }), 'R9.21');
  match(hidden.observed, /a button CONFIRM matches exists but is hidden/);
});

test('a closed, replaced or unreadable dialog', () => {
  match(describeConfirmWait(state({ open: false, heading: undefined }), 'R9.21').observed, /^the dialog closed; /);
  match(
    describeConfirmWait(state({ heading: 'Something went wrong' }), 'R9.21').observed,
    /^the dialog was replaced: heading "Upgrade" → "Something went wrong"; /,
  );
  match(describeConfirmWait(state({ open: undefined }), 'R9.21').observed, /^whether a dialog is still open could not be read; /);
});

test('changed items with no confirm step are named a Dashboard defect', () => {
  const r = describeConfirmWait(state({ items: [changed, changed, inPlace], buttons: ['Cancel'] }), 'R9.21');
  match(r.observed, /^a preview with 2 items to change and 1 No change needed but no confirm step; this is a gh-nibfin Dashboard defect; /);
});

test('the buttons are bounded like the missing-button messages', () => {
  const many = Array.from({ length: 20 }, (_, i) => `Button number ${i} with a long, long, long label`);
  const r = describeConfirmWait(state({ buttons: many }), 'R9.21');
  match(r.observed, /buttons shown: "Button number 0 with a long, long, long…"/);
  match(r.observed, / … and 5 more;/);
  match(describeConfirmWait(state({ buttons: undefined }), 'R9.21').observed, /the buttons shown could not be read/);
});

test('nothing read, or planning with no item, ends with a bounded excerpt of the dialog', () => {
  const long = `The plan is being prepared. ${'x'.repeat(600)}`;
  const r = describeConfirmWait(state({ excerpt: long }), 'R9.21');
  match(r.observed, /^no planning, no failure and no preview item shown; .*; dialog: The plan is being prepared\. x+…$/);
  ok(r.observed.length < 700, `bounded: ${r.observed.length}`);
  match(describeConfirmWait(state({ planning: true, excerpt: 'Preparing' }), 'R9.21').observed, /no item with an elapsed time shown, 0 items checked; .*; dialog: Preparing$/);
  ok(!describeConfirmWait(state({ items: [inPlace], excerpt: 'Preparing' }), 'R9.21').observed.includes('dialog:'));
});

test('confirmWaitKind takes all No change needed only from an open, finished preview with no changed item', () => {
  equal(confirmWaitKind(state({ items: [inPlace, inPlace], buttons: ['Close'] })), 'nothingToChange');
  equal(confirmWaitKind(state({ items: [inPlace, changed] })), 'changedNoConfirm');
  equal(confirmWaitKind(state({ items: [inPlace], planning: true })), 'planning');
  equal(confirmWaitKind(state({ items: [inPlace], code: 'plan_failed' })), 'failure');
  equal(confirmWaitKind(state({ items: [inPlace], heading: 'Something went wrong' })), 'replaced');
  equal(confirmWaitKind(state({ items: [inPlace], open: false })), 'closed');
  equal(confirmWaitKind(state({ items: [inPlace], open: undefined })), 'unreadable');
  equal(confirmWaitKind(state({ items: [] })), 'nothing');
  equal(confirmWaitKind(state({ items: [changed], buttons: ['Cancel', 'Execute'] })), 'unmatched');
  equal(confirmWaitKind(state({ items: [inPlace], buttons: ['Cancel', 'Execute'] })), 'nothingToChange');
});

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome (or Google Chrome found on PATH) with its own short profile directory under `.e2e-work/`. */
async function launch(): Promise<BrowserContext> {
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-confirm'), childEnv(process.env), {});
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

/** A dialog whose Preview button replaces its body with `after` (or removes the dialog when `after` is null). */
async function dialogWithPreview(after: string | null) {
  if (!page) throw new Error('no page');
  const action =
    after === null
      ? `document.getElementById('op').remove()`
      : `document.getElementById('body').innerHTML = ${JSON.stringify(after)}`;
  await page.setContent(`<div role="dialog" id="op" aria-labelledby="h"><h2 id="h">Runner add</h2>
<div id="body"><button onclick="${action.replace(/"/g, '&quot;')}">Preview</button></div></div>`);
  return page.getByRole('dialog').or(page.getByRole('alertdialog')).last();
}

const NOT_RAW = /Timeout \d+ms exceeded/;
const thePage = (): Page => {
  if (!page) throw new Error('no page');
  return page;
};

test('confirmedRun fails R9.21 naming an unmatched confirm wording, not a raw timeout', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(
    '<ul><li data-item="a"><span>update a</span><p data-slot="transition">v1 to v2</p></li></ul><button>Cancel</button><button>Execute</button>',
  );
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 300 }), (error: Error) => {
    match(
      error.message,
      /^R9\.21: expected a confirm step in runner add; observed a confirm-like button that CONFIRM .* does not match: "Execute"; /,
    );
    ok(!NOT_RAW.test(error.message), error.message);
    return true;
  });
});

const PLANNING_WAIT = { rule: 'R9.21', what: 'upgrade', timeoutMs: 300 } as const;

test('the upgrade preview wait fails R9.21 while planning is still shown', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview('<p>Checking image (3 s)</p><button>Cancel</button>');
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    awaitConfirm(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(error.message, /^R9\.21: expected a confirm step in upgrade; observed still planning at the deadline: checking "Checking image \(3 s\)"/);
      ok(!NOT_RAW.test(error.message), error.message);
      return true;
    },
  );
});

test('planning names the item being checked when its elapsed time is drawn right after it in an inline element', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview('<p>Waiting</p><p>Checking image<span>(3 s)</span></p><button>Cancel</button>');
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    awaitConfirm(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(error.message, /observed still planning at the deadline: checking "Checking image \(3 s\)", 0 items checked; /);
      return true;
    },
  );
});

test('a planning failure quotes the paragraph with the next step, not the whole dialog', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(
    '<p>Planning failed: <code>plan_rejected</code></p><p>Next step: ask an admin to grant access</p><button>Cancel</button>',
  );
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    awaitConfirm(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(
        error.message,
        /observed a planning failure with code plan_rejected; next step: "Next step: ask an admin to grant access"; this is a gh-nibfin Dashboard fault; /,
      );
      return true;
    },
  );
});

test('awaitConfirm fails R9.21 for a finished preview with all items No change needed', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(
    '<ul><li data-item="a"><span>create label nibfin:shape</span><span data-badge="no-change">No change needed</span></li></ul><button>Cancel</button>',
  );
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    awaitConfirm(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(
        error.message,
        /^R9\.21: expected a confirm step in upgrade; observed a preview with all 1 items No change needed and no confirm step; /,
      );
      ok(!NOT_RAW.test(error.message), error.message);
      return true;
    },
  );
});

test('the upgrade preview wait fails R9.21 when the dialog closed', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(null);
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    awaitConfirm(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(error.message, /^R9\.21: expected a confirm step in upgrade; observed the dialog closed; heading none; /);
      ok(!NOT_RAW.test(error.message), error.message);
      return true;
    },
  );
});

/**
 * A dialog whose Preview shows a Confirm button; Confirm shows "Applying…" and, after
 * `delayMs` (never when null), replaces it with `end`. With `redraw`, Confirm replaces the
 * whole dialog element with a new one, as a page that re-draws its dialog would.
 */
async function dialogWithProgress(end: string, delayMs: number | null, redraw = false, applying = '<p>Applying…</p>') {
  const p = thePage();
  await p.setContent(`<div role="dialog" id="op" aria-labelledby="h"><h2 id="h">Runner add</h2>
<div id="body"><button id="preview">Preview</button></div></div>
<script>
// A block, so its declarations do not clash with those of an earlier setContent in the same window.
{
const body = document.getElementById('body');
document.getElementById('preview').onclick = () => {
  body.innerHTML = '<ul><li data-item="a">update a</li></ul><button id="confirm">Confirm</button>';
  document.getElementById('confirm').onclick = () => {
    let b = body;
    if (${JSON.stringify(redraw)}) {
      document.getElementById('op').remove();
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-label="Runner add"><div id="body2"></div></div>');
      b = document.getElementById('body2');
    }
    b.innerHTML = ${JSON.stringify(applying)};
    const delay = ${JSON.stringify(delayMs)};
    if (delay !== null) setTimeout(() => { b.innerHTML = ${JSON.stringify(end)}; }, delay);
  };
};
}
</script>`);
  return p.getByRole('dialog').or(p.getByRole('alertdialog')).last();
}

test('confirmedRun passes when the read-back draws after a delay', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Read back: confirmed</p><button>Close</button>', 700);
  const text = await confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 5000 });
  match(text, /Read back: confirmed/);
});

test('confirmedRun follows a dialog the page re-draws as a new element while applying', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Read back: confirmed</p>', 700, true);
  const text = await confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 5000 });
  match(text, /Read back: confirmed/);
});

test('confirmedRun reads a read-back drawn as adjacent elements with no space between them', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<div>claude-1</div><div>Read back</div><div>confirmed</div>', 300);
  const text = await confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 5000 });
  match(text, /Read back/);
});

test('confirmedRun fails within its bound naming the dialog text when the read-back never comes', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('', null);
  const started = Date.now();
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 500 }), (error: Error) => {
    match(error.message, /^R9\.21: expected runner add to reach the read-back step; observed [\s\S]*Applying…/);
    ok(!NOT_RAW.test(error.message), error.message);
    return true;
  });
  const took = Date.now() - started;
  ok(took < 5000, `bounded: ${took} ms`);
});

test('confirmedRun fails R9.22 when the read-back marks an item not confirmed', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Read back: runner claude-1 not confirmed</p>', 100);
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 5000 }), (error: Error) => {
    match(error.message, /^R9\.22: expected every runner add item confirmed by read-back; observed [\s\S]*not confirmed/);
    return true;
  });
});

test('confirmedRun fails the rule naming the cause code when applying fails', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Runner add failed: registration_denied</p><p>Next step: ask an admin</p>', 100);
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 5000 }), (error: Error) => {
    match(error.message, /^R9\.21: expected runner add to apply; observed [\s\S]*registration_denied/);
    return true;
  });
});

test('confirmedRun does not take read-back wording in hidden text for the read-back', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Applying…</p><p style="display:none">Read back: confirmed</p>', 50);
  const started = Date.now();
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'runner add', { confirmMs: 2000, progressMs: 800 }), (error: Error) => {
    match(error.message, /^R9\.21: expected runner add to reach the read-back step; observed [\s\S]*Applying…/);
    ok(!/Read back/.test(error.message), error.message);
    return true;
  });
  const took = Date.now() - started;
  ok(took < 5000, `bounded: ${took} ms`);
});

const ROWS =
  '<ul><li data-item="a">Service nibfin-runner State: failed becomes active</li>' +
  '<li data-item="b">Station State: absent becomes current permission_denied_label</li></ul>';

test('withoutItems cuts each row text out of the dialog text once', () => {
  equal(withoutItems('Plan a b State: failed becomes active done', ['State: failed becomes active']), 'Plan a b   done');
  equal(withoutItems('keep', ['', 'missing']), 'keep');
});

test('confirmedRun keeps waiting while Applying shows, even with a failed row state and a snake_case token', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Read back: confirmed</p><button>Close</button>', 600, false, `${ROWS}<p>Applying…</p>`);
  const text = await confirmedRun(thePage(), d, 'R9.21', 'station add', { confirmMs: 2000, progressMs: 5000 });
  match(text, /Read back: confirmed/);
});

test('confirmedRun with Applying and failed rows but no read-back fails to reach the read-back step', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('', null, false, `${ROWS}<p>Applying…</p>`);
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'station add', { confirmMs: 2000, progressMs: 500 }), (error: Error) => {
    match(error.message, /^R9\.21: expected station add to reach the read-back step; observed [\s\S]*Applying…/);
    return true;
  });
});

test('a row failed state with no Applying and no read-back is not a failure end', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Working</p>', 50, false, `${ROWS}<p>Working</p>`);
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'station add', { confirmMs: 2000, progressMs: 800 }), (error: Error) => {
    match(error.message, /^R9\.21: expected station add to reach the read-back step; /);
    return true;
  });
});

test('a progress failure outside the rows fails to apply while the rows are still shown', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress(`${ROWS}<p>Station add failed: registration_denied</p>`, 100);
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'station add', { confirmMs: 2000, progressMs: 5000 }), (error: Error) => {
    match(error.message, /^R9\.21: expected station add to apply; observed [\s\S]*registration_denied/);
    return true;
  });
});

test('a read-back with nothing applying passes while rows still show a failed state', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress(`${ROWS}<p>Read back: confirmed</p>`, 100);
  const text = await confirmedRun(thePage(), d, 'R9.21', 'station add', { confirmMs: 2000, progressMs: 5000 });
  match(text, /Read back: confirmed/);
});

test('a preview row failed state next to a snake_case token is not named a planning failure', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(`${ROWS}<p>Reviewing</p>`);
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    awaitConfirm(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      ok(!/a planning failure with code/.test(error.message), error.message);
      return true;
    },
  );
});

const ALL_IN_PLACE =
  '<ul><li data-item="a"><span>create label nibfin:shape</span><span data-badge="no-change">No change needed</span></li>' +
  '<li data-item="b"><span>create label nibfin:deliver</span><span data-badge="no-change">No change needed</span></li></ul>' +
  '<button>Close</button>';

test('the upgrade step notes, without failing, a preview with all items No change needed and only Close', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(ALL_IN_PLACE);
  await d.getByRole('button', { name: 'Preview' }).click();
  const note = await upgradeConfirmOrNothingToChange(thePage(), d, {
    ...PLANNING_WAIT,
    clickedAt: Date.now(),
    headingBefore: 'Runner add',
  });
  match(
    note,
    /^upgrade confirm step not judged \(R9\.21\): the preview listed all 2 items No change needed \(不需變更\) and no confirm step, so nothing would change; buttons shown: "Close"; closed without confirming$/,
  );
});

const MANUAL_ROW =
  '<li data-item="m"><span>add in the App settings https://github.com/settings/apps/x/permissions</span><span data-badge="blocked">Needs you</span><span data-badge="readback">Not confirmed</span></li>';

test('confirmWaitKind tells manual owner steps from changes Nibfin would perform', () => {
  const manual: PreviewItem = { text: 'add in the App settings', noChange: false, badges: ['blocked', 'readback'] };
  const manualNoChange: PreviewItem = { ...manual, noChange: true };
  equal(confirmWaitKind(state({ items: [manual, inPlace] })), 'manualStepsOnly');
  equal(confirmWaitKind(state({ items: [manual, changed] })), 'changedNoConfirm');
  equal(confirmWaitKind(state({ items: [manualNoChange, inPlace] })), 'nothingToChange');
  equal(confirmWaitKind(state({ items: [manual], buttons: ['Cancel', 'Execute'] })), 'manualStepsOnly');
  equal(confirmWaitKind(state({ items: [manual, changed], buttons: ['Cancel', 'Execute'] })), 'unmatched');
  ok(!/defect/.test(describeConfirmWait(state({ items: [manual] }), 'R9.21').observed));
});

test('the upgrade step notes, without failing, a preview whose only changed items are manual owner steps', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(`<ul>${MANUAL_ROW}<li data-item="n"><span>create label x</span><span data-badge="no-change">No change needed</span></li></ul><button>Close</button>`);
  await d.getByRole('button', { name: 'Preview' }).click();
  const note = await upgradeConfirmOrNothingToChange(thePage(), d, {
    ...PLANNING_WAIT,
    clickedAt: Date.now(),
    headingBefore: 'Runner add',
  });
  match(note, /^upgrade confirm step not judged \(R9\.21\): the preview listed 1 changed items, all manual owner steps .*matched data-badge "blocked", Needs you; R5\.40\), and 1 No change needed, and no confirm step, so Nibfin would perform nothing; /);
  match(note, /"add in the App settings .*" \[badges: blocked, readback\]; buttons shown: "Close"; closed without confirming$/);
});

test('the upgrade step fails R9.21 for a preview mixing a manual owner step and a performable change', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(`<ul>${MANUAL_ROW}<li data-item="a"><span>update a</span></li></ul><button>Close</button>`);
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    upgradeConfirmOrNothingToChange(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(error.message, /^R9\.21: expected a confirm step in upgrade; observed a preview with 2 items to change and 0 No change needed but no confirm step; this is a gh-nibfin Dashboard defect; /);
      match(error.message, /"add in the App settings .*" \[badges: blocked, readback\]; "update a" \[no badge\]/);
      return true;
    },
  );
});

test('the upgrade step fails R9.21 for a preview with a changed item and no confirm step', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(
    '<ul><li data-item="a"><span>update a</span><p data-slot="transition">v1 to v2</p></li></ul><button>Cancel</button>',
  );
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(
    upgradeConfirmOrNothingToChange(thePage(), d, { ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' }),
    (error: Error) => {
      match(
        error.message,
        /^R9\.21: expected a confirm step in upgrade; observed a preview with 1 items to change and 0 No change needed but no confirm step; this is a gh-nibfin Dashboard defect; /,
      );
      return true;
    },
  );
});

test('the upgrade step fails R9.21 with the same text while planning is still shown or after the dialog closed', async (t) => {
  if (skipped) return t.skip(skipped);
  const wait = () => ({ ...PLANNING_WAIT, clickedAt: Date.now(), headingBefore: 'Runner add' });
  let d = await dialogWithPreview('<p>Checking image (3 s)</p><button>Cancel</button>');
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(upgradeConfirmOrNothingToChange(thePage(), d, wait()), (error: Error) => {
    match(error.message, /^R9\.21: expected a confirm step in upgrade; observed still planning at the deadline: /);
    return true;
  });
  d = await dialogWithPreview(null);
  await d.getByRole('button', { name: 'Preview' }).click();
  await rejects(upgradeConfirmOrNothingToChange(thePage(), d, wait()), (error: Error) => {
    match(error.message, /^R9\.21: expected a confirm step in upgrade; observed the dialog closed; /);
    return true;
  });
});

test('the upgrade step reaches the confirm step when Preview shows Confirm, without clicking it', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithProgress('<p>Read back: confirmed</p>', 0);
  await d.getByRole('button', { name: 'Preview' }).click();
  const note = await upgradeConfirmOrNothingToChange(thePage(), d, {
    ...PLANNING_WAIT,
    timeoutMs: 2000,
    clickedAt: Date.now(),
    headingBefore: 'Runner add',
  });
  equal(note, 'upgrade reaches the confirm step after Preview (closed without confirming)');
  equal(await d.getByText('Applying…').count(), 0);
});

test('confirmedRun still fails R9.21 for a preview with all items No change needed', async (t) => {
  if (skipped) return t.skip(skipped);
  const d = await dialogWithPreview(ALL_IN_PLACE);
  await rejects(confirmedRun(thePage(), d, 'R9.21', 'runner remove', { confirmMs: 300 }), (error: Error) => {
    match(
      error.message,
      /^R9\.21: expected a confirm step in runner remove; observed a preview with all 2 items No change needed and no confirm step; /,
    );
    return true;
  });
});

test('changedNoConfirm and unmatched quote the changed rows with their badges, not the No change rows', () => {
  const noBadge: PreviewItem = { text: 'set  Runner\nalignment', noChange: false, badges: [] };
  for (const s of [
    state({ items: [inPlace, changed, noBadge] }),
    state({ items: [inPlace, changed, noBadge], buttons: ['Cancel', 'Execute'] }),
  ]) {
    const { observed } = describeConfirmWait(s, 'R9.21');
    match(
      observed,
      /2 items change, 1 No change needed; changed rows as read \(observation only, not judged\): "update nibfin-issue.yml State: v1 becomes v2" \[badges: update\]; "set Runner alignment" \[no badge\]; /,
    );
    ok(!observed.includes('create label'));
    ok(!observed.includes('more not shown'));
  }
});

test('quoted changed rows are capped, clipped and the rest counted', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({
    text: `row${i} ${'x'.repeat(500)}`,
    noChange: false,
    badges: ['b'.repeat(200)],
  }));
  const { observed } = describeConfirmWait(state({ items: many }), 'R9.21');
  match(observed, /; … and 3 more not shown; /);
  ok(observed.includes('"row5 '));
  ok(!observed.includes('row6'));
  ok(observed.length < 1800, `bounded: ${observed.length}`);
});

test('texts of the other states carry no quoted rows', () => {
  ok(!describeConfirmWait(state({ items: [inPlace] }), 'R9.21').observed.includes('changed rows as read'));
  ok(!describeConfirmWait(state({ planning: true, items: [changed] }), 'R9.21').observed.includes('changed rows as read'));
});
