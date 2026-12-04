// Proposal R9.12, R9.13, R9.18 and R9.20–R9.22: operations through the Dashboard. Each operation
// goes through its dialog to the confirm step; what the preview shows is not judged here.
import type { Locator, Page } from 'playwright-core';
import type { RunContext } from '../../src/types.ts';
import { nibfinFacts } from '../lib/github.ts';
import { downProblem, hostText, providerProblem, readHostStatus, slotTotal } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { requireProvider, restoreOwnerSlots, setRunnerProvider, slotsToClaude } from '../lib/runner-env.ts';
import { gapText, recordRunnerEvent, runnerHostOf, waitForIdleRunners } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import {
  buttonNamesFromAriaSnapshot,
  buttonsFromAriaSnapshot,
  check,
  CONFIRM,
  commandSchemaFrom,
  fail,
  fieldProblems,
  issuesNotDrawnMessage,
  noToggleMessage,
  notInNibfinMarker,
  pauseResumePreconditions,
  sessionFrom,
  shownButtons,
  viewStatus,
} from './checks.ts';
import type { SchemaInput, SnapshotButton } from './checks.ts';
import { blockedBy, ensureFixtures, readIssue, until } from './github.ts';
import type { Fixtures } from './github.ts';
import { GUIDE, guideInOrder, guideSteps, guideText } from './runner-checks.ts';
import {
  bodyText,
  bounded,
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
  openRepo,
  readLists,
  readRepoIssues,
  readRepoShown,
  selectRepo,
  startDashboard,
  waitForEntryView,
} from './support.ts';
import type { Secrets } from './support.ts';
import { inPage, visibleText, visibleTexts } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

/**
 * A small public repository outside the sandboxes where the gate account has less than
 * triage. Small, because the repo view reads and draws every open Issue (R5.49, R9.15).
 */
export const READ_ONLY_REPO = 'octocat/git-consortium';
/** Above this many open Issues and PRs the read-only repository is too large to draw. */
const READ_ONLY_MAX_OPEN = 100;

export const PREVIEW = /^(preview|next|continue|plan|check)\b/i;

/** Open dialogs only, so controls elsewhere on the page (for example run strips) never count as a confirm step. */
const openDialogs = (page: Page) => page.getByRole('dialog').or(page.getByRole('alertdialog'));
/** The Runner view's add and remove controls: the whole word anywhere in the name, as in the R9.17 check. */
export const RUNNER_ADD = /\badd\b/i;
export const RUNNER_REMOVE = /\bremove\b/i;
/** The Runner view's login control: the whole word `login` or `log in` anywhere in the name, also used by the login relay. */
export const RUNNER_LOGIN = /\blog ?in\b/i;

/** The Runner view's setup control ("Set up…", "Setup"), as the whole words at the start of the name. */
export const RUNNER_SETUP = /^set ?up\b/i;
/** The Runner view's upgrade control. */
export const RUNNER_UPGRADE = /^upgrade\b/i;

/** The repo view's operation (R9.15): Init where Nibfin is not used yet. Upgrade belongs to the host, in the Runner view. */
export const REPO_OPERATION = { init: /^init\b/i } as const;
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
    const options = await visibleTexts(group.getByRole('radio').or(group.getByRole('button'))).catch(
      () => [] as string[],
    );
    const listed = options.map((o) => `"${o}"`).join(', ') || 'none';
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
export type PreviewItem = { text: string; noChange: boolean };

/**
 * Reads each `[data-item]` row of the dialog: its text and whether it is marked No change
 * needed. Used only to name the dialog's state in a failure message (R1.14); the scenario does
 * not judge what the preview shows.
 */
export async function readPreviewItems(d: Locator): Promise<PreviewItem[]> {
  return d.locator('[data-item]').evaluateAll(
    inPage((rows, _arg: unknown, read) =>
      (rows as ReadElement[]).map((row) => {
        const text = read.text(row);
        const noChange = row.querySelectorAll('[data-badge="no-change"]').length > 0 || /no change needed/i.test(text);
        return { text, noChange };
      }),
    ),
  );
}

/**
 * An elapsed time as planning shows it next to the item being checked, such as `3 s`, `1.5s` or
 * `1:05`; read only to name the dialog's state when its confirm step does not appear (R1.14).
 */
const ELAPSED = /\b\d+(?:\.\d+)?\s?s\b|\b\d+:\d{2}\b/;
/** A snake_case cause code such as `permission_denied`; a failure only together with {@link FAILED} (R9.21, R1.14). */
const CAUSE_CODE = /\b[a-z]+(?:_[a-z]+)+\b/;
const FAILED = /\b(failed|error)\b/i;
/** Wording that offers a next step after a failure (R9.21, R1.14). */
const NEXT_STEP = /next step|try|run |ask|need|grant|permission/i;
/** Buttons that leave or go back in a dialog, and so never stand for its confirm step. */
const NOT_CONFIRM = /^(cancel|close|back|done|dismiss)\b/i;
/** Wording that the progress step reached its read-back, and wording that it is still applying. */
const READ_BACK = /\b(read.?back|confirmed|verified)\b/i;
const APPLYING = /\b(applying|in progress)\b/i;
/** Read-back wording for an item that did not match (R9.22). */
const NOT_CONFIRMED = /not confirmed|unconfirmed/i;
/** How long the progress step may take to reach its read-back or a failure after Confirm. */
const PROGRESS_WAIT_MS = 15 * 60_000;
/** How long the confirm step may take to appear after Preview. */
const CONFIRM_WAIT_MS = 180_000;
/** Bound on each read of the dialog at the deadline, so a closed or hung page cannot hold up the failure. */
const STATE_READ_MS = 2_000;

/** What the dialog showed when its confirm step did not appear after Preview. */
export interface ConfirmWaitState {
  /** A dialog or alertdialog is still open; undefined when that could not be read. */
  open: boolean | undefined;
  /** The dialog's heading just before Preview was clicked, and at the deadline. */
  headingBefore?: string;
  heading?: string;
  /** A button {@link CONFIRM} matches exists but is not visible. */
  confirmHidden: boolean;
  /** Planning is still shown at the deadline; see {@link stillPlanning}. */
  planning: boolean;
  /**
   * The text of the first shown dialog element holding text of its own that shows an elapsed
   * time, such as the item being checked; inline elements inside it are part of that text.
   */
  checking?: string;
  items: PreviewItem[];
  /** The cause code shown with "failed" or "error", and the next step shown with it. */
  code?: string;
  nextStep?: string;
  /** The buttons the dialog shows; undefined when they could not be read. */
  buttons: string[] | undefined;
  /** The dialog's text, whitespace-collapsed; empty when it could not be read. */
  excerpt: string;
  /** Time from the Preview click to the deadline. */
  elapsedMs: number;
}

/**
 * Whether a dialog still shows planning at the confirm-step deadline: a Cancel button and no
 * confirm button, and either no preview row yet or a line with
 * an elapsed time (the item being checked). A finished preview keeps its Cancel button too, so
 * preview rows without an elapsed-time line count as a preview, not as planning.
 */
export function stillPlanning(s: { cancel: boolean; confirms: number; items: number; checking?: string }): boolean {
  return s.cancel && !s.confirms && (!s.items || s.checking !== undefined);
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The state a dialog was in when its confirm step did not appear after Preview; see {@link confirmWaitKind}. */
export type ConfirmWaitKind =
  | 'unreadable'
  | 'closed'
  | 'replaced'
  | 'failure'
  | 'planning'
  | 'unmatched'
  | 'nothingToChange'
  | 'changedNoConfirm'
  | 'nothing';

/**
 * Whether a named button could stand for a confirm step that {@link CONFIRM} does not match: it
 * has a name, and neither {@link CONFIRM}, {@link PREVIEW} nor {@link NOT_CONFIRM} matches it.
 */
const unmatchedConfirmLike = (b: string) =>
  b !== '(unnamed)' && !CONFIRM.test(b) && !PREVIEW.test(b) && !NOT_CONFIRM.test(b);

/** The buttons a dialog shows that look like a confirm step but {@link CONFIRM} does not match. */
function confirmLikeButtons(s: ConfirmWaitState): string[] {
  return (s.buttons ?? []).filter(unmatchedConfirmLike);
}

/**
 * Classifies the dialog's state when its confirm step did not appear after Preview, taking the
 * first that applies: unreadable, closed, replaced (a different heading than before Preview), a
 * planning failure, still planning, a confirm-like button {@link CONFIRM} does not match (only
 * with changed items), a preview whose items are all No change needed, changed items with no
 * confirm step, and nothing read. {@link describeConfirmWait} names the same state, so a caller
 * that accepts one kind and the failure text can never disagree about the dialog.
 */
export function confirmWaitKind(s: ConfirmWaitState): ConfirmWaitKind {
  const changed = s.items.some((i) => !i.noChange);
  if (s.open === undefined) return 'unreadable';
  if (!s.open) return 'closed';
  if (s.headingBefore !== undefined && s.heading !== undefined && s.headingBefore !== s.heading) return 'replaced';
  if (s.code !== undefined) return 'failure';
  if (s.planning) return 'planning';
  if (changed && confirmLikeButtons(s).length) return 'unmatched';
  if (s.items.length && !changed) return 'nothingToChange';
  if (changed) return 'changedNoConfirm';
  return 'nothing';
}

/**
 * Names the state a dialog was in when its confirm step did not appear after Preview, so the
 * failure tells a Dashboard fault, a harness misreading and slow planning apart (R9.21, R1.14).
 * The preview items are read only to name that state, never judged. Returns the rule to fail
 * (always `rule`) and the observed text: the first state that applies (closed
 * or replaced, planning failure, still planning, a confirm-like button {@link CONFIRM} does not
 * match, all No change needed, changed items with no confirm step, nothing read), then the
 * heading, item counts, buttons and the time since the Preview click. It never calls a state
 * transient.
 */
export function describeConfirmWait(
  s: ConfirmWaitState,
  rule: string,
): { rule: string; observed: string } {
  const changed = s.items.filter((i) => !i.noChange).length;
  const inPlace = s.items.length - changed;
  const quote = (t: string | undefined, n = 80) => (t === undefined ? 'none' : `"${clip(t, n)}"`);
  let state: string;
  let withExcerpt = false;
  switch (confirmWaitKind(s)) {
    case 'unreadable':
      state = 'whether a dialog is still open could not be read';
      break;
    case 'closed':
      state = 'the dialog closed';
      break;
    case 'replaced':
      state = `the dialog was replaced: heading ${quote(s.headingBefore)} → ${quote(s.heading)}`;
      break;
    case 'failure':
      state = `a planning failure with code ${s.code}; next step: ${s.nextStep === undefined ? 'none shown' : quote(s.nextStep, 160)}; this is a gh-nibfin Dashboard fault`;
      break;
    case 'planning': {
      withExcerpt = !s.items.length;
      const checking =
        s.checking === undefined ? 'no item with an elapsed time shown' : `checking ${quote(s.checking, 120)}`;
      state = `still planning at the deadline: ${checking}, ${s.items.length} items checked`;
      break;
    }
    case 'unmatched':
      state = `a confirm-like button that CONFIRM ${CONFIRM} does not match: ${quote(confirmLikeButtons(s)[0], 40)}`;
      break;
    case 'nothingToChange':
      state = `a preview with all ${s.items.length} items No change needed and no confirm step`;
      break;
    case 'changedNoConfirm':
      state = `a preview with ${changed} items to change and ${inPlace} No change needed but no confirm step; this is a gh-nibfin Dashboard defect`;
      break;
    case 'nothing':
      state = 'no planning, no failure and no preview item shown';
      withExcerpt = true;
      break;
  }
  const details = [
    `heading ${quote(s.heading)}`,
    `${changed} items change, ${inPlace} No change needed`,
    ...(s.open ? [shownButtons(s.buttons)] : []),
    ...(s.confirmHidden ? [`a button CONFIRM matches exists but is hidden`] : []),
    `after ${Math.round(s.elapsedMs / 1000)} s from the Preview click`,
    ...(withExcerpt && !s.items.length
      ? [s.excerpt ? `dialog: ${clip(s.excerpt, 400)}` : 'the dialog text could not be read']
      : []),
  ];
  return { rule, observed: `${state}; ${details.join('; ')}` };
}

/** Wording that an operation succeeded or was applied; after a failure it must not appear in the plan result (R9.21). */
const SUCCESS = /\b(success|succeeded|applied)\b/i;

/** One region of the dialog that shows the result of a plan: an alert (a failure) or a status. */
export interface PlanResultRegion {
  role: 'alert' | 'status';
  text: string;
}

/** The init dialog's parts by region after Preview (see {@link FailedPlanRead}). */
export interface PlanRegions {
  /** Each shown `role="alert"` or `role="status"` region outside the help text, in document order. */
  results: PlanResultRegion[];
  /** The command's description and help text: what `aria-describedby` names and each `details`. */
  help: string[];
  /** The remaining text the dialog shows (inputs, preview lines), used only to say what it showed. */
  rest: string[];
  /** The dialog's `data-phase`, only reported. */
  phase?: string;
}

/**
 * What the init dialog showed after Preview on a repository the account cannot administer,
 * read once with every part bounded (see `readFailedPlan`). The dialog's parts are kept apart so
 * the R9.21 failure checks judge only the plan result, never the command's help text (R9.13).
 */
export interface FailedPlanRead {
  /** A dialog or alertdialog is still open; undefined when that could not be read. */
  open: boolean | undefined;
  /** The dialog's parts by region; undefined when they could not be read. */
  regions: PlanRegions | undefined;
  /** The buttons the dialog shows; undefined when they could not be read. */
  buttons: SnapshotButton[] | undefined;
  items: PreviewItem[];
  heading?: string;
}

/**
 * Judges R9.21's failure branch on init's plan result: a failure (an alert, or a result with a
 * cause code) that shows its reason code and a next step, with no confirm button anywhere in the
 * dialog and no success wording in the plan result. The help text is never judged; success
 * wording found there is only reported. Returns undefined when the check passes, or else the
 * expected and observed text for an R9.21 failure. The first case that applies is reported:
 * a dialog part that could not be read (so unreadable buttons never pass the confirm check), no
 * failure shown, then the code, next-step and no-success-or-confirm checks in that order. Each
 * failure names the confirm-like buttons, every success word with its context and where it was,
 * the code and next step found, and a bounded excerpt of the plan result (R1.14).
 */
export function failedPlanProblem(r: FailedPlanRead, repo: string): { expected: string; observed: string } | undefined {
  const quote = (t: string, n: number) => `"${clip(t, n)}"`;
  const results = r.regions?.results ?? [];
  const resultsText = results.map((x) => x.text).join(' ');
  const planResult = results.length
    ? `plan result: ${quote(results.map((x) => `${x.role}: ${x.text}`).join(' | '), 400)}`
    : 'no alert or status shown';
  if (r.open !== true || r.regions === undefined || r.buttons === undefined) {
    const unread = [
      ...(r.open === undefined ? ['whether the dialog is open could not be read'] : []),
      ...(r.open === false ? ['the dialog closed'] : []),
      ...(r.regions === undefined ? ["the dialog's regions could not be read"] : []),
      ...(r.buttons === undefined ? ["the dialog's buttons could not be read"] : []),
    ];
    const read = [
      ...(r.heading === undefined ? [] : [`heading ${quote(r.heading, 120)}`]),
      ...(r.regions === undefined ? [] : [planResult]),
    ];
    return {
      expected: `init on ${repo} to fail with a reason code and next step, and no confirm step`,
      observed: [...unread, ...read].join('; '),
    };
  }
  const success: string[] = [];
  const findSuccess = (text: string, where: string) => {
    for (const m of text.matchAll(new RegExp(SUCCESS.source, 'gi'))) {
      const at = m.index ?? 0;
      const around = `${at > 40 ? '…' : ''}${text.slice(Math.max(0, at - 40), at + m[0].length + 40)}${at + m[0].length + 40 < text.length ? '…' : ''}`;
      success.push(`"${m[0]}" in ${where}: "${around.replace(/\s+/g, ' ').trim()}"`);
    }
  };
  findSuccess(resultsText, 'the plan result');
  for (const h of r.regions.help) findSuccess(h, 'the help text');
  const inResult = SUCCESS.test(resultsText);
  const names = r.buttons.map((b) => b.name);
  const confirmLike = names.filter((n) => CONFIRM.test(n) || unmatchedConfirmLike(n));
  const confirms = names.filter((n) => CONFIRM.test(n));
  const buttonsText = confirmLike.length
    ? `confirm-like buttons: ${confirmLike.map((n) => `button ${quote(n, 40)} (CONFIRM ${CONFIRM.test(n) ? 'matches' : 'does not match'})`).join(', ')}`
    : 'no confirm-like button';
  const successText = success.length ? `success wording: ${success.join(', ')}` : 'no success wording';
  const code = results.map((x) => CAUSE_CODE.exec(x.text)?.[0]).find((c) => c !== undefined);
  const nextStep = NEXT_STEP.test(resultsText)
    ? (results.find((x) => NEXT_STEP.test(x.text))?.text ?? resultsText)
    : undefined;
  const changed = r.items.filter((i) => !i.noChange).length;
  if (!results.some((x) => x.role === 'alert') && code === undefined) {
    const shown = [
      `phase ${r.regions.phase === undefined ? 'not shown' : quote(r.regions.phase, 40)}`,
      results.length ? results.map((x) => `${x.role}: ${quote(x.text, 160)}`).join(', ') : 'no alert or status shown',
      `${changed} items change, ${r.items.length - changed} No change needed`,
      shownButtons(names),
      buttonsText,
      ...(success.length ? [successText] : []),
      `dialog: ${r.regions.rest.length ? quote(r.regions.rest.join(' '), 400) : 'no other text'}`,
    ];
    return {
      expected: `init on ${repo} to fail with a reason code and next step (R9.21)`,
      observed: `init on ${repo} did not fail: ${shown.join('; ')}`,
    };
  }
  const observed = [
    `reason code ${code ?? 'none found'}`,
    `next step ${nextStep === undefined ? 'none found' : quote(nextStep, 160)}`,
    buttonsText,
    successText,
    planResult,
  ].join('; ');
  if (code === undefined) return { expected: 'a failure to show its reason code', observed };
  if (nextStep === undefined) return { expected: 'a failure to show the next step', observed };
  if (confirms.length || inResult) return { expected: 'no success or confirm step after a failure', observed };
  return undefined;
}

/** The dialog's heading (or its accessible label when it has no heading), or undefined when none can be read. */
async function dialogHeading(d: Locator): Promise<string | undefined> {
  const read = async () => {
    const h = d.getByRole('heading').first();
    const t = (await h.count())
      ? await visibleText(h)
      : await d.getAttribute('aria-label', { timeout: STATE_READ_MS });
    return t === null ? undefined : clip(t, 120) || undefined;
  };
  return bounded(read(), STATE_READ_MS);
}

/**
 * The visible text of each shown element of the dialog (the dialog included) that holds a
 * non-empty text node of its own, in document order. Each piece is one paragraph, item or label
 * as drawn, so a single one can be quoted; inline elements inside it belong to its text.
 */
function dialogSegments(d: Locator): Promise<string[]> {
  return d.evaluate(
    inPage((root, _arg: unknown, read) => {
      const r = root as ReadElement;
      return [r, ...Array.from(r.querySelectorAll('*'))]
        .filter((e) => read.shown(e) && read.ownText(e))
        .map((e) => read.text(e));
    }),
  );
}

/** Reads the dialog's state at the confirm-step deadline; each part is bounded, and an unreadable one is left undefined or empty. */
async function readConfirmWaitState(
  page: Page,
  d: Locator,
  headingBefore: string | undefined,
  clickedAt: number,
): Promise<ConfirmWaitState> {
  const elapsedMs = Date.now() - clickedAt;
  const count = await bounded(openDialogs(page).count(), STATE_READ_MS);
  const open = count === undefined ? undefined : count > 0;
  const text = open ? await dialogText(d) : '';
  const confirm = d.getByRole('button', { name: CONFIRM });
  const confirms = open ? ((await bounded(confirm.count(), STATE_READ_MS)) ?? 0) : 0;
  const confirmHidden =
    confirms > 0 && (await bounded(confirm.first().isVisible(), STATE_READ_MS)) === false;
  const cancel = open ? await bounded(button(d, /^cancel\b/i), STATE_READ_MS) : undefined;
  const segments = open ? ((await bounded(dialogSegments(d), STATE_READ_MS)) ?? []) : [];
  const failed = CAUSE_CODE.test(text) && FAILED.test(text);
  const nextStep = failed ? segments.find((t) => NEXT_STEP.test(t)) : undefined;
  const checking = segments.find((t) => ELAPSED.test(t));
  const items = open ? ((await bounded(readPreviewItems(d), STATE_READ_MS)) ?? []) : [];
  return {
    open,
    headingBefore,
    heading: open ? await dialogHeading(d) : undefined,
    confirmHidden,
    planning: stillPlanning({ cancel: Boolean(cancel), confirms, items: items.length, checking }),
    checking,
    items,
    code: failed ? CAUSE_CODE.exec(text)?.[0] : undefined,
    nextStep,
    buttons: open
      ? await bounded(d.ariaSnapshot({ timeout: STATE_READ_MS }).then(buttonNamesFromAriaSnapshot), STATE_READ_MS)
      : undefined,
    excerpt: text,
    elapsedMs,
  };
}

/**
 * The dialog's parts by region (see {@link FailedPlanRead}), read in the page with the shared
 * reader. A result region is a shown `role="alert"` or `role="status"` element outside every
 * `details` and not inside another result region; the help text is what the dialog's
 * `aria-describedby` names plus each `details`; the rest is every other shown element holding
 * text of its own (the filter `dialogSegments` uses), outside the help, the heading, the labelled-by
 * title and the result regions.
 */
const readPlanRegions = inPage((root, _arg: unknown, read) => {
  const r = root as ReadElement;
  const all = [r, ...Array.from(r.querySelectorAll('*'))];
  const ids = (attr: string) => new Set((r.getAttribute(attr) ?? '').split(/\s+/).filter(Boolean));
  const described = ids('aria-describedby');
  const labelled = ids('aria-labelledby');
  const withId = (set: Set<string>) => all.filter((e) => set.has(e.getAttribute('id') ?? ''));
  const helpRoots = [...withId(described), ...Array.from(r.querySelectorAll('details'))];
  const headings = [...withId(labelled), ...Array.from(r.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]'))];
  const resultRoots = Array.from(r.querySelectorAll('[role="alert"], [role="status"]')).filter(
    (e) => read.shown(e) && !e.closest('details') && !e.parentElement?.closest('[role="alert"], [role="status"]'),
  );
  const inside = (e: ReadElement, roots: ReadElement[]) => {
    for (let a: ReadElement | null = e; a && a !== r.parentElement; a = a.parentElement) if (roots.includes(a)) return true;
    return false;
  };
  const phased = r.getAttribute('data-phase') === null ? r.querySelectorAll('[data-phase]')[0] : r;
  return {
    results: resultRoots
      .map((e) => ({ role: e.getAttribute('role') === 'alert' ? ('alert' as const) : ('status' as const), text: read.text(e) }))
      .filter((x) => x.text !== ''),
    help: helpRoots.map((e) => read.text(e)).filter((t) => t !== ''),
    rest: all
      .filter((e) => read.shown(e) && read.ownText(e) && !inside(e, [...helpRoots, ...headings, ...resultRoots]))
      .map((e) => read.text(e)),
    phase: phased?.getAttribute('data-phase') ?? undefined,
  };
});

/** Reads the init dialog after Preview for {@link failedPlanProblem}; each part is bounded, and an unreadable one is left undefined or empty. */
export async function readFailedPlan(page: Page, d: Locator): Promise<FailedPlanRead> {
  const count = await bounded(openDialogs(page).count(), STATE_READ_MS);
  const open = count === undefined ? undefined : count > 0;
  if (!open) return { open, regions: undefined, buttons: undefined, items: [] };
  return {
    open,
    regions: await bounded(d.evaluate(readPlanRegions), STATE_READ_MS),
    buttons: await bounded(d.ariaSnapshot({ timeout: STATE_READ_MS }).then(buttonsFromAriaSnapshot), STATE_READ_MS),
    items: (await bounded(readPreviewItems(d), STATE_READ_MS)) ?? [],
    heading: await dialogHeading(d),
  };
}

/** What {@link awaitConfirm} waits for and how it fails. */
export interface ConfirmWait {
  rule: string;
  /** The operation, as in "a confirm step in <what>". */
  what: string;
  /** `Date.now()` at the Preview click. */
  clickedAt: number;
  /** The dialog's heading just before the Preview click. */
  headingBefore: string | undefined;
  timeoutMs?: number;
}

/**
 * Waits for the dialog's confirm button after Preview (R9.21). Returns the button when it is
 * visible by the deadline (180 s unless `timeoutMs` says otherwise), or else the dialog's state
 * read at the deadline, without failing.
 */
export async function waitForConfirm(
  page: Page,
  d: Locator,
  w: ConfirmWait,
): Promise<{ confirm: Locator } | { state: ConfirmWaitState }> {
  const confirm = d.getByRole('button', { name: CONFIRM }).first();
  const shown = await confirm.waitFor({ state: 'visible', timeout: w.timeoutMs ?? CONFIRM_WAIT_MS }).then(
    () => true,
    () => false,
  );
  if (shown) return { confirm };
  return { state: await readConfirmWaitState(page, d, w.headingBefore, w.clickedAt) };
}

/** Fails `<rule>: expected a confirm step in <what>; observed <state>` (see {@link describeConfirmWait}). */
function failConfirmWait(s: ConfirmWaitState, w: ConfirmWait): never {
  const r = describeConfirmWait(s, w.rule);
  return fail(r.rule, `a confirm step in ${w.what}`, r.observed);
}

/**
 * Waits for the dialog's confirm button after Preview (R9.21) and returns it. When none is
 * visible by the deadline, fails `<rule>: expected a confirm step in <what>; observed <state>`
 * naming what the dialog showed (see {@link describeConfirmWait}) instead of Playwright's raw
 * timeout. A preview whose items are all No change needed fails too.
 */
export async function awaitConfirm(page: Page, d: Locator, w: ConfirmWait): Promise<Locator> {
  const r = await waitForConfirm(page, d, w);
  if ('state' in r) failConfirmWait(r.state, w);
  return r.confirm;
}

/**
 * After the upgrade dialog's Preview click, waits for its confirm step (R9.21) and returns the
 * scenario note; it never clicks Confirm. R9.21 does not say whether a confirm step must appear
 * when every item is already No change needed (不需變更), so that state, read at the end of the
 * full wait, is noted as not judged with its item count and buttons. Every other state without a
 * confirm button fails as {@link awaitConfirm} does. The preview items only classify the state;
 * they are not judged.
 */
export async function upgradeConfirmOrNothingToChange(page: Page, d: Locator, w: ConfirmWait): Promise<string> {
  const r = await waitForConfirm(page, d, w);
  if ('confirm' in r) return `${w.what} reaches the confirm step after Preview (closed without confirming)`;
  if (confirmWaitKind(r.state) !== 'nothingToChange') failConfirmWait(r.state, w);
  return `${w.what} confirm step not judged (${w.rule}): the preview listed all ${r.state.items.length} items No change needed (不需變更) and no confirm step, so nothing would change; ${shownButtons(r.state.buttons)}; closed without confirming`;
}

/** Clicks the dialog's Preview button and returns the heading read just before and the click time. */
async function clickPreview(d: Locator, rule: string, where: string) {
  const preview = await mustButton(d, PREVIEW, rule, where);
  const headingBefore = await dialogHeading(d);
  const clickedAt = Date.now();
  await preview.click();
  return { headingBefore, clickedAt };
}

/**
 * The dialog's visible text (see `visibleText`), read once and bounded; empty when it cannot be
 * read (for example after the dialog closed).
 */
async function dialogText(d: Locator): Promise<string> {
  return (await bounded(visibleText(d), STATE_READ_MS)) ?? '';
}

/** Text the dialog shows at the end of a step: every `has` pattern matches and `not`, when given, does not. */
type DialogEnd = { has: RegExp[]; not?: RegExp };

const endsIn = (text: string, ends: DialogEnd[]) =>
  ends.some((e) => e.has.every((r) => r.test(text)) && !(e.not?.test(text) ?? false));

/**
 * Waits, with one bounded Playwright wait (`page.waitForFunction`), until the open dialog's
 * visible text shows one of `ends`, then reads the dialog's text once; at the timeout it reads
 * the text shown then. The wait and the read use the same reader (see `visibleText`), so the
 * wait ends only on text the caller then classifies: adjacent elements read with a space between
 * them, so word-boundary patterns still match where the Dashboard puts no whitespace, and hidden
 * text never ends the wait. Each check looks the dialog up again, as `d` does (the last visible
 * dialog or alertdialog), so a dialog the page re-draws as a new element is still followed.
 */
async function waitForDialogText(d: Locator, ends: DialogEnd[], timeoutMs: number): Promise<string> {
  // Regular expressions cannot cross into the page, so each goes as its source and flags.
  type Source = [string, string];
  const sources: { has: Source[]; not: Source | null }[] = ends.map((e) => ({
    has: e.has.map((r): Source => [r.source, r.flags]),
    not: e.not ? [e.not.source, e.not.flags] : null,
  }));
  type Shown = ReadElement & { checkVisibility(): boolean };
  // The page calls this with `sources` as its first argument; the reader is built into it.
  const ended = inPage((list: typeof sources, _arg: unknown, read) => {
    const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): Iterable<Shown> } }).document;
    const open = [...doc.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog')].filter((el) =>
      el.checkVisibility(),
    );
    const el = open.at(-1);
    if (el === undefined) return false;
    const t = read.text(el);
    return list.some(
      (e) => e.has.every(([s, f]) => new RegExp(s, f).test(t)) && !(e.not && new RegExp(e.not[0], e.not[1]).test(t)),
    );
  });
  await d
    .page()
    .waitForFunction(
      ended as (list: typeof sources) => boolean,
      sources,
      { timeout: timeoutMs },
    )
    .catch(() => {});
  return dialogText(d);
}

/** The last part of a dialog text for a failure message, or a note that it could not be read. */
const tail = (t: string) => (t ? t.slice(-400) : 'the dialog text could not be read');

/** A read-back with nothing still applying, and a failure with a cause code. */
const READ_BACK_END: DialogEnd = { has: [READ_BACK], not: APPLYING };
const FAILED_END: DialogEnd = { has: [CAUSE_CODE, FAILED] };
/** The ends of the progress step after Confirm: an item not confirmed (R9.22), a read-back, a failure. */
const PROGRESS_ENDS: DialogEnd[] = [{ has: [NOT_CONFIRMED] }, READ_BACK_END, FAILED_END];

/**
 * Preview → confirm → progress → read-back; returns the dialog's final text (Proposal R9.21,
 * R9.22). `confirmMs` bounds the wait for the confirm step (180 s by default) and `progressMs`
 * the wait after Confirm for the read-back or a failure (15 min by default).
 *
 * After Confirm it waits, with one bounded Playwright wait, until the dialog shows one of the
 * end states: an item not confirmed by read-back (fails R9.22), a read-back with nothing still
 * applying (passes), or a cause code with "failed" or "error" (fails `rule`); see
 * {@link waitForDialogText}. When none appears in time it fails `rule` naming the dialog text at
 * the deadline (R1.14).
 */
export async function confirmedRun(
  page: Page,
  d: Locator,
  rule: string,
  what: string,
  opts: { confirmMs?: number; progressMs?: number } = {},
): Promise<string> {
  const clicked = await clickPreview(d, rule, `the ${what} dialog`);
  const confirm = await awaitConfirm(page, d, { rule, what, ...clicked, timeoutMs: opts.confirmMs });
  await confirm.click();
  const text = await waitForDialogText(d, PROGRESS_ENDS, opts.progressMs ?? PROGRESS_WAIT_MS);
  if (NOT_CONFIRMED.test(text)) fail('R9.22', `every ${what} item confirmed by read-back`, tail(text));
  if (endsIn(text, [READ_BACK_END])) return text;
  if (endsIn(text, [FAILED_END])) fail(rule, `${what} to apply`, tail(text));
  return fail(rule, `${what} to reach the read-back step`, tail(text));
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
async function commandDialogs(page: Page, schema: Map<string, SchemaInput[]>, notes: string[]) {
  const problems: string[] = [];
  // Without `repo` the operation is opened from the Runner view. Init is opened in the repo view of a
  // repository not using Nibfin yet, where the Dashboard offers it.
  const open = async (name: RegExp, command: string, repo?: string) => {
    await gotoView(page, repo === undefined ? 'runner' : 'repo');
    if (repo !== undefined) await selectRepo(page, repo);
    const b =
      repo === undefined ? await mustButton(page, name, 'R9.12', 'the Runner view') : await mustRepoButton(page, name, 'R9.12', repo);
    await b.click();
    const d = await dialog(page);
    const inputs = schema.get(command);
    if (!inputs) problems.push(`${command}: not in /api/commands`);
    else problems.push(...fieldProblems(command, inputs, await dialogFields(d)));
    await closeDialog(page);
  };
  // Setup is only opened: its preview would already talk to Cloudflare and GitHub.
  await open(RUNNER_SETUP, 'setup');
  await open(RUNNER_ADD, 'runner add');
  await open(RUNNER_REMOVE, 'runner remove');
  await open(RUNNER_LOGIN, 'login');
  await open(RUNNER_UPGRADE, 'upgrade');
  await open(REPO_OPERATION.init, 'init', READ_ONLY_REPO);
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

/**
 * R9.21: Upgrade, opened from the Runner view, goes from Preview to its confirm step. A preview that
 * lists every item as No change needed and offers no confirm step is noted as not judged, since
 * R9.21 leaves that case open; see {@link upgradeConfirmOrNothingToChange}. The dialog is then
 * closed without confirming, so Upgrade is never applied; what the preview shows is not judged.
 */
async function upgradeConfirmStep(page: Page, notes: string[]) {
  await gotoView(page, 'runner');
  await (await mustButton(page, RUNNER_UPGRADE, 'R9.21', 'the Runner view')).click();
  const d = await dialog(page);
  const clicked = await clickPreview(d, 'R9.21', 'the upgrade dialog');
  const note = await upgradeConfirmOrNothingToChange(page, d, { rule: 'R9.21', what: 'upgrade', ...clicked });
  await closeDialog(page);
  notes.push(note);
}

/**
 * The read-only repository must be below triage for the account (and have an open Issue);
 * otherwise a precondition, not a product failure. With `openIssue`, returns the titles of its
 * open Issues (pull requests excluded); otherwise `[]`.
 */
export async function readOnlyPrecondition(ctx: RunContext, opts: { openIssue?: boolean } = {}): Promise<string[]> {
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
    const { data: open } = await ctx.github.rest<{ title: string; pull_request?: unknown }[]>(
      'GET',
      `/repos/${READ_ONLY_REPO}/issues?state=open&per_page=100`,
    );
    const titles = open.filter((i) => i.pull_request === undefined).map((i) => i.title);
    if (!titles.length)
      throw new Error(`precondition: ${READ_ONLY_REPO} has no open Issue; nothing is asserted about the product`);
    return titles;
  }
  return [];
}

/** R9.21, R9.22 failure: a plan on a repository the account cannot administer shows a code and a next step. */
async function failedPlan(page: Page, ctx: RunContext, notes: string[]) {
  await readOnlyPrecondition(ctx);
  await gotoView(page, 'repo');
  await (await repoOperation(page, READ_ONLY_REPO, 'init', 'R9.21')).click();
  const d = await dialog(page);
  await (await mustButton(d, PREVIEW, 'R9.21', 'the init dialog')).click();
  // Wait up to 120 s for the plan to end: every end draws an alert or status region or a confirm
  // button, and planning draws none. The help text cannot end the wait. At the deadline the
  // dialog is read and judged anyway, so the failure names what it showed.
  await d
    .locator('[role="alert"], [role="status"]')
    .or(d.getByRole('button', { name: CONFIRM }))
    .filter({ visible: true })
    .first()
    .waitFor({ state: 'visible', timeout: 120_000 })
    .catch(() => {});
  const r = await readFailedPlan(page, d);
  const p = failedPlanProblem(r, READ_ONLY_REPO);
  if (p) fail('R9.21', p.expected, p.observed);
  await closeDialog(page);
  const code = r.regions?.results.map((x) => CAUSE_CODE.exec(x.text)?.[0]).find((c) => c !== undefined);
  notes.push(`init on ${READ_ONLY_REPO} fails with code ${code ?? '(none)'} and a next step`);
}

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
  cycle: (ctx: RunContext, secrets: Secrets, notes: string[], count: number) => Promise<void> = runnerCycleSteps,
) {
  // As many Runners as the nibfin step added; the cycle removes them and adds the same number back.
  const count = nibfinFacts(ctx).runnerCount;
  let failure: { error: unknown } | undefined;
  try {
    await cycle(ctx, secrets, notes, count);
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
 * Leaves the run's end state for the later scenarios: exactly `count` Runner slots on a nibfin-host
 * that is running and connected to the Worker (re-added through the CLI when they are not, see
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
    restored = await restoreOwnerSlots(host, count);
    recordRunnerEvent(ctx.github, {
      kind: 'restored',
      text: `the Owner's slots were restored after ${when}${restored ? `: ${gapText(restored)}` : ' (nothing was missing)'}`,
    });
    if (!restored && cycled) await setRunnerProvider(host, 'scripted', count);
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

/** How long status may take to show that the Dashboard's runner remove took the last slot away. */
const REMOVED_WAIT_MS = 120_000;
/** How long status may take to show the added slots on a nibfin-host connected to its Worker. */
const ADDED_WAIT_MS = 180_000;

/**
 * Prepares the slots for the Dashboard's `runner remove` (Proposal R9.21, R9.22): waits until every one
 * is idle, so no job is cut off, and moves them from `scripted` to `claude` in the settings, because
 * the command removes one named provider's slots and the Dashboard offers no `scripted`.
 */
export async function slotsForRemoval(host: RunnerHost, count: number): Promise<void> {
  await waitForIdleRunners(host, count);
  await slotsToClaude(host);
}

/** Why status does not show that the last slot is gone, or undefined when it does; unread slots are never taken for none. */
export function removedProblem(status: HostStatus): string | undefined {
  if (status.host === 'unknown' || status.nibfinHost?.installed === null) return 'the slots could not be read';
  const left = slotTotal(status);
  return left ? `${left} slot(s) are left` : undefined;
}

/** Why status does not show `count` claude slots on a nibfin-host that serves them, or undefined when it does. */
export const addedProblem = (status: HostStatus, count: number): string | undefined =>
  providerProblem(status, 'claude', count) ?? downProblem(status);

async function runnerCycleSteps(ctx: RunContext, secrets: Secrets, notes: string[], count: number) {
  const host = runnerHostOf(ctx);
  const read = () => readHostStatus(host.ghNibfin);
  await slotsForRemoval(host, count);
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
  } finally {
    await dash.stop();
  }
  const removed = await until(read, (s) => removedProblem(s) === undefined, REMOVED_WAIT_MS);
  check(removedProblem(removed) === undefined, 'R9.22', 'no Runner slot after the Dashboard removed them', () =>
    `${removedProblem(removed)}; ${hostText(removed)}`,
  );

  dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    const openedAt = Date.now();
    await openDashboard(page, dash);
    const v = await waitForEntryView(page, 'runner', { openedAt, status: hostText(removed) });
    check(v.settled, 'R9.18', 'the Runner view first when the host has no Runner', v.observed);
    const steps = guideSteps(await until(() => readLists(page), (lists) => guideInOrder(guideSteps(lists)), GUIDE_DRAW_MS, 500));
    if (!guideInOrder(steps))
      fail(
        'R9.18',
        `a guide with the steps ${GUIDE.join(' → ')} when the host has no Runner`,
        `${guideText(steps)}; ${hostText(removed)}; page text: ${JSON.stringify((await bodyText(page)).slice(0, 300))}`,
      );
    await (await mustButton(page, RUNNER_ADD, 'R9.21', 'the Runner view')).click();
    const d = await dialog(page);
    await setField(d, /provider/i, 'claude');
    await setField(d, /count/i, String(count));
    await confirmedRun(page, d, 'R9.21', 'runner add');
  } finally {
    await dash.stop();
  }
  const added = await until(read, (s) => addedProblem(s, count) === undefined, ADDED_WAIT_MS);
  check(
    addedProblem(added, count) === undefined,
    'R9.22',
    `${count} claude slots on a connected nibfin-host after the Dashboard added them`,
    () => `${addedProblem(added, count)}; ${hostText(added)}`,
  );

  dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    const openedAt = Date.now();
    await openDashboard(page, dash);
    const v = await waitForEntryView(page, 'person', { openedAt, status: hostText(added) });
    check(v.settled, 'R9.18', 'the person view first when the host has Runners', v.observed);
  } finally {
    await dash.stop();
  }
  notes.push(
    `runner remove and add went through preview, confirm, progress and read-back; without a Runner the guide shows ${GUIDE.join(' → ')}; entry view follows the Runners`,
  );
}

/** Whether an open dialog shows a visible confirm button, read once. */
const confirmShown = async (page: Page) =>
  (await openDialogs(page).getByRole('button', { name: CONFIRM }).filter({ visible: true }).count()) > 0;

/** How long the repo view may take to draw the read-only repository's open Issues. */
const ISSUES_DRAW_MS = 60_000;
/** How long a drawn Issue may take to draw its pause/resume control. */
const TOGGLE_WAIT_MS = 15_000;
/** How many drawn Issue elements a missing-control failure reads for their buttons. */
const ISSUES_READ_MAX = 5;
/** How long the Runner view may take to draw the guide's steps. */
const GUIDE_DRAW_MS = 10_000;
/** Bound on each read of the page for a failure's view state. */
const VIEW_READ_MS = 2_000;

/** R9.20: resume and pause F without confirmation; disabled below triage. */
async function pauseResume(ctx: RunContext, secrets: Secrets, f: Fixtures, notes: string[]) {
  const gh = ctx.github;
  const F = await readIssue(gh, f.F.repo, f.F.number);
  const A = await readIssue(gh, f.A.repo, f.A.number);
  const pre = pauseResumePreconditions(F, A, await blockedBy(gh, F));
  if (pre.length) throw new Error(`precondition for R9.20 on fixture F: ${pre.join('; ')}; nothing was changed`);

  const dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    await gotoView(page, 'person');
    const el = issueElement(page, F.title);
    await el
      .getByRole('button', { name: /^resume\b/i })
      .first()
      .waitFor({ state: 'visible', timeout: 90_000 })
      .catch(() => {});
    await (await mustButton(el, /^resume\b/i, 'R9.20', 'fixture F')).click();
    // GitHub's labels changing shows the click took effect, so the page has had that whole wait
    // to show a confirm step; one shown instead would keep the labels and fail R9.21 here first.
    const resumed = await until(
      () => readIssue(gh, F.repo, F.number),
      (i) => !i.labels.includes('pause') && !i.labels.includes('pending'),
      60_000,
      2000,
    );
    check(!(await confirmShown(page)), 'R9.21', 'resume without a confirmation step', 'a confirm button appeared');
    check(
      !resumed.labels.includes('pause') && !resumed.labels.includes('pending'),
      'R9.20',
      'resume to remove pause and pending on GitHub',
      `[${resumed.labels.join(', ')}]`,
    );
    // Wait up to 90 s for the Pause button the resumed Issue shows; mustButton then fails naming the buttons shown.
    await el
      .getByRole('button', { name: /^pause\b/i })
      .first()
      .waitFor({ state: 'visible', timeout: 90_000 })
      .catch(() => {});
    await (await mustButton(el, /^pause\b/i, 'R9.20', 'fixture F after resume')).click();
    const paused = await until(
      () => readIssue(gh, F.repo, F.number),
      (i) => i.labels.includes('pause'),
      60_000,
      2000,
    );
    check(!(await confirmShown(page)), 'R9.21', 'pause without a confirmation step', 'a confirm button appeared');
    check(paused.labels.includes('pause'), 'R9.20', 'pause to add pause on GitHub', `[${paused.labels.join(', ')}]`);

    // Below triage: disabled with an explanation. Writes nothing.
    // Only controls inside the repository's own Issue elements count, so a failure can tell
    // Issues drawn without controls apart from no Issues drawn (R9.15, R9.19).
    const titles = await readOnlyPrecondition(ctx, { openIssue: true });
    await gotoView(page, 'repo');
    await selectRepo(page, READ_ONLY_REPO);
    const expected = { repo: READ_ONLY_REPO, titles };
    const seen = await readRepoIssues(page, titles, {
      drawMs: ISSUES_DRAW_MS,
      toggleMs: TOGGLE_WAIT_MS,
      maxRead: ISSUES_READ_MAX,
    });
    if (!seen.drawn.length) {
      const open = await openRepo(page);
      const text = await bounded(bodyText(page), VIEW_READ_MS);
      // What the view showed instead: its Issue links, sections, collapsed disclosures and
      // status elements, so the failure names it (R1.14) and quotes only real status text.
      const shown = await readRepoShown(page, READ_ONLY_REPO);
      throw new Error(
        issuesNotDrawnMessage(
          expected,
          ISSUES_DRAW_MS,
          { open, notInNibfin: notInNibfinMarker([text ?? '']) },
          viewStatus(shown?.status, text),
          { shown, groupsOpened: seen.groupsOpened },
        ),
      );
    }
    const toggles = seen.toggles;
    const n = await toggles.count();
    if (!n) throw new Error(noToggleMessage(expected, seen.drawn.length, seen.reads, seen.unread, seen.rowsOpened));
    for (let i = 0; i < n; i++)
      check(
        await toggles.nth(i).isDisabled(),
        'R9.20',
        `pause/resume disabled on ${READ_ONLY_REPO}`,
        'an enabled control',
      );
    const why = `${await bodyText(page)} ${(await toggles.first().getAttribute('title')) ?? ''} ${(await toggles.first().getAttribute('aria-description')) ?? ''}`;
    check(/triage|permission/i.test(why), 'R9.20', 'an explanation that triage permission is needed', 'none');

    notes.push('F resumed and paused without confirmation and read back; disabled below triage');
  } finally {
    await dash.stop();
  }
}

export const dashboardOperations = defineScenario({
  id: 'dashboard-operations',
  rules: ['R9.12', 'R9.13', 'R9.18', 'R9.20', 'R9.21', 'R9.22'],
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
        await commandDialogs(page, schema, notes);
        await upgradeConfirmStep(page, notes);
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
