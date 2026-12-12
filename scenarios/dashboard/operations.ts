// Proposal R9.12, R9.13, R9.18 and R9.20–R9.22: operations through the Dashboard. Each operation
// goes through its dialog to the confirm step; what the preview shows is not judged here.
import type { Locator, Page } from 'playwright-core';
import type { RunContext } from '../../src/types.ts';
import type { GitHub } from '../../src/host/github.ts';
import { addLabels, nibfinFacts, READ_ONLY_REPO, removeLabel } from '../lib/github.ts';
import { downProblem, hostText, providerProblem, readHostStatus, slotTotal } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { requireProvider, restoreOwnerSlots, setRunnerProvider, slotsToClaude } from '../lib/runner-env.ts';
import { gapText, recordRunnerEvent, runnerHostOf, waitForIdleRunners } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import {
  buttonNamesFromAriaSnapshot,
  check,
  CONFIRM,
  commandSchemaFrom,
  fail,
  fieldProblems,
  fixtureLabelRestore,
  fixtureRestoreNote,
  fixtureRestoreProblem,
  FIXTURE_F,
  issuesNotDrawnMessage,
  noToggleMessage,
  notInNibfinMarker,
  pauseResumePreconditions,
  sessionFrom,
  shownButtons,
  toggleMissDiagnosis,
  viewStatus,
} from './checks.ts';
import type { PauseView, Read, SchemaInput, ToggleMissReads } from './checks.ts';
import { blockedBy, ensureFixtures, readIssue, until } from './github.ts';
import type { Fixtures, Issue } from './github.ts';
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

/** Above this many open Issues and PRs the read-only repository is too large to draw. */
const READ_ONLY_MAX_OPEN = 100;

export const PREVIEW = /^(preview|next|continue|plan|check)\b/i;

/** Open dialogs only, so controls elsewhere on the page (for example run strips) never count as a confirm step. */
const openDialogs = (page: Page) => page.getByRole('dialog').or(page.getByRole('alertdialog'));
/**
 * The Station view's add control: "Add to station…" on a provider that is not on the station, or
 * "Station options…" on one that is; both open `station add`. The guide's "Add Claude…" matches too.
 */
export const STATION_ADD = /\badd\b|\bstation options\b/i;
/** The Station view's remove control ("Remove from station…"), which opens `station remove`. */
export const STATION_REMOVE = /\bremove\b/i;
/** The Station view's login control: the whole word `login` or `log in` anywhere in the name, also used by the login relay. */
export const STATION_LOGIN = /\blog ?in\b/i;

/** The Station view's setup control ("Set up…", "Setup"), as the whole words at the start of the name. */
export const STATION_SETUP = /^set ?up\b/i;
/** The Station view's upgrade control. */
export const STATION_UPGRADE = /^upgrade\b/i;

/** The repo view's operation (R9.15): Init where Nibfin is not used yet. Upgrade belongs to the host, in the Station view. */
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
export type PreviewItem = { text: string; noChange: boolean; badges: string[] };

/**
 * Reads each `[data-item]` row of the dialog: its text, whether it is marked No change
 * needed, and the non-empty `data-badge` values of its descendants in document order. Used only to name the dialog's state in a failure message (R1.14); the scenario does
 * not judge what the preview shows.
 */
export async function readPreviewItems(d: Locator): Promise<PreviewItem[]> {
  return d.locator('[data-item]').evaluateAll(
    inPage((rows, _arg: unknown, read) =>
      (rows as ReadElement[]).map((row) => {
        const text = read.text(row);
        const noChange = row.querySelectorAll('[data-badge="no-change"]').length > 0 || /no change needed/i.test(text);
        const badges = Array.from(row.querySelectorAll('[data-badge]'))
          .map((b) => (b.getAttribute('data-badge') ?? '').trim())
          .filter((b) => b !== '');
        return { text, noChange, badges };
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

/** How many changed rows a failure quotes, and how long each quoted row and badge may be. */
const QUOTED_ROWS = 6;
const QUOTED_ROW_CHARS = 120;
const QUOTED_BADGE_CHARS = 30;

/**
 * Whether a preview row is a manual owner step: a change the Dashboard shows as one only a person
 * can make outside it (its `data-badge="blocked"` badge, labelled "Needs you"; R5.40's App
 * settings link is one). Matched on the badge, not the wording, which may appear elsewhere in a
 * row. A row marked No change needed is never one.
 */
export const manualOwnerStep = (i: PreviewItem): boolean => !i.noChange && i.badges.includes('blocked');

/** The changed rows as read, quoted with their badges and bounded; observation only. */
function quotedChangedRows(items: PreviewItem[]): string {
  const rows = items.filter((i) => !i.noChange);
  const shown = rows.slice(0, QUOTED_ROWS).map((r) => {
    const badges = r.badges.length
      ? `[badges: ${r.badges.map((b) => clip(b, QUOTED_BADGE_CHARS)).join(', ')}]`
      : '[no badge]';
    return `"${clip(r.text, QUOTED_ROW_CHARS)}" ${badges}`;
  });
  const more = rows.length - shown.length;
  return `changed rows as read (observation only, not judged): ${shown.join('; ')}${more > 0 ? `; … and ${more} more not shown` : ''}`;
}

/** The state a dialog was in when its confirm step did not appear after Preview; see {@link confirmWaitKind}. */
export type ConfirmWaitKind =
  | 'unreadable'
  | 'closed'
  | 'replaced'
  | 'failure'
  | 'planning'
  | 'unmatched'
  | 'nothingToChange'
  | 'manualStepsOnly'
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
 * with a change Nibfin would perform), a preview whose items are all No change needed, a preview
 * whose changed items are all manual owner steps ({@link manualOwnerStep}), changed items Nibfin
 * would perform with no confirm step, and nothing read. {@link describeConfirmWait} names the same state, so a caller
 * that accepts one kind and the failure text can never disagree about the dialog.
 */
export function confirmWaitKind(s: ConfirmWaitState): ConfirmWaitKind {
  const changed = s.items.some((i) => !i.noChange);
  const performable = s.items.some((i) => !i.noChange && !manualOwnerStep(i));
  if (s.open === undefined) return 'unreadable';
  if (!s.open) return 'closed';
  if (s.headingBefore !== undefined && s.heading !== undefined && s.headingBefore !== s.heading) return 'replaced';
  if (s.code !== undefined) return 'failure';
  if (s.planning) return 'planning';
  if (performable && confirmLikeButtons(s).length) return 'unmatched';
  if (s.items.length && !changed) return 'nothingToChange';
  if (!performable && changed) return 'manualStepsOnly';
  if (performable) return 'changedNoConfirm';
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
  const kind = confirmWaitKind(s);
  switch (kind) {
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
    case 'manualStepsOnly':
      state = `a preview with ${changed} items to change, all manual owner steps (data-badge "blocked", shown as Needs you), and ${inPlace} No change needed and no confirm step`;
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
    ...(kind === 'changedNoConfirm' || kind === 'unmatched' || kind === 'manualStepsOnly' ? [quotedChangedRows(s.items)] : []),
    ...(s.open ? [shownButtons(s.buttons)] : []),
    ...(s.confirmHidden ? [`a button CONFIRM matches exists but is hidden`] : []),
    `after ${Math.round(s.elapsedMs / 1000)} s from the Preview click`,
    ...(withExcerpt && !s.items.length
      ? [s.excerpt ? `dialog: ${clip(s.excerpt, 400)}` : 'the dialog text could not be read']
      : []),
  ];
  return { rule, observed: `${state}; ${details.join('; ')}` };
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

/**
 * R9.21's Progress failure branch (reason code and next step after confirm) is not judged: no
 * Dashboard operation in the gate fails safely after confirm, and init on a repository the
 * account cannot administer succeeds (R5.87) instead of failing.
 */
const R921_PROGRESS_FAILURE_NOT_EXERCISED =
  "R9.21's Progress failure branch (reason code and next step after confirm) was not exercised: no Dashboard operation in the gate fails safely after confirm, and init on a repository the account cannot administer succeeds (R5.87)";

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
  const items = open ? ((await bounded(readPreviewItems(d), STATE_READ_MS)) ?? []) : [];
  // A plan row's "failed" state (for example "State: failed becomes active") is not a failure.
  const outside = withoutItems(text, items.map((i) => i.text));
  const failed = CAUSE_CODE.test(outside) && FAILED.test(outside);
  const nextStep = failed ? segments.find((t) => NEXT_STEP.test(t)) : undefined;
  const checking = segments.find((t) => ELAPSED.test(t));
  return {
    open,
    headingBefore,
    heading: open ? await dialogHeading(d) : undefined,
    confirmHidden,
    planning: stillPlanning({ cancel: Boolean(cancel), confirms, items: items.length, checking }),
    checking,
    items,
    code: failed ? CAUSE_CODE.exec(outside)?.[0] : undefined,
    nextStep,
    buttons: open
      ? await bounded(d.ariaSnapshot({ timeout: STATE_READ_MS }).then(buttonNamesFromAriaSnapshot), STATE_READ_MS)
      : undefined,
    excerpt: text,
    elapsedMs,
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
 * full wait, is noted as not judged with its item count and buttons. So is a preview whose
 * changed items are all manual owner steps (R5.40, see {@link manualOwnerStep}), which leaves
 * Nibfin nothing to confirm; its rows, badges and buttons are quoted. Every other state without a
 * confirm button fails as {@link awaitConfirm} does. The preview items only classify the state;
 * they are not judged.
 */
export async function upgradeConfirmOrNothingToChange(page: Page, d: Locator, w: ConfirmWait): Promise<string> {
  const r = await waitForConfirm(page, d, w);
  if ('confirm' in r) return `${w.what} reaches the confirm step after Preview (closed without confirming)`;
  const kind = confirmWaitKind(r.state);
  if (kind === 'manualStepsOnly') {
    const manual = r.state.items.filter((i) => !i.noChange).length;
    const noChange = r.state.items.length - manual;
    return `${w.what} confirm step not judged (${w.rule}): the preview listed ${manual} changed items, all manual owner steps for the owner to make (matched data-badge "blocked", Needs you; R5.40), and ${noChange} No change needed, and no confirm step, so Nibfin would perform nothing; ${quotedChangedRows(r.state.items)}; ${shownButtons(r.state.buttons)}; closed without confirming`;
  }
  if (kind !== 'nothingToChange') failConfirmWait(r.state, w);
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
type DialogEnd = { has: RegExp[]; not?: RegExp; outsideItems?: true };

/**
 * The dialog text with each plan row's own text (the `[data-item]` rows, read by the same reader
 * as the dialog) cut out, so a row's state value such as "State: failed becomes active" is not
 * taken for wording of the dialog itself.
 */
export function withoutItems(text: string, rowTexts: string[]): string {
  let out = text;
  for (const row of rowTexts) {
    const at = row === '' ? -1 : out.indexOf(row);
    if (at >= 0) out = `${out.slice(0, at)} ${out.slice(at + row.length)}`;
  }
  return out;
}

/** A dialog's text, and the same text without its plan rows (see {@link withoutItems}). */
interface DialogReading {
  text: string;
  outside: string;
}

/** Whether a reading shows one of `ends`: `has` on the outside text for an `outsideItems` end, `not` on the whole text. */
const endsIn = (r: DialogReading, ends: DialogEnd[]) =>
  ends.some(
    (e) =>
      e.has.every((p) => p.test(e.outsideItems ? r.outside : r.text)) && !(e.not?.test(r.text) ?? false),
  );

/**
 * Waits, with one bounded Playwright wait (`page.waitForFunction`), until the open dialog's
 * visible text shows one of `ends`, then reads the dialog's text once; at the timeout it reads
 * the text shown then. The wait and the read use the same reader (see `visibleText`), so the
 * wait ends only on text the caller then classifies: adjacent elements read with a space between
 * them, so word-boundary patterns still match where the Dashboard puts no whitespace, and hidden
 * text never ends the wait. Each check looks the dialog up again, as `d` does (the last visible
 * dialog or alertdialog), so a dialog the page re-draws as a new element is still followed.
 */
async function waitForDialogText(d: Locator, ends: DialogEnd[], timeoutMs: number): Promise<DialogReading> {
  // Regular expressions cannot cross into the page, so each goes as its source and flags.
  type Source = [string, string];
  const sources: { has: Source[]; not: Source | null; outside: boolean }[] = ends.map((e) => ({
    has: e.has.map((r): Source => [r.source, r.flags]),
    not: e.not ? [e.not.source, e.not.flags] : null,
    outside: e.outsideItems === true,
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
    // The text without the plan rows: each row's reading is cut out once, as `withoutItems` does.
    let o = t;
    for (const row of Array.from(el.querySelectorAll('[data-item]'), (r) => read.text(r))) {
      const at = row === '' ? -1 : o.indexOf(row);
      if (at >= 0) o = o.slice(0, at) + ' ' + o.slice(at + row.length);
    }
    return list.some(
      (e) =>
        e.has.every(([s, f]) => new RegExp(s, f).test(e.outside ? o : t)) &&
        !(e.not && new RegExp(e.not[0], e.not[1]).test(t)),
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
  // One bounded read of both texts, so a redraw between two reads cannot make them disagree.
  const readBoth = inPage((el, _arg: unknown, r) => {
    const t = r.text(el as ReadElement);
    let o = t;
    for (const row of Array.from((el as ReadElement).querySelectorAll('[data-item]'), (x) => r.text(x))) {
      const at = row === '' ? -1 : o.indexOf(row);
      if (at >= 0) o = o.slice(0, at) + ' ' + o.slice(at + row.length);
    }
    return { text: t, outside: o };
  });
  return (await bounded(d.first().evaluate(readBoth), STATE_READ_MS)) ?? { text: '', outside: '' };
}

/** The last part of a dialog text for a failure message, or a note that it could not be read. */
const tail = (t: string) => (t ? t.slice(-400) : 'the dialog text could not be read');

/**
 * A read-back with nothing still applying, and a failure with a cause code: "failed" or "error"
 * outside the plan rows with nothing still applying (R9.21, R1.14).
 */
const READ_BACK_END: DialogEnd = { has: [READ_BACK], not: APPLYING };
const FAILED_END: DialogEnd = { has: [CAUSE_CODE, FAILED], not: APPLYING, outsideItems: true };
/** The ends of the progress step after Confirm: an item not confirmed (R9.22), a read-back, a failure. */
const PROGRESS_ENDS: DialogEnd[] = [{ has: [NOT_CONFIRMED] }, READ_BACK_END, FAILED_END];

/**
 * Preview → confirm → progress → read-back; returns the dialog's final text (Proposal R9.21,
 * R9.22). `confirmMs` bounds the wait for the confirm step (180 s by default) and `progressMs`
 * the wait after Confirm for the read-back or a failure (15 min by default).
 *
 * After Confirm it waits, with one bounded Playwright wait, until the dialog shows one of the
 * end states: an item not confirmed by read-back (fails R9.22), a read-back with nothing still
 * applying (passes), or a cause code with "failed" or "error" outside the plan rows and with nothing
 * still applying (fails `rule`); see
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
  const reading = await waitForDialogText(d, PROGRESS_ENDS, opts.progressMs ?? PROGRESS_WAIT_MS);
  const { text } = reading;
  if (NOT_CONFIRMED.test(text)) fail('R9.22', `every ${what} item confirmed by read-back`, tail(text));
  if (endsIn(reading, [READ_BACK_END])) return text;
  if (endsIn(reading, [FAILED_END])) fail(rule, `${what} to apply`, tail(text));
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
  // Without `repo` the operation is opened from the Station view. Init is opened in the repo view of a
  // repository not using Nibfin yet, where the Dashboard offers it.
  const open = async (name: RegExp, command: string, repo?: string) => {
    await gotoView(page, repo === undefined ? 'station' : 'repo');
    if (repo !== undefined) await selectRepo(page, repo);
    const b =
      repo === undefined ? await mustButton(page, name, 'R9.12', 'the Station view') : await mustRepoButton(page, name, 'R9.12', repo);
    await b.click();
    const d = await dialog(page);
    const inputs = schema.get(command);
    if (!inputs) problems.push(`${command}: not in /api/commands`);
    else problems.push(...fieldProblems(command, inputs, await dialogFields(d)));
    await closeDialog(page);
  };
  // Setup is only opened: its preview would already talk to Cloudflare and GitHub.
  await open(STATION_SETUP, 'setup');
  await open(STATION_ADD, 'station add');
  await open(STATION_REMOVE, 'station remove');
  await open(STATION_LOGIN, 'login');
  await open(STATION_UPGRADE, 'upgrade');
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
 * R9.21: Upgrade, opened from the Station view, goes from Preview to its confirm step. A preview that
 * lists every item as No change needed, or only manual owner steps besides, and offers no confirm
 * step is noted as not judged, since R9.21 leaves that case open; see {@link upgradeConfirmOrNothingToChange}. The dialog is then
 * closed without confirming, so Upgrade is never applied; what the preview shows is not judged.
 */
async function upgradeConfirmStep(page: Page, notes: string[]) {
  await gotoView(page, 'station');
  await (await mustButton(page, STATION_UPGRADE, 'R9.21', 'the Station view')).click();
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

/**
 * R9.21, R9.22: removes the local station through the Dashboard (`station remove`) and adds its concurrent jobs back (`station add`). Whether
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
  // As many concurrent jobs as the nibfin step added; the cycle removes the station and adds the same number back.
  const count = nibfinFacts(ctx).runnerCount;
  let failure: { error: unknown } | undefined;
  try {
    await cycle(ctx, secrets, notes, count);
  } catch (error) {
    failure = { error };
  }
  await leaveOwnerSlots(ctx, count, notes, 'station cycle', failure);
  if (failure) throw failure.error;
}

/**
 * Runs the part of dashboard-operations before its station cycle (`early`). When it fails, the
 * Owner's station jobs are still left restored for the later scenarios (see `leaveOwnerSlots`)
 * and the scenario fails with that first failure, unchanged when the restore succeeded; a
 * failed restore is appended to it as run state.
 */
export async function beforeRunnerCycle<T>(ctx: RunContext, count: number, early: () => Promise<T>): Promise<T> {
  try {
    return await early();
  } catch (error) {
    await leaveOwnerSlots(ctx, count, [], 'before the station cycle', { error });
    throw error;
  }
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Leaves the run's end state for the later scenarios: exactly `count` concurrent jobs on a nibfin-host
 * that is running and connected to the Worker (re-added through the CLI when they are not, see
 * `restoreOwnerSlots`), all on the scripted provider (Proposal R8.27). After the station cycle,
 * whose new slots get the provider of the command that created them, the provider is set on
 * every slot even when nothing was re-added; before it, no slot was created, so the provider is
 * only checked. Whether the restore succeeded is recorded for the later scenarios' Runner
 * precondition (`withRunnerHistory`). A failed restore throws: after the station cycle as run
 * state followed by the cycle's own failure, if any; before it, after the earlier failure,
 * which stays the scenario's reason and the error's cause.
 */
async function leaveOwnerSlots(
  ctx: RunContext,
  count: number,
  notes: string[],
  after: 'station cycle' | 'before the station cycle',
  failure?: { error: unknown },
): Promise<void> {
  const cycled = after === 'station cycle';
  const when = cycled ? "dashboard-operations' station cycle" : 'dashboard-operations failed before its station cycle';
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
    const restore = `run state: restoring the station on the scripted provider after ${cycled ? 'the station cycle' : when}: ${cause}`;
    recordRunnerEvent(ctx.github, { kind: 'restore-failed', text: restore });
    // Before the station cycle the earlier failure stays the scenario's reason and the cause.
    if (!cycled && failure)
      throw new Error(`${text(failure.error)}; run state: restoring the Owner's station after this failure also failed: ${cause}`, {
        cause: failure.error,
      });
    const also = failure ? `; the station cycle had also failed: ${text(failure.error)}` : '';
    throw new Error(restore + also, { cause: failed.error });
  }
  if (failure) return;
  notes.push(
    restored
      ? `the Owner's station jobs were re-added through the CLI after the station cycle (${gapText(restored)}); the ${count} concurrent jobs of the station are back on the scripted provider`
      : `the ${count} concurrent jobs of the station are back on the scripted provider`,
  );
}

/** How long status may take to show that the Dashboard's station remove took the last job away. */
const REMOVED_WAIT_MS = 120_000;
/** How long status may take to show the added slots on a nibfin-host connected to its Worker. */
const ADDED_WAIT_MS = 180_000;

/**
 * Prepares the slots for the Dashboard's `station remove` (Proposal R9.21, R9.22): waits until every one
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

/** Sets a dialog field when it has one; a provider the Dashboard already filled in from the control that opened the dialog has none. */
async function setFieldIfShown(d: Locator, label: RegExp, value: string): Promise<void> {
  if (await d.getByLabel(label).count()) await setField(d, label, value);
}

async function runnerCycleSteps(ctx: RunContext, secrets: Secrets, notes: string[], count: number) {
  const host = runnerHostOf(ctx);
  const read = () => readHostStatus(host.ghNibfin);
  await slotsForRemoval(host, count);
  let dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    await gotoView(page, 'station');
    // The Claude section's own control, so another provider's section is never operated.
    const claude = page.getByRole('region', { name: /^\s*claude\b/i });
    await (await mustButton(claude, STATION_REMOVE, 'R9.21', 'the Claude section of the Station view')).click();
    const d = await dialog(page);
    await setFieldIfShown(d, /provider/i, 'claude');
    const del = d.getByLabel(/delete.?login/i);
    if (await del.count()) await del.first().setChecked(false);
    await confirmedRun(page, d, 'R9.21', 'station remove');
  } finally {
    await dash.stop();
  }
  const removed = await until(read, (s) => removedProblem(s) === undefined, REMOVED_WAIT_MS);
  check(removedProblem(removed) === undefined, 'R9.22', 'no concurrent job on the station after the Dashboard removed it', () =>
    `${removedProblem(removed)}; ${hostText(removed)}`,
  );

  dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    const openedAt = Date.now();
    await openDashboard(page, dash);
    const v = await waitForEntryView(page, 'station', { openedAt, status: hostText(removed) });
    check(v.settled, 'R9.18', 'the Station view first when the host has no station', v.observed);
    const steps = guideSteps(await until(() => readLists(page), (lists) => guideInOrder(guideSteps(lists)), GUIDE_DRAW_MS, 500));
    if (!guideInOrder(steps))
      fail(
        'R9.18',
        `a guide with the steps ${GUIDE.join(' → ')} when the host has no station`,
        `${guideText(steps)}; ${hostText(removed)}; page text: ${JSON.stringify((await bodyText(page)).slice(0, 300))}`,
      );
    // The guide's own "Add Claude…", else the Claude section's "Add to station…".
    const guided = page.getByRole('button', { name: /^add claude\b/i });
    const add = (await guided.count())
      ? guided.first()
      : await mustButton(page.getByRole('region', { name: /^\s*claude\b/i }), STATION_ADD, 'R9.21', 'the Station view');
    await add.click();
    const d = await dialog(page);
    await setFieldIfShown(d, /provider/i, 'claude');
    await setField(d, (await d.getByLabel(/^\s*jobs\b/i).count()) ? /^\s*jobs\b/i : /jobs/i, String(count));
    await confirmedRun(page, d, 'R9.21', 'station add');
  } finally {
    await dash.stop();
  }
  const added = await until(read, (s) => addedProblem(s, count) === undefined, ADDED_WAIT_MS);
  check(
    addedProblem(added, count) === undefined,
    'R9.22',
    `${count} concurrent jobs of claude on a connected nibfin-host after the Dashboard added them`,
    () => `${addedProblem(added, count)}; ${hostText(added)}`,
  );

  dash = await startDashboard(ctx, secrets);
  try {
    const { page } = await openPage(ctx);
    const openedAt = Date.now();
    await openDashboard(page, dash);
    const v = await waitForEntryView(page, 'person', { openedAt, status: hostText(added) });
    check(v.settled, 'R9.18', 'the person view first when the host has a station', v.observed);
  } finally {
    await dash.stop();
  }
  notes.push(
    `station remove and add went through preview, confirm, progress and read-back; without a station the guide shows ${GUIDE.join(' → ')}; entry view follows the station`,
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
/** How long the Station view may take to draw the guide's steps. */
const GUIDE_DRAW_MS = 10_000;
/** Bound on each read of the page for a failure's view state. */
const VIEW_READ_MS = 2_000;

/**
 * Puts fixture F back to the Nibfin labels in its spec, writing only what differs and reading it
 * back, so later scenarios find F as specified. Returns what failed instead of throwing; `rewrote`
 * says whether any label was written.
 */
async function restoreFixtureF(gh: RunContext['github'], F: { repo: string; number: number }) {
  let before: string[] | undefined;
  let after: string[] | undefined;
  let rewrote = false;
  try {
    before = (await readIssue(gh, F.repo, F.number)).labels;
    const { add, remove } = fixtureLabelRestore(FIXTURE_F, before);
    rewrote = add.length > 0 || remove.length > 0;
    if (add.length) await addLabels(gh, F.repo, F.number, add);
    for (const label of remove) await removeLabel(gh, F.repo, F.number, label);
    after = (await readIssue(gh, F.repo, F.number)).labels;
    return { rewrote, problem: fixtureRestoreProblem(FIXTURE_F, F, before, after) };
  } catch (error) {
    return { rewrote, problem: fixtureRestoreProblem(FIXTURE_F, F, before, after, error) };
  }
}

/** What F's element shows about pause, without navigating (R9.2, R9.19). */
async function issuePauseView(el: Locator): Promise<PauseView> {
  const missing: PauseView = { present: false, text: '', pauseControls: 0, resumeControls: 0 };
  if (!(await el.count().catch(() => 0))) return missing;
  const text = await visibleText(el).catch(() => undefined);
  if (text === undefined) return missing;
  const count = (name: RegExp) =>
    el
      .getByRole('button', { name })
      .count()
      .catch(() => 0);
  return { present: true, text, pauseControls: await count(/^pause\b/i), resumeControls: await count(/^resume\b/i) };
}

/** One diagnosis read, bounded and never throwing. */
async function boundedRead<T>(read: () => Promise<T>): Promise<Read<T>> {
  const r = await bounded(
    (async (): Promise<Read<T>> => {
      try {
        return { ok: true, value: await read() };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    })(),
    VIEW_READ_MS,
  );
  return r ?? { ok: false, error: `no answer within ${VIEW_READ_MS / 1000} s` };
}

/**
 * Clicks F's Pause or Resume control and checks that GitHub took the change without a
 * confirmation step (R9.20, R9.21). A missed change fails R9.20 naming where it was lost
 * (R1.14).
 */
async function toggleF(
  page: Page,
  el: Locator,
  gh: GitHub,
  F: Issue,
  direction: 'pause' | 'resume',
) {
  const name = direction === 'pause' ? /^pause\b/i : /^resume\b/i;
  const where = direction === 'pause' ? 'fixture F after resume' : 'fixture F';
  const expected =
    direction === 'pause' ? 'pause to add pause on GitHub' : 'resume to remove pause and pending on GitHub';
  const written = (i: Issue) =>
    direction === 'pause' ? i.labels.includes('pause') : !i.labels.includes('pause') && !i.labels.includes('pending');

  // Wait up to 90 s for the control; mustButton then fails naming the buttons shown.
  await el
    .getByRole('button', { name })
    .first()
    .waitFor({ state: 'visible', timeout: 90_000 })
    .catch(() => {});
  const control = await mustButton(el, name, 'R9.20', where);
  const before = await boundedRead(() => issuePauseView(el));
  const handle = await boundedRead(() => control.elementHandle({ timeout: VIEW_READ_MS }));
  let click: ToggleMissReads['click'];
  try {
    await control.click();
    click = { at: new Date().toISOString() };
  } catch (e) {
    click = { error: (e as Error).message };
  }

  let readAt = '';
  const read = async () => {
    const issue = await readIssue(gh, F.repo, F.number);
    readAt = new Date().toISOString();
    return issue;
  };
  // After a failed click nothing is left to wait for, so GitHub is read once.
  const windowMs = 60_000;
  const last = await until(read, written, 'at' in click ? windowMs : 0, 2000);
  // GitHub's labels changing shows the click took effect, so the page has had that whole wait
  // to show a confirm step; one shown instead would keep the labels and fail R9.21 here first.
  check(!(await confirmShown(page)), 'R9.21', `${direction} without a confirmation step`, 'a confirm button appeared');
  if ('at' in click && written(last)) return;

  const after = await boundedRead(() => issuePauseView(el));
  const replaced = await boundedRead(async () => {
    const button = handle.ok ? handle.value : null;
    if (!button) throw new Error(handle.ok ? 'no element to hold' : handle.error);
    return button.evaluate((e) => !e.isConnected);
  });
  const dialogs = await boundedRead(() => visibleTexts(openDialogs(page).filter({ visible: true })));
  const roles = await boundedRead(() => visibleTexts(page.locator('[role=status], [role=alert]')));
  const text = await bounded(bodyText(page), VIEW_READ_MS);
  const diagnosis = toggleMissDiagnosis({
    direction,
    windowMs,
    github: { ok: true, value: { labels: last.labels, readAt } },
    click,
    before,
    after,
    replaced,
    dialogs,
    status: viewStatus(roles.ok ? roles.value : undefined, text || undefined),
  });
  fail('R9.20', expected, `[${last.labels.join(', ')}] — ${diagnosis.text}`);
}

/** R9.20: resume and pause F without confirmation; disabled below triage. */
async function pauseResume(ctx: RunContext, secrets: Secrets, f: Fixtures, notes: string[]) {
  const gh = ctx.github;
  const F = await readIssue(gh, f.F.repo, f.F.number);
  const A = await readIssue(gh, f.A.repo, f.A.number);
  const pre = pauseResumePreconditions(F, A, await blockedBy(gh, F));
  if (pre.length) throw new Error(`precondition for R9.20 on fixture F: ${pre.join('; ')}; nothing was changed`);

  // Resume and Pause change F's labels, so whatever happens from here, F is restored afterwards.
  let failure: { error: unknown } | undefined;
  try {
    const dash = await startDashboard(ctx, secrets);
    try {
      const { page } = await openPage(ctx);
      await openDashboard(page, dash);
      await gotoView(page, 'person');
      const el = issueElement(page, F.title);
      await toggleF(page, el, gh, F, 'resume');
      await toggleF(page, el, gh, F, 'pause');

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
  } catch (error) {
    failure = { error };
  }
  // Only after every check of the step has read GitHub and the Dashboard can click no more.
  const { rewrote, problem } = await restoreFixtureF(gh, F);
  if (problem) {
    if (failure) throw new Error(`${text(failure.error)}; run state: ${problem}`, { cause: failure.error });
    throw new Error(`run state: ${problem}`);
  }
  const restored = fixtureRestoreNote(FIXTURE_F, rewrote);
  if (failure) throw new Error(`${text(failure.error)}; ${restored}`, { cause: failure.error });
  notes.push(restored);
}

export const dashboardOperations = defineScenario({
  id: 'dashboard-operations',
  rules: ['R9.12', 'R9.13', 'R9.18', 'R9.20', 'R9.21', 'R9.22'],
  requires: ['nibfin'],
  async run(ctx, secrets) {
    const notes: string[] = [];
    // A failure here, before the station cycle, still leaves the Owner's station restored for the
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
        notes.push(R921_PROGRESS_FAILURE_NOT_EXERCISED);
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
