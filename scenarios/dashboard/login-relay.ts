// Proposal R6.16: logging in through the Dashboard only relays the CLI's URL and the pasted code.
import type { Locator } from 'playwright-core';
import {
  buttonNamesFromAriaSnapshot,
  check,
  CONFIRM,
  fail,
  fieldsFromAriaSnapshot,
  LOGIN_START,
  noRelayedUrlObserved,
} from './checks.ts';
import type { ConfirmStep, FormField, ProviderStep, StartStep } from './checks.ts';
import { sleep, until } from './github.ts';
import {
  claudeLoggedIn,
  closeDialog,
  defineScenario,
  dialog,
  gotoView,
  mustButton,
  openDashboard,
  openPage,
  reaches,
  startDashboard,
  statusJson,
} from './support.ts';
import { requireProvider, withClaudeSlots } from '../lib/runner-env.ts';
import { runnerHostOf, withRunnerHistory } from '../lib/runners.ts';
import { STATION_LOGIN, setField } from './operations.ts';
import { inPage, visibleText } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

/** Deliberately invalid: no authorization can happen, so no person is needed. */
const BOGUS_CODE = 'nibfin-e2e-298-invalid-code';
/** Wording by which the dialog shows that the CLI rejected the code. */
const REJECTION = /invalid|fail|error|rejected|denied|could not/i;
/** How long the dialog may take to show the CLI's rejection of the code. */
const REJECTION_WAIT_MS = 180_000;
/** How long the code step's field may take to be drawn after the URL is relayed. */
const CODE_FIELD_WAIT_MS = 10_000;

/**
 * How long the login dialog's start control is awaited, how long its confirm step and
 * relayed URL are awaited together, and how often the dialog is read.
 */
export const RELAY_WAITS = { startMs: 15_000, urlMs: 180_000, pollMs: 250 };

const PROVIDER = /provider/i;
const SNAPSHOT_READ_MS = 2_000;

const firstLine = (e: unknown) => ((e as Error)?.message ?? String(e)).split('\n')[0] ?? '';

/** The dialog's fields, or undefined when its aria snapshot cannot be read. */
async function snapshotOf(d: Locator): Promise<{ buttons?: string[]; fields?: FormField[] }> {
  try {
    const snap = await d.ariaSnapshot({ timeout: SNAPSHOT_READ_MS });
    return { buttons: buttonNamesFromAriaSnapshot(snap), fields: fieldsFromAriaSnapshot(snap) };
  } catch {
    return {};
  }
}

/** A control's accessible label: its non-empty aria-label, else its visible text (see `visibleText`). */
async function labelOf(b: Locator): Promise<string> {
  return (await b.getAttribute('aria-label'))?.replace(/\s+/g, ' ').trim() || (await visibleText(b));
}

/** Whether the dialog shows a text field other than the provider, that is the field for the pasted code. */
async function codeFieldShown(d: Locator): Promise<boolean> {
  const fields = await d.ariaSnapshot({ timeout: SNAPSHOT_READ_MS }).then(fieldsFromAriaSnapshot, () => []);
  return fields.some((f) => f.role === 'textbox' && !PROVIDER.test(f.name));
}

/**
 * The https URL the dialog shows: a link's href, else the first https URL in its visible text.
 * Separate elements read with a space between them, so text drawn after the URL never joins it.
 */
async function shownUrl(d: Locator): Promise<string | undefined> {
  const link = d.locator('a[href^="https://"]').first();
  if (await link.count().catch(() => 0)) {
    const href = await link.getAttribute('href').catch(() => null);
    if (href?.startsWith('https://')) return href;
  }
  return /https:\/\/\S+/.exec(await visibleText(d).catch(() => ''))?.[0];
}

/**
 * The dialog's visible text (see `visibleText`) with one line per outermost element holding text
 * of its own (an element with such text inside it adds no line of its own), so a paragraph that
 * reports an existing login can be quoted alone and no text is read twice.
 */
function dialogLines(d: Locator): Promise<string> {
  return d.evaluate(
    inPage((root, _arg: unknown, read) => {
      const lines: string[] = [];
      const visit = (e: ReadElement) => {
        if (read.ownText(e)) {
          const t = read.text(e);
          if (t) lines.push(t);
          return;
        }
        for (const c of Array.from(e.childNodes)) if (c.nodeType === 1) visit(c as ReadElement);
      };
      visit(root as ReadElement);
      return lines.join('\n');
    }),
  );
}

/**
 * Drives the opened login dialog to the URL the CLI printed (Proposal R6.16): chooses
 * claude when the dialog has a provider field (leaving it alone when already chosen),
 * clicks a {@link LOGIN_START} control unless the dialog already shows a URL or a code
 * field, then confirms the preview that start leads to with a {@link CONFIRM} control
 * (Proposal R9.21) and waits for the relayed https URL. The confirm control is clicked at
 * most once and never after a code field shows, so the code step's button is never taken
 * for it. Without a URL it fails with the R6.16 reason naming each step's outcome, how
 * long it waited and what the dialog showed (Proposal R1.14).
 */
export async function relayedLoginUrl(d: Locator, waits = RELAY_WAITS): Promise<string> {
  let provider: ProviderStep;
  if (!(await d.getByLabel(PROVIDER).count())) provider = { kind: 'absent' };
  else
    provider = await setField(d, PROVIDER, 'claude').then(
      (r): ProviderStep => (r === 'already' ? { kind: 'already' } : { kind: 'set' }),
      (e: unknown): ProviderStep => ({ kind: 'failed', error: firstLine(e) }),
    );

  const go = d.getByRole('button', { name: LOGIN_START });
  const read = async () => {
    const url = (await d.locator('a[href^="https://"]').count()) > 0;
    return { url, code: await codeFieldShown(d), go: (await go.count()) > 0 };
  };
  const startedAt = Date.now();
  const seen = await until(read, (v) => v.url || v.code || v.go, waits.startMs, waits.pollMs);
  let start: StartStep;
  if (seen.url) start = { kind: 'not-needed', why: 'url' };
  else if (seen.code) start = { kind: 'not-needed', why: 'code field' };
  else if (seen.go) {
    const b = go.first();
    const label = await labelOf(b);
    await b.click();
    start = { kind: 'clicked', name: label };
  } else start = { kind: 'none', waitedMs: Date.now() - startedAt, shown: (await snapshotOf(d)).buttons };

  let confirm: ConfirmStep | undefined;
  if (start.kind === 'none') confirm = { kind: 'not-needed', why: 'no start click' };
  else if (start.kind === 'not-needed') confirm = { kind: 'not-needed', why: start.why };
  else if (CONFIRM.test(start.name)) confirm = { kind: 'not-needed', why: 'start confirmed' };

  // One wait for the confirm step and the URL, so the worst case stays waits.urlMs.
  const waitedFrom = Date.now();
  const deadline = waitedFrom + waits.urlMs;
  const yes = d.getByRole('button', { name: CONFIRM }).filter({ visible: true });
  for (;;) {
    const url = await shownUrl(d);
    if (url) return url;
    if (!confirm) {
      if (await codeFieldShown(d)) confirm = { kind: 'not-needed', why: 'code field' };
      else if (await yes.count().catch(() => 0)) {
        const b = yes.first();
        const label = await labelOf(b);
        await b.click();
        confirm = { kind: 'clicked', name: label };
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(waits.pollMs);
  }
  const waitedMs = Date.now() - waitedFrom;
  const { buttons, fields } = await snapshotOf(d);
  confirm ??= { kind: 'none', waitedMs, shown: buttons };
  const text = await dialogLines(d).catch(() => '');
  const details = noRelayedUrlObserved({ provider, start, confirm, waitedMs, buttons, fields, text });
  // The CLI refuses a login without a Runner of that provider (Proposal R5.34): not an R6.16 verdict.
  if (/\bno_runners\b/.test(text))
    throw new Error(
      `run state: the CLI answered no_runners for claude, so the Dashboard offered no login (Proposal R5.34); not an R6.16 verdict; ${details}`,
    );
  fail('R6.16', 'the dialog to relay the URL the CLI printed', details);
}

/**
 * Waits up to `waitMs` (180 s by default) for the dialog's visible text (see `visibleText`) to
 * show {@link REJECTION} wording and returns that text, or the text shown at the deadline. Hidden
 * text never ends the wait, so what the caller judges is the text that ended it.
 */
export function rejectionText(d: Locator, waitMs = REJECTION_WAIT_MS, pollMs = RELAY_WAITS.pollMs): Promise<string> {
  return until(() => visibleText(d).catch(() => ''), (t) => REJECTION.test(t), waitMs, pollMs);
}

export const dashboardLoginRelay = defineScenario({
  id: 'dashboard-login-relay',
  rules: ['R6.16'],
  requires: ['nibfin'],
  // A real-AI smoke scenario (Proposal R8.27): it relays the real CLI's login URL.
  realAi: true,
  async run(ctx, secrets) {
    const host = runnerHostOf(ctx);
    // Slots start on scripted (Proposal R8.27); only this precondition goes through the history,
    // so an R6.16 failure is never blamed on an earlier scenario.
    await withRunnerHistory(ctx.github, () => requireProvider(host, 'scripted'));
    // The CLI offers the login only when a claude Runner exists (Proposal R5.34); the slots go back afterwards.
    await withClaudeSlots(host, async () => {
      const dash = await startDashboard(ctx, secrets);
      try {
        const { page } = await openPage(ctx);
        await openDashboard(page, dash);
        await gotoView(page, 'station');
        await (await mustButton(page, STATION_LOGIN, 'R6.16', 'the Station view')).click();
        const d = await dialog(page);
        const href = await relayedLoginUrl(d);
        secrets.add(href);
        const boxes = d.getByRole('textbox');
        await reaches(boxes.first(), 'visible', CODE_FIELD_WAIT_MS);
        check(
          (await boxes.count()) === 1,
          'R6.16',
          'exactly one field, for the pasted code',
          `${await boxes.count()} text fields`,
        );
        check(
          (await d.locator('input[type="password"]').count()) === 0,
          'R6.16',
          'no credential input besides the code',
          'a password field',
        );
        await boxes.first().fill(BOGUS_CODE);
        await (await mustButton(d, /^(submit|send|continue|log ?in|confirm)\b/i, 'R6.16', 'the code step')).click();
        const text = await rejectionText(d);
        check(
          REJECTION.test(text),
          'R6.16',
          "the CLI's rejection of an invalid code shown as a failure",
          text.slice(-300),
        );
        check(
          !/\b(logged in successfully|login (succeeded|complete)|success)\b/i.test(text),
          'R6.16',
          'no success after an invalid code',
          text.slice(-300),
        );
        await closeDialog(page);
      } finally {
        await dash.stop();
      }
      return '';
    });
    // Run-state guard, not an R6.16 assertion: later scenarios need the login. Confirming
    // the dialog's preview starts a real claude re-login on the run's login volume, which
    // is then given an invalid code.
    const status = await statusJson(ctx);
    if (!claudeLoggedIn(status))
      throw new Error(
        "run state: claude is no longer logged in after the Dashboard's confirmed claude re-login was given an invalid code; the run's login was lost",
      );
    return 'the login dialog relayed the CLI URL and one code field; an invalid code showed as a failure; claude is still logged in; the slots were on claude for the dialog and are back on scripted';
  },
});
