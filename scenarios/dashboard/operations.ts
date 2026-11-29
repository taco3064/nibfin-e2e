// Proposal R9.12, R9.13, R9.18, R9.20–R9.22 and R9.6: operations through the Dashboard.
import type { Locator, Page } from 'playwright-core';
import type { RunContext } from '../../src/types.ts';
import { nibfinFacts } from '../lib/github.ts';
import { requireProvider, restoreOwnerSlots, setRunnerProvider } from '../lib/runner-env.ts';
import { gapText, recordRunnerEvent, runnerHostOf, slotsOf } from '../lib/runners.ts';
import {
  check,
  CONFIRM,
  commandSchemaFrom,
  fail,
  fieldProblems,
  listWithin,
  pauseResumePreconditions,
  sessionFrom,
  startsInWindow,
} from './checks.ts';
import type { SchemaInput } from './checks.ts';
import { assertQuietSandboxes, blockedBy, ensureFixtures, readIssue, sleep, until } from './github.ts';
import type { Fixtures } from './github.ts';
import {
  activeView,
  bodyText,
  button,
  call,
  closeDialog,
  defineScenario,
  dialog,
  dialogFields,
  gotoView,
  issueElement,
  mustButton,
  mustRepoButton,
  openDashboard,
  openPage,
  podmanPs,
  selectRepo,
  startDashboard,
  watchLocalJobStarts,
} from './support.ts';
import type { Secrets } from './support.ts';

/**
 * A small public repository outside the sandboxes where the gate account has less than
 * triage. Small, because the repo view reads and draws every open Issue (R5.49, R9.15).
 */
export const READ_ONLY_REPO = 'octocat/git-consortium';
/** Above this many open Issues and PRs the read-only repository is too large to draw. */
const READ_ONLY_MAX_OPEN = 100;

const PREVIEW = /^(preview|next|continue|plan|check)\b/i;

/** Open dialogs only, so controls elsewhere on the page (for example run strips) never count as a confirm step. */
const openDialogs = (page: Page) => page.getByRole('dialog').or(page.getByRole('alertdialog'));
/** The Runner view's add and remove controls: the whole word anywhere in the name, as in the R9.17 check. */
export const RUNNER_ADD = /\badd\b/i;
export const RUNNER_REMOVE = /\bremove\b/i;
/** The Runner view's login control: the whole word `login` or `log in` anywhere in the name, also used by the login relay. */
export const RUNNER_LOGIN = /\blog ?in\b/i;

/** The repo view's operations (R9.15): Init where Nibfin is not used yet, Upgrade where it is. */
export const REPO_OPERATION = { init: /^init\b/i, upgrade: /^upgrade\b/i } as const;
export { repoViewOf } from './support.ts';

/**
 * Opens `repo` in the repo view and returns its `op` button. When the view does not show
 * `repo` as open, fails with that cause (see `selectRepo`). When it does not offer the
 * button, fails `rule` naming the repository, the one the view shows as open, whether the view
 * marks it as not using Nibfin, and the buttons shown.
 */
export async function repoOperation(
  page: Page,
  repo: string,
  op: keyof typeof REPO_OPERATION,
  rule: string,
): Promise<Locator> {
  await selectRepo(page, repo);
  return mustRepoButton(page, REPO_OPERATION[op], rule, repo);
}

/** The roles of a labelled group of radios or toggle buttons, such as a single- or multiple-choice toggle group. */
const GROUP_ROLES = new Set(['group', 'radiogroup', 'toolbar']);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Chooses `value` in a labelled group of radios or toggle buttons: the item named exactly
 * `value` (case-insensitive), a radio first, else a button. Returns `'already'` without
 * clicking when that item is already checked or pressed, else clicks it and returns
 * `'set'`. Throws naming the group's options when it has no such item.
 */
async function chooseInGroup(group: Locator, label: RegExp, value: string): Promise<'set' | 'already'> {
  const name = new RegExp(`^\\s*${escapeRegExp(value)}\\s*$`, 'i');
  const radio = group.getByRole('radio', { name });
  const item = (await radio.count()) ? radio.first() : group.getByRole('button', { name }).first();
  if (!(await item.count())) {
    const options = await group
      .getByRole('radio')
      .or(group.getByRole('button'))
      .allTextContents()
      .catch(() => [] as string[]);
    const listed = options.map((o) => `"${o.replace(/\s+/g, ' ').trim()}"`).join(', ') || 'none';
    throw new Error(`the ${label} group has no "${value}" option; options: ${listed}`);
  }
  const chosen =
    (await item.getAttribute('aria-checked')) === 'true' ||
    (await item.getAttribute('aria-pressed')) === 'true' ||
    (await item.isChecked().catch(() => false));
  if (chosen) return 'already';
  await item.click();
  return 'set';
}

/**
 * Sets a dialog field by its label: a group of radios or toggle buttons, a select, a
 * combobox, a checkbox or a text field. For a group it returns `'already'` when `value`
 * was already chosen and nothing was clicked; every other case returns `'set'`.
 */
export async function setField(d: Locator, label: RegExp, value: string | boolean): Promise<'set' | 'already'> {
  const f = d.getByLabel(label).first();
  if (!(await f.count())) throw new Error(`the dialog has no field labelled ${label}`);
  if (typeof value === 'boolean') {
    await f.setChecked(value);
    return 'set';
  }
  const tag = await f.evaluate((el) => el.tagName.toLowerCase());
  if (tag === 'fieldset' || GROUP_ROLES.has((await f.getAttribute('role')) ?? '')) return chooseInGroup(f, label, value);
  if (tag === 'select') {
    await f.selectOption({ label: value }).catch(() => f.selectOption(value));
    return 'set';
  }
  const role = await f.getAttribute('role');
  if (role === 'combobox' || tag === 'button') {
    await f.click();
    await d
      .page()
      .getByRole('option', { name: new RegExp(`^\\s*${value}\\s*$`, 'i') })
      .first()
      .click();
    return 'set';
  }
  await f.fill(value);
  return 'set';
}

/** One item of an operation preview as the Dashboard draws it (`<li data-item>`). */
export type PreviewItem = { text: string; noChange: boolean; transition: boolean };

/**
 * Reads each `[data-item]` row of the dialog. A row shows its transition when it holds a
 * `[data-slot="transition"]` element with a value besides its screen-reader words, or its own
 * text reads "State: <current> becomes <next>". The Dashboard draws the arrow as an aria-hidden
 * icon and puts no space between the elements, so the text holds no arrow glyph and nothing
 * marks a word boundary before "becomes".
 */
export async function readPreviewItems(d: Locator): Promise<PreviewItem[]> {
  return d.locator('[data-item]').evaluateAll((rows) =>
    rows.map((row) => {
      const text = (row.textContent ?? '').replace(/\s+/g, ' ').trim();
      const noChange = row.querySelector('[data-badge="no-change"]') !== null || /no change needed/i.test(text);
      const slot = [...row.querySelectorAll('[data-slot="transition"]')].some((t) =>
        /\S/.test((t.textContent ?? '').replace(/state:|becomes/gi, '')),
      );
      return { text, noChange, transition: slot || /State:\s*\S[\s\S]*?becomes\s*\S/i.test(text) };
    }),
  );
}

/** Why a preview fails R9.21 (no changed item, or a changed item without current → next), or undefined. */
export function previewProblem(items: PreviewItem[]): string | undefined {
  const n = items.length;
  if (!n) return '0 items read (no [data-item] element in the dialog)';
  const changed = items.filter((i) => !i.noChange);
  if (!changed.length) return `${n} items read, none changes (all marked No change needed)`;
  const missing = changed.filter((i) => !i.transition);
  if (!missing.length) return undefined;
  return `${n} items read, ${changed.length} change, ${missing.length} without current → next: ${listWithin(
    missing.map((i) => i.text),
    600,
    'items',
  )}`;
}

/** Proposal R9.21: each changed item of the `what` preview shows its current → next; names the items that do not (R1.14). */
export async function checkPreviewItems(d: Locator, what: string): Promise<void> {
  const items = await readPreviewItems(d);
  const problem = previewProblem(items);
  if (problem === undefined) return;
  const excerpt = items.length ? '' : `; dialog: ${(await d.innerText().catch(() => '')).slice(0, 300)}`;
  fail('R9.21', `each changed item of the ${what} preview to show its current → next`, problem + excerpt);
}

/** Preview → confirm → progress → read-back; returns the dialog's final text (Proposal R9.21, R9.22). */
export async function confirmedRun(page: Page, d: Locator, rule: string, what: string): Promise<string> {
  await (await mustButton(d, PREVIEW, rule, `the ${what} dialog`)).click();
  const confirm = d.getByRole('button', { name: CONFIRM }).first();
  await confirm
    .waitFor({ state: 'visible', timeout: 180_000 })
    .catch(() => fail(rule, `a confirm step in ${what}`, 'none after the preview'));
  await checkPreviewItems(d, what);
  await confirm.click();
  const end = Date.now() + 15 * 60_000;
  let text: string;
  for (;;) {
    text = await d.innerText().catch(() => '');
    if (/not confirmed|unconfirmed/i.test(text))
      fail('R9.22', `every ${what} item confirmed by read-back`, text.slice(-400));
    if (/\b(read.?back|confirmed|verified)\b/i.test(text) && !/\b(applying|in progress)\b/i.test(text)) break;
    if (/\b[a-z]+(?:_[a-z]+)+\b/.test(text) && /\b(failed|error)\b/i.test(text))
      fail(rule, `${what} to apply`, text.slice(-400));
    if (Date.now() > end) fail(rule, `${what} to reach the read-back step`, text.slice(-400));
    await sleep(1000);
  }
  return text;
}

/**
 * Reads the command schema straight from `GET /api/commands` on a Dashboard of its own
 * (Proposal R9.13, R5.23). The proof is one-time (R9.26), so the page under test keeps
 * its own Dashboard and proof.
 */
async function commandSchema(ctx: RunContext, secrets: Secrets): Promise<Map<string, SchemaInput[]>> {
  const dash = await startDashboard(ctx, secrets);
  try {
    const host = `127.0.0.1:${dash.port}`;
    const send = (method: string, path: string, headers: Record<string, string>) =>
      call(dash.port, method, path, { Host: host, ...headers }).catch((error: unknown) =>
        fail('R9.13 (R5.23)', `${method} ${path} to answer`, `the request failed: ${(error as Error).message}`),
      );
    const exchange = await send('POST', '/api/session', { 'X-Nibfin-Proof': dash.proof });
    const session = exchange.status >= 200 && exchange.status < 300 ? sessionFrom(exchange) : undefined;
    if (!session)
      fail(
        'R9.13 (R9.26)',
        'a session from the proof exchange',
        `HTTP ${exchange.status}${exchange.status >= 200 && exchange.status < 300 ? ' with no session field or header' : ''}`,
      );
    secrets.add(session);
    return commandSchemaFrom(await send('GET', '/api/commands', { 'X-Nibfin-Session': session }));
  } finally {
    await dash.stop();
  }
}

/** Opens each operation's dialog and compares its fields with the schema (R9.12, R9.13). */
async function commandDialogs(page: Page, ctx: RunContext, schema: Map<string, SchemaInput[]>, notes: string[]) {
  const problems: string[] = [];
  // A repo-view operation is opened on `repo`, a repository where the Dashboard offers it:
  // Init on one not using Nibfin yet, Upgrade on the execution sandbox.
  const open = async (view: 'runner' | 'repo', name: RegExp, command: string, repo = ctx.sandbox.execution) => {
    await gotoView(page, view);
    if (view === 'repo') await selectRepo(page, repo);
    const b =
      view === 'repo' ? await mustRepoButton(page, name, 'R9.12', repo) : await mustButton(page, name, 'R9.12', `the ${view} view`);
    await b.click();
    const d = await dialog(page);
    const inputs = schema.get(command);
    if (!inputs) problems.push(`${command}: not in /api/commands`);
    else problems.push(...fieldProblems(command, inputs, await dialogFields(d)));
    await closeDialog(page);
  };
  await open('runner', RUNNER_ADD, 'runner add');
  await open('runner', RUNNER_REMOVE, 'runner remove');
  await open('runner', RUNNER_LOGIN, 'login');
  await open('repo', REPO_OPERATION.init, 'init', READ_ONLY_REPO);
  await open('repo', REPO_OPERATION.upgrade, 'upgrade');
  for (const c of ['pause', 'resume', 'status']) if (!schema.has(c)) problems.push(`${c}: not in /api/commands`);
  check(await button(page, /refresh/i), 'R9.12', 'a Refresh control for status', 'none');
  check(
    !problems.length,
    'R9.13',
    'every dialog to list exactly the inputs of its command schema',
    problems.join('; '),
  );
  notes.push('every §5 command is offered; dialog fields match /api/commands');
}

/** R9.6: planning progress with elapsed time and cancel; the CLI preview has no progress lines. */
async function planningProgress(page: Page, ctx: RunContext, notes: string[]) {
  // Upgrade, because the execution sandbox already uses Nibfin and the view offers Upgrade there.
  const exec = ctx.sandbox.execution;
  await gotoView(page, 'repo');
  await (await repoOperation(page, exec, 'upgrade', 'R9.6')).click();
  let d = await dialog(page);
  await (await mustButton(d, PREVIEW, 'R9.6', 'the upgrade dialog')).click();
  let sawElapsed = false;
  let sawResult = false;
  let last = '';
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const t = await d.innerText().catch(() => '');
    last = t;
    const planning =
      Boolean(await button(d, /^cancel\b/i)) && !(await d.getByRole('button', { name: CONFIRM }).count());
    if (planning && /\b\d+(?:\.\d+)?\s?s\b|\b\d+:\d{2}\b/.test(t)) sawElapsed = true;
    // A checked item with its result next to the one still being checked.
    if (planning && sawElapsed && /no change needed|→|->|✓|✔|\b(ok|done|checked|passed)\b/i.test(t)) sawResult = true;
    if (sawElapsed && sawResult) break;
    if (!planning && (await d.getByRole('button', { name: CONFIRM }).count())) break;
    await sleep(100);
  }
  check(
    sawElapsed,
    'R9.6',
    'the item being checked to show an elapsed time during planning',
    'planning ended without one',
  );
  check(sawResult, 'R9.6', 'checked items listed with their results while planning goes on', last.slice(0, 300));
  await (await mustButton(d, /^cancel\b/i, 'R9.6', 'the planning step')).click();
  await sleep(3000);
  const confirmAfter = await openDialogs(page).getByRole('button', { name: CONFIRM }).filter({ visible: true }).count();
  check(confirmAfter === 0, 'R9.6', 'no confirm step after cancelling planning', 'a confirm button appeared');
  await closeDialog(page);

  const cli = await ctx.ghNibfin(['init']);
  const progress = `${cli.stdout}\n${cli.stderr}`
    .split('\n')
    .filter((l) => /\belapsed\b|\(\d+(?:\.\d+)?s\)|\bchecking\b.*\d+(?:\.\d+)?s/i.test(l));
  check(
    !progress.length,
    'R9.6',
    'the CLI preview of init without --yes to have no planning-progress lines',
    progress.slice(0, 3).join(' | '),
  );

  await (await mustRepoButton(page, REPO_OPERATION.upgrade, 'R9.6', exec)).click();
  d = await dialog(page);
  await (await mustButton(d, PREVIEW, 'R9.6', 'the upgrade dialog')).click();
  await d.getByRole('button', { name: CONFIRM }).first().waitFor({ state: 'visible', timeout: 180_000 });
  const preview = await d.innerText();
  await checkPreviewItems(d, 'upgrade');
  check(
    /no change needed/i.test(preview),
    'R9.21',
    'items already in place marked No change needed',
    preview.slice(0, 300),
  );
  await closeDialog(page);
  notes.push('upgrade planning shows progress and cancels; preview shows current → next and No change needed');
}

/** The read-only repository must be below triage for the account (and have an open Issue); otherwise a precondition, not a product failure. */
export async function readOnlyPrecondition(ctx: RunContext, opts: { openIssue?: boolean } = {}): Promise<void> {
  const { data } = await ctx.github.rest<{ permissions?: Record<string, boolean>; open_issues_count: number }>(
    'GET',
    `/repos/${READ_ONLY_REPO}`,
  );
  const p = data.permissions;
  if (!p || p.admin || p.maintain || p.push || p.triage)
    throw new Error(
      `precondition: GitHub does not report the account below triage on ${READ_ONLY_REPO} (permissions ${JSON.stringify(p)}); nothing is asserted about the product`,
    );
  if (data.open_issues_count > READ_ONLY_MAX_OPEN)
    throw new Error(
      `precondition: ${READ_ONLY_REPO} has ${data.open_issues_count} open Issues and PRs, more than ${READ_ONLY_MAX_OPEN}; pick a smaller repository. Nothing is asserted about the product`,
    );
  if (opts.openIssue) {
    const { data: open } = await ctx.github.rest<{ pull_request?: unknown }[]>(
      'GET',
      `/repos/${READ_ONLY_REPO}/issues?state=open&per_page=100`,
    );
    if (!open.some((i) => i.pull_request === undefined))
      throw new Error(`precondition: ${READ_ONLY_REPO} has no open Issue; nothing is asserted about the product`);
  }
}

/** R9.21, R9.22 failure: a plan on a repository the account cannot administer shows a code and a next step. */
async function failedPlan(page: Page, ctx: RunContext, notes: string[]) {
  await readOnlyPrecondition(ctx);
  await gotoView(page, 'repo');
  await (await repoOperation(page, READ_ONLY_REPO, 'init', 'R9.21')).click();
  const d = await dialog(page);
  await (await mustButton(d, PREVIEW, 'R9.21', 'the init dialog')).click();
  const text = await until(
    () => d.innerText(),
    (t) => /\b[a-z]+(?:_[a-z]+)+\b/.test(t) || /\bfail|error\b/i.test(t),
    120_000,
    1000,
  );
  check(/\b[a-z]+(?:_[a-z]+)+\b/.test(text), 'R9.21', 'a failure to show its reason code', text.slice(0, 300));
  check(
    /next step|try|run |ask|need|grant|permission/i.test(text),
    'R9.21',
    'a failure to show the next step',
    text.slice(0, 300),
  );
  check(
    !(await d.getByRole('button', { name: CONFIRM }).count()) && !/\b(success|succeeded|applied)\b/i.test(text),
    'R9.21',
    'no success or confirm step after a failure',
    text.slice(0, 300),
  );
  await closeDialog(page);
  notes.push(`init on ${READ_ONLY_REPO} fails with a code and next step`);
}

type Registrations = () => Promise<{ name: string; status: string }[]>;

/**
 * R9.21, R9.22: removes every local Runner through the Dashboard and adds as many back. Whether
 * the cycle passed or failed, the run's end state is restored for the later scenarios (see
 * `leaveOwnerSlots`). A failed restore fails the scenario as run state, naming the slots and
 * the cause, followed by the cycle's own failure if it had one.
 */
export async function runnerCycle(
  ctx: RunContext,
  secrets: Secrets,
  notes: string[],
  cycle: (ctx: RunContext, secrets: Secrets, regs: Registrations, notes: string[], count: number) => Promise<void> = runnerCycleSteps,
) {
  const regs: Registrations = () =>
    ctx.github.list<{ name: string; status: string }>(`/repos/${ctx.sandbox.execution}/actions/runners`, 'runners');
  // As many Runners as the nibfin step added; the cycle removes them and adds the same number back.
  const count = nibfinFacts(ctx).runnerCount;
  let failure: { error: unknown } | undefined;
  try {
    await cycle(ctx, secrets, regs, notes, count);
  } catch (error) {
    failure = { error };
  }
  await leaveOwnerSlots(ctx, count, notes, 'runner cycle', failure);
  if (failure) throw failure.error;
}

/**
 * Runs the part of dashboard-operations before its runner cycle (`early`). When it fails, the
 * Owner's Runner slots are still left restored for the later scenarios (see `leaveOwnerSlots`)
 * and the scenario fails with that first failure, unchanged when the restore succeeded; a
 * failed restore is appended to it as run state.
 */
export async function beforeRunnerCycle<T>(ctx: RunContext, count: number, early: () => Promise<T>): Promise<T> {
  try {
    return await early();
  } catch (error) {
    await leaveOwnerSlots(ctx, count, [], 'before the runner cycle', { error });
    throw error;
  }
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Leaves the run's end state for the later scenarios: exactly the slots claude-1 … claude-<count>
 * registered, online and labelled for the Owner (re-added through the CLI when one is not, see
 * `restoreOwnerSlots`), all on the scripted provider (Proposal R8.27). After the runner cycle,
 * whose new slots get the provider of the command that created them, the provider is set on
 * every slot even when nothing was re-added; before it, no slot was created, so the provider is
 * only checked. Whether the restore succeeded is recorded for the later scenarios' Runner
 * precondition (`withRunnerHistory`). A failed restore throws: after the runner cycle as run
 * state followed by the cycle's own failure, if any; before it, after the earlier failure,
 * which stays the scenario's reason and the error's cause.
 */
async function leaveOwnerSlots(
  ctx: RunContext,
  count: number,
  notes: string[],
  after: 'runner cycle' | 'before the runner cycle',
  failure?: { error: unknown },
): Promise<void> {
  const cycled = after === 'runner cycle';
  const when = cycled ? "dashboard-operations' runner cycle" : 'dashboard-operations failed before its runner cycle';
  let restored: Awaited<ReturnType<typeof restoreOwnerSlots>>;
  let failed: { error: unknown } | undefined;
  try {
    const host = runnerHostOf(ctx);
    restored = await restoreOwnerSlots(host, ctx.ghNibfin, count);
    recordRunnerEvent(ctx.github, {
      kind: 'restored',
      text: `the Owner's slots were restored after ${when}${restored ? `: ${gapText(restored)}` : ' (nothing was missing)'}`,
    });
    if (!restored && cycled) await setRunnerProvider(host, 'scripted', slotsOf(count), count);
    await requireProvider(host, 'scripted', count);
  } catch (error) {
    failed = { error };
  }
  if (failed) {
    const cause = text(failed.error).replace(/^run state: /, '');
    const restore = `run state: restoring the Runners on the scripted provider after ${cycled ? 'the runner cycle' : when}: ${cause}`;
    recordRunnerEvent(ctx.github, { kind: 'restore-failed', text: restore });
    // Before the runner cycle the earlier failure stays the scenario's reason and the cause.
    if (!cycled && failure)
      throw new Error(`${text(failure.error)}; run state: restoring the Owner's Runners after this failure also failed: ${cause}`, {
        cause: failure.error,
      });
    const also = failure ? `; the runner cycle had also failed: ${text(failure.error)}` : '';
    throw new Error(restore + also, { cause: failed.error });
  }
  if (failure) return;
  notes.push(
    restored
      ? `the Owner's Runner slots were re-added through the CLI after the runner cycle (${gapText(restored)}); the ${count} Runners are back on the scripted provider`
      : `the ${count} Runners are back on the scripted provider`,
  );
}

async function runnerCycleSteps(
  ctx: RunContext,
  secrets: Secrets,
  regs: Registrations,
  notes: string[],
  count: number,
) {
  const before = await regs();
  let dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    await gotoView(page, 'runner');
    await (await mustButton(page, RUNNER_REMOVE, 'R9.21', 'the Runner view')).click();
    const d = await dialog(page);
    await setField(d, /provider/i, 'claude');
    const del = d.getByLabel(/delete.?login/i);
    if (await del.count()) await del.first().setChecked(false);
    await confirmedRun(page, d, 'R9.21', 'runner remove');
    const after = await until(regs, (x) => !x.some((r) => before.some((b) => b.name === r.name)), 120_000);
    check(
      !after.some((r) => before.some((b) => b.name === r.name)),
      'R9.22',
      'the removed Runners gone from GitHub',
      after.map((r) => r.name).join(', '),
    );
  } finally {
    await dash.stop();
  }

  dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    check(
      (await activeView(page)) === 'runner',
      'R9.18',
      'the Runner view first when the host has no Runner',
      String(await activeView(page)),
    );
    const t = await bodyText(page);
    check(/runner add/i.test(t) && /\binit\b/i.test(t), 'R9.18', 'a runner add → init guide', t.slice(0, 300));
    await (await mustButton(page, RUNNER_ADD, 'R9.21', 'the Runner view')).click();
    const d = await dialog(page);
    await setField(d, /provider/i, 'claude');
    await setField(d, /count/i, String(count));
    await confirmedRun(page, d, 'R9.21', 'runner add');
    const online = await until(regs, (x) => x.filter((r) => r.status === 'online').length >= count, 180_000);
    check(
      online.filter((r) => r.status === 'online').length === count,
      'R9.22',
      `${count} online Runner registrations after runner add`,
      online.map((r) => `${r.name} ${r.status}`).join(', '),
    );
  } finally {
    await dash.stop();
  }

  dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    check(
      (await activeView(page)) === 'person',
      'R9.18',
      'the person view first when the host has Runners',
      String(await activeView(page)),
    );
  } finally {
    await dash.stop();
  }
  notes.push(
    'runner remove and add went through preview, confirm, progress and read-back; entry view follows the Runners',
  );
}

/** R9.20: resume and pause F without confirmation; disabled below triage. */
async function pauseResume(ctx: RunContext, secrets: Secrets, f: Fixtures, notes: string[]) {
  const gh = ctx.github;
  await assertQuietSandboxes({ github: gh, sandboxes: ctx.sandbox, podmanPs: () => podmanPs(ctx), log: ctx.log });
  const F = await readIssue(gh, f.F.repo, f.F.number);
  const A = await readIssue(gh, f.A.repo, f.A.number);
  const pre = pauseResumePreconditions(F, A, await blockedBy(gh, F));
  if (pre.length) throw new Error(`precondition for R9.20 on fixture F: ${pre.join('; ')}; nothing was changed`);

  const watcher = await watchLocalJobStarts(ctx);
  const dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    await gotoView(page, 'person');
    const from = Date.now();
    const el = issueElement(page, F.title);
    await el
      .getByRole('button', { name: /^resume\b/i })
      .first()
      .waitFor({ state: 'visible', timeout: 90_000 })
      .catch(() => {});
    await (await mustButton(el, /^resume\b/i, 'R9.20', 'fixture F')).click();
    await sleep(1500);
    check(
      !(await openDialogs(page).getByRole('button', { name: CONFIRM }).filter({ visible: true }).count()),
      'R9.21',
      'resume without a confirmation step',
      'a confirm button appeared',
    );
    const resumed = await until(
      () => readIssue(gh, F.repo, F.number),
      (i) => !i.labels.includes('pause') && !i.labels.includes('pending'),
      60_000,
      2000,
    );
    check(
      !resumed.labels.includes('pause') && !resumed.labels.includes('pending'),
      'R9.20',
      'resume to remove pause and pending on GitHub',
      `[${resumed.labels.join(', ')}]`,
    );
    await page.waitForTimeout(3000);
    await (await mustButton(issueElement(page, F.title), /^pause\b/i, 'R9.20', 'fixture F after resume')).click();
    await sleep(1500);
    check(
      !(await openDialogs(page).getByRole('button', { name: CONFIRM }).filter({ visible: true }).count()),
      'R9.21',
      'pause without a confirmation step',
      'a confirm button appeared',
    );
    const paused = await until(
      () => readIssue(gh, F.repo, F.number),
      (i) => i.labels.includes('pause'),
      60_000,
      2000,
    );
    check(paused.labels.includes('pause'), 'R9.20', 'pause to add pause on GitHub', `[${paused.labels.join(', ')}]`);

    // Below triage: disabled with an explanation. Writes nothing.
    await readOnlyPrecondition(ctx, { openIssue: true });
    await gotoView(page, 'repo');
    await selectRepo(page, READ_ONLY_REPO);
    const toggles = page.getByRole('button', { name: /^(pause|resume)\b/i });
    await toggles
      .first()
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(() => fail('R9.20', `pause or resume controls on ${READ_ONLY_REPO}'s Issues`, 'none'));
    const n = await toggles.count();
    for (let i = 0; i < n; i++)
      check(
        await toggles.nth(i).isDisabled(),
        'R9.20',
        `pause/resume disabled on ${READ_ONLY_REPO}`,
        'an enabled control',
      );
    const why = `${await bodyText(page)} ${(await toggles.first().getAttribute('title')) ?? ''} ${(await toggles.first().getAttribute('aria-description')) ?? ''}`;
    check(/triage|permission/i.test(why), 'R9.20', 'an explanation that triage permission is needed', 'none');

    await sleep(90_000);
    const starts = startsInWindow(watcher.starts(), from, Date.now());
    if (starts.length) {
      const open = await gh.list<{ number: number }>(`/repos/${ctx.sandbox.execution}/pulls?state=open`);
      fail(
        'R4.9 via R9.20',
        'no local Job after resuming fixture F (blocked by the open, undelivered A)',
        `${starts.length} Nibfin container start(s) at ${starts.map((s) => new Date(s.at).toISOString()).join(', ')}; open PRs: ${open.map((p) => p.number).join(', ') || 'none'}`,
      );
    }
    notes.push('F resumed and paused without confirmation and read back; no local Job; disabled below triage');
  } finally {
    await dash.stop();
    await watcher.stop();
  }
}

export const dashboardOperations = defineScenario({
  id: 'dashboard-operations',
  rules: ['R9.12', 'R9.13', 'R9.18', 'R9.20', 'R9.21', 'R9.22', 'R9.6'],
  requires: ['nibfin'],
  async run(ctx, secrets) {
    const notes: string[] = [];
    // A failure here, before the runner cycle, still leaves the Owner's Runners restored for the
    // later Dashboard scenarios.
    const f = await beforeRunnerCycle(ctx, nibfinFacts(ctx).runnerCount, async () => {
      const fixtures = await ensureFixtures(ctx.github, ctx.sandbox);
      const schema = await commandSchema(ctx, secrets);
      const dash = await startDashboard(ctx, secrets);
      try {
        const { page } = await openPage(ctx);
        await openDashboard(page, dash);
        await commandDialogs(page, ctx, schema, notes);
        await planningProgress(page, ctx, notes);
        await failedPlan(page, ctx, notes);
      } finally {
        await dash.stop();
      }
      return fixtures;
    });
    await runnerCycle(ctx, secrets, notes);
    await pauseResume(ctx, secrets, f, notes);
    return notes.join('; ');
  },
});
