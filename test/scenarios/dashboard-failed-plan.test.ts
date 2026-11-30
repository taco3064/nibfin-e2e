// The R9.21 failure branch of init on a repository the account cannot administer: the reason
// code, next step and no-success-or-confirm checks judge only the plan result Preview produced,
// never the command's help text (R9.13), and a failure names what matched and where (R1.14).
// The recorded reads follow the init dialog gh-nibfin draws: a description and an "About this
// command" help text in the header, then an alert, a status summary or a preview after Preview.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { failedPlanProblem, readFailedPlan } from '../../scenarios/dashboard/operations.ts';
import type { SnapshotButton } from '../../scenarios/dashboard/checks.ts';
import type { FailedPlanRead, PlanRegions, PlanResultRegion } from '../../scenarios/dashboard/operations.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO = 'octocat/git-consortium';

/** Short excerpts of init's public help: snake_case words and "run gh nibfin setup". */
const HELP = [
  'Set up Nibfin in a repository',
  'About this command Every run starts by checking the host. If the worker image is absent the plan stops with worker_missing; run gh nibfin setup first. Labels such as nibfin:shape are created with label_create.',
];
const FAILURE: PlanResultRegion = {
  role: 'alert',
  text: 'permission_denied: the account cannot administer octocat/git-consortium. Ask an owner to grant admin access.',
};

const REGIONS: PlanRegions = { results: [FAILURE], help: HELP, rest: ['Repository', 'octocat/git-consortium'], phase: 'planFailed' };
const BUTTONS: SnapshotButton[] = [
  { name: 'About this command', disabled: false },
  { name: 'Cancel', disabled: false },
  { name: 'Preview', disabled: false },
];
const base: FailedPlanRead = {
  open: true,
  regions: REGIONS,
  buttons: BUTTONS,
  items: [],
  heading: 'Init',
};
const read = (r: Partial<FailedPlanRead>): FailedPlanRead => ({ ...base, ...r });
const regions = (r: Partial<PlanRegions>): PlanRegions => ({ ...REGIONS, ...r });
/** The R9.21 failure for `r`, asserting there is one. */
const problem = (r: FailedPlanRead) => {
  const p = failedPlanProblem(r, REPO);
  ok(p, 'expected an R9.21 failure');
  return p;
};

test('a failure with a code and next step under a help text with "run" and snake_case words passes', () => {
  equal(failedPlanProblem(base, REPO), undefined);
});

test('the help text alone never makes the code or next-step check pass', () => {
  const p = problem(read({ regions: regions({ results: [{ role: 'alert', text: 'Something went wrong.' }] }) }));
  equal(p.expected, 'a failure to show its reason code');
  match(p.observed, /^reason code none found; next step none found; /);
  match(p.observed, /plan result: "alert: Something went wrong\."$/);
  const noStep = problem(read({ regions: regions({ results: [{ role: 'alert', text: 'plan_failed: init stopped.' }] }) }));
  equal(noStep.expected, 'a failure to show the next step');
  match(noStep.observed, /^reason code plan_failed; next step none found; /);
});

test('the same failure with a Confirm or Apply button fails and names the button', () => {
  for (const name of ['Confirm', 'Apply']) {
    const p = problem(read({ buttons: [...BUTTONS, { name, disabled: false }] }));
    equal(p.expected, 'no success or confirm step after a failure');
    match(p.observed, new RegExp(`confirm-like buttons: .*button "${name}" \\(CONFIRM matches\\)`));
    match(p.observed, /^reason code permission_denied; next step "permission_denied: .*Ask an owner/);
    match(p.observed, /plan result: "alert: permission_denied: /);
  }
});

test('a confirm-like button CONFIRM does not match is named but does not fail a passing failure', () => {
  equal(failedPlanProblem(read({ buttons: [...BUTTONS, { name: 'Execute', disabled: false }] }), REPO), undefined);
  const p = problem(
    read({ buttons: [...BUTTONS, { name: 'Execute', disabled: false }, { name: 'Apply', disabled: false }] }),
  );
  match(p.observed, /button "Execute" \(CONFIRM does not match\), button "Apply" \(CONFIRM matches\)/);
});

test('success wording only in the help text passes', () => {
  const help = [...HELP, 'Shows whether the last run succeeded.'];
  equal(failedPlanProblem(read({ regions: regions({ help }) }), REPO), undefined);
});

test('success wording in the plan result fails and names the word, its context and where it was', () => {
  const help = [...HELP, 'Shows whether the last run succeeded.'];
  const results: PlanResultRegion[] = [FAILURE, { role: 'status', text: '3 changes applied to octocat/git-consortium' }];
  const p = problem(read({ regions: regions({ help, results }) }));
  equal(p.expected, 'no success or confirm step after a failure');
  match(p.observed, /"applied" in the plan result: "…[^"]*3 changes applied to octocat\/git-consortium"/);
  match(p.observed, /"succeeded" in the help text: "Shows whether the last run succeeded\."/);
  match(p.observed, /no confirm-like button|confirm-like buttons: button "About this command"/);
  match(p.observed, /plan result: "alert: permission_denied: .* \| status: 3 changes applied/);
});

test('a preview instead of a failure fails with "did not fail" and names the phase, items and buttons', () => {
  const p = problem(
    read({
      regions: regions({
        results: [],
        phase: 'preview',
        rest: ['Repository', '2 changes planned. Nothing is applied until you confirm.'],
      }),
      items: [
        { text: 'create label nibfin:shape', noChange: false },
        { text: 'create .nibfin.json', noChange: false },
        { text: 'branch protection No change needed', noChange: true },
      ],
      buttons: [{ name: 'Cancel', disabled: false }, { name: 'Apply', disabled: false }],
    }),
  );
  equal(p.expected, `init on ${REPO} to fail with a reason code and next step (R9.21)`);
  match(p.observed, new RegExp(`^init on ${REPO} did not fail: phase "preview"; no alert or status shown; 2 items change, 1 No change needed; `));
  match(p.observed, /buttons shown: "Cancel", "Apply"; confirm-like buttons: button "Apply" \(CONFIRM matches\)/);
  match(p.observed, /dialog: "Repository 2 changes planned\. Nothing is applied until you confirm\."$/);
});

test('a read-back with only a status summary fails with "did not fail"', () => {
  const p = problem(
    read({ regions: regions({ results: [{ role: 'status', text: 'Init finished: 4 items confirmed.' }], phase: 'finished' }) }),
  );
  match(p.observed, /^init on octocat\/git-consortium did not fail: phase "finished"; status: "Init finished: 4 items confirmed\."; /);
});

test('an unreadable dialog fails and names what could not be read', () => {
  const closed = problem(read({ open: false, regions: undefined, buttons: undefined, heading: undefined }));
  equal(closed.expected, `init on ${REPO} to fail with a reason code and next step, and no confirm step`);
  match(closed.observed, /^the dialog closed; the dialog's regions could not be read; the dialog's buttons could not be read$/);
  match(problem(read({ open: undefined })).observed, /^whether the dialog is open could not be read; heading "Init"; plan result: /);
  match(problem(read({ regions: undefined })).observed, /^the dialog's regions could not be read; heading "Init"$/);
  // Unreadable buttons never let the confirm check pass, even under an otherwise passing failure.
  const buttons = problem(read({ buttons: undefined }));
  match(buttons.observed, /^the dialog's buttons could not be read; heading "Init"; plan result: "alert: permission_denied: /);
});

test('the plan-result excerpt is bounded', () => {
  const long: PlanResultRegion = { role: 'alert', text: `plan_failed: ${'x'.repeat(900)}` };
  const p = problem(read({ regions: regions({ results: [long] }) }));
  ok(p.observed.length < 800, `bounded: ${p.observed.length}`);
});

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome (or Google Chrome found on PATH) with its own short profile directory under `.e2e-work/`. */
async function launch(): Promise<BrowserContext> {
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-failed-plan'), childEnv(process.env), {});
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

test('readFailedPlan keeps the help text, the result regions and the rest of the dialog apart', async (t) => {
  if (skipped || !page) return t.skip(skipped);
  await page.setContent(`<div role="dialog" aria-labelledby="t" aria-describedby="desc" data-phase="planFailed">
<div><h2 id="t">Init</h2><p id="desc">Set up Nibfin in a repository</p>
<details open><summary>About this command</summary><p>Every run starts by checking the host; worker_missing means run gh nibfin setup. Shows whether the last run succeeded.</p></details>
<ol><li>Preview</li></ol></div>
<form><div role="alert"><code>permission_denied</code>: the account cannot administer it. Ask an owner to grant admin access.</div>
<label>Repository <input value="octocat/git-consortium"></label>
<div role="status" hidden>hidden status</div>
<button type="button">Cancel</button><button type="submit">Preview</button></form></div>`);
  const r = await readFailedPlan(page, page.getByRole('dialog'));
  equal(r.open, true);
  equal(r.heading, 'Init');
  deepEqual(r.regions?.results, [
    { role: 'alert', text: 'permission_denied : the account cannot administer it. Ask an owner to grant admin access.' },
  ]);
  equal(r.regions?.help.length, 2);
  equal(r.regions?.help[0], 'Set up Nibfin in a repository');
  const regions = r.regions;
  ok(regions);
  match(regions.help[1] ?? '', /^About this command Every run starts .*succeeded\.$/);
  equal(regions.phase, 'planFailed');
  ok(!regions.rest.some((t) => /worker_missing|About this command|permission_denied|^Init$/.test(t)), regions.rest.join(' | '));
  ok(regions.rest.some((t) => /Repository/.test(t)), regions.rest.join(' | '));
  deepEqual(
    r.buttons?.map((b) => b.name).filter((n) => n !== 'About this command'),
    ['Cancel', 'Preview'],
  );
  equal(failedPlanProblem(r, REPO), undefined);
});
