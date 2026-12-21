// Proposal R9.52–R9.56: the Dashboard side of the pending resolution stage (R4.40–R4.52).
// Three fixtures reach real resolution states through public triggers, with the known results
// their nibfin-script gives on the scripted provider (Proposal R8.26): two product-decision
// fixtures (等你選擇; one decided by option, one in the person's own words, R4.51) and an Issue
// whose Job Core refuses for an invalid `.nibfin/settings.json` (需要你處理). 自動排除中 is watched for while each waits for its
// record. Reported `waiting` until the stage and its Dashboard are delivered (R8.20). R9.56 is
// judged on the sandbox fixtures: 「排除」 is enabled wherever pause/resume is; its below-triage
// side is the shared R9.20 rule, verified by dashboard-operations.
import type { Locator, Page } from 'playwright-core';
import { throwIfAborted } from '../../src/abort.ts';
import type { RateLimitWaited } from '../../src/host/github.ts';
import type { RateLimitTracker } from '../../src/host/ratelimit.ts';
import type { RunContext } from '../../src/types.ts';
import { writeMainFiles } from '../lib/fixture.ts';
import { OLD_SETTINGS_FILE, SETTINGS_FILE } from '../lib/files.ts';
import { whoami } from '../lib/github.ts';
import {
  briefRecord,
  classIn,
  isFinishedRecord,
  optionLines,
  pendingAddedAt,
  resolutionGate,
  resolutionRecord,
  resolutionRecords,
} from '../lib/resolution.ts';
import type { ResolutionRecord } from '../lib/resolution.ts';
import { requireProvider } from '../lib/runner-env.ts';
import { withScript } from '../lib/script.ts';
import { runnerHostOf, withRunnerHistory } from '../lib/runners.ts';
import { rateLimitCut, rateLimitedCause, rateLimitedNotStarted, waitFor } from '../lib/wait.ts';
import type { WaitOptions } from '../lib/wait.ts';
import { Checks, describeComments, markerOf, nibfinRunOf, time } from '../lib/analysis.ts';
import type { Comment } from '../lib/analysis.ts';
import { redact as redactTokens } from '../lib/check.ts';
import { DEADLINE, kitFor, message, redact } from '../lib/issue-kit.ts';
import { describeJob, readHostLog } from '../lib/issue-jobs.ts';
import type { IssueJob, JobsRead } from '../lib/issue-jobs.ts';
import { causeCodes } from '../lib/joblog.ts';
import type { Kit } from '../lib/issue-kit.ts';
import { PENDING_MARKER } from '../lib/marks.ts';
import { DECISION_OPTIONS, awaitDecisionStop, decisionBody, decisionFixture } from './decision.ts';
import {
  autoProblem,
  buttonNamesFromAriaSnapshot,
  causeShown,
  chooseDialogProblems,
  CONFIRM,
  controlsFromAriaSnapshot,
  decisionOption,
  decisionStopNotExercised,
  dialogAfterSubmit,
  elementMissing,
  LIGHT_LOADING,
  nextStepActions,
  nextStepLines,
  ownWordsComment,
  ownWordsIndex,
  postDecisionVerdict,
  quotedNames,
  repairControlMissing,
  resolutionCleared,
  resolutionShown,
  servedIssue,
  servedIssueText,
  shownButtons,
  shownResolution,
  stateOfRecord,
  updateMarkerState,
} from './checks.ts';
import type { DialogAfter, GithubRead, LabelEvent, ResolutionState, ServerRead } from './checks.ts';
import { sleep, until } from './github.ts';
import { PREVIEW } from './operations.ts';
import type { Secrets } from './support.ts';
import { inPage, visibleText, visibleTexts } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';
import {
  bodyText,
  button,
  closeDialog,
  defineScenario,
  dialog,
  elementRead,
  elementState,
  findButton,
  gotoView,
  headerTexts,
  issueElement,
  issueHistory,
  mustButton,
  openDashboard,
  openIssue,
  openPage,
  PAUSE_RESUME,
  readAutoShown,
  readUpdateMarker,
  readsEnded,
  selectRepo,
  servedReads,
  startDashboard,
  watchStatusReads,
} from './support.ts';
import type { PageRead } from './support.ts';

const MIN = 60_000;
/**
 * The name of a control that opens a run record or a job's log. A Nibfin job has no page on GitHub
 * (Proposal R4.59): its run record is marked by a job id that maps to the host's log, so a name
 * may be run/log, 執行紀錄/紀錄/記錄/日誌, a `Job <id>` or `工作 <id>` form, or the id (or its
 * first 8 characters) that the record's own `Run:` line names (`job`, when the record gives one).
 */
function runRecordName(job?: string): RegExp {
  const parts = [
    '\\b(?:run|log)s?\\b',
    '紀錄|記錄|日誌',
    '(?:\\bjob|工作)\\s*[#:]?\\s*[0-9a-f][0-9a-f-]{7,}',
  ];
  if (job) parts.push(job.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), job.slice(0, 8));
  return new RegExp(parts.join('|'), 'i');
}

const readControls = inPage((el, _arg: unknown, read) => {
  const out: { link: boolean; name: string; href: string }[] = [];
  const nodes = (el as ReadElement).querySelectorAll('a[href], button, [role=link], [role=button]');
  for (const n of Array.from(nodes)) {
    const href = n.getAttribute('href') ?? '';
    const link = n.getAttribute('role') === 'link' || (n.getAttribute('role') !== 'button' && n.tagName.toLowerCase() === 'a');
    out.push({ link, name: read.label(n), href });
  }
  return out;
});

/** The links (name and href) and buttons the dialog shows, for the R9.53 opener failure (Proposal R1.14). */
async function openerControls(d: Locator): Promise<string> {
  const all = await boundedRead<Awaited<ReturnType<typeof readControls>> | undefined>(
    d.first().evaluate(readControls, undefined),
    undefined,
  );
  if (!all) return 'its links and buttons could not be read';
  const links = all.filter((x) => x.link);
  const buttons = all.filter((x) => !x.link);
  if (!links.length && !buttons.length) return 'the dialog shows no link or button';
  const l = links.length ? `links: ${quotedNames(links.map((x) => `${x.name} (${x.href})`), 300)}` : 'no links';
  const bs = buttons.length ? `buttons: ${quotedNames(buttons.map((x) => x.name))}` : 'no buttons';
  return `the dialog shows ${l}; ${bs}`;
}

/** How long the 「排除」 dialog may take to draw its links after it opens; the page's default action timeout. */
const DRAW_MS = 15_000;
const SCENARIO = 'dashboard-resolution';
/** The 「排除」 control on an Issue element. */
export const REPAIR = /排除|^\s*(repair|resolve)\b/i;
/** The control that submits the chosen option. */
const SUBMIT = /^\s*(submit|apply|decide|choose|confirm|send|送出|確認|確定)/i;
/** How long the 「排除」 dialog may take to show its preview or submit control after the choice (the wait `mustButton` has). */
const REPLY_STEP_MS = 15_000;
/**
 * How long the 「排除」 dialog may take to show its submit or confirm control after its preview
 * was clicked. A reply preview only composes the reply (no planning reads, unlike an
 * operation's confirm wait), so 30 s is generous; `RECORD_RESERVE_MS` counts it.
 */
export const REPLY_CONFIRM_MS = 30_000;
const REPLY_POLL_MS = 500;

/** The 「排除」 dialog's next step: its preview control, or the control that sends the reply. */
export type ReplyStep = { kind: 'preview' | 'submit'; name: string };

/** Whether a button sends the reply: the dialog's submit wording, or the confirm wording other dialogs use after a preview. */
const sendsReply = (name: string) => SUBMIT.test(name) || CONFIRM.test(name.trim());

/**
 * The step to take among the dialog's button names: the first preview control, so the reply
 * is previewed before it is sent (Proposal R9.21), else the first submit or confirm control,
 * else undefined. Unnamed buttons and names such as Cancel or Close never match.
 */
export function replyStep(buttons: string[], job?: string): ReplyStep | undefined {
  const opener = runRecordName(job);
  const named = buttons.filter((b) => b !== '(unnamed)' && !opener.test(b));
  const preview = named.find((b) => PREVIEW.test(b.trim()));
  if (preview !== undefined) return { kind: 'preview', name: preview };
  const submit = named.find((b) => sendsReply(b));
  return submit === undefined ? undefined : { kind: 'submit', name: submit };
}

/**
 * The button names that a preview or send control would have been taken from but that the
 * run-record opener pattern matched, so the failure can name them (Proposal R1.14). The opener
 * only opens a log (Proposal R9.53, R4.59); it is never the reply's preview or send control.
 */
export function openerSkipped(buttons: string[], job?: string): string[] {
  const opener = runRecordName(job);
  return buttons.filter((b) => b !== '(unnamed)' && opener.test(b) && (PREVIEW.test(b.trim()) || sendsReply(b)));
}

/**
 * The dialog's step list, such as "Inputs › Preview › Progress › Read-back", from the visible
 * texts of the dialog's elements: the shortest text, whitespace-collapsed, with two or more › or
 * > separators. That is the innermost element holding the whole list, wherever the Dashboard
 * places it. Undefined when no element shows two separators.
 */
export function stepsLine(texts: string[]): string | undefined {
  let best: string | undefined;
  for (const text of texts) {
    const t = text.replace(/\s+/g, ' ').trim();
    if ((t.match(/[›>]/g) ?? []).length >= 2 && (best === undefined || t.length < best.length)) best = t;
  }
  return best;
}

/** What the 「排除」 dialog showed when its submit or confirm control never appeared. */
export interface ReplyConfirmState {
  where: string;
  /** The step-list line, or undefined when none was shown. */
  steps: string | undefined;
  heading: string | undefined;
  /** The button names, or undefined when they could not be read. */
  buttons: string[] | undefined;
  /** The preview control clicked and how long ago, or undefined when none was clicked. */
  preview: { name: string; elapsedMs: number } | undefined;
  /** The buttons skipped because they open a run record, when any. */
  skipped?: string[];
  waitedMs: number;
  text: string;
}

const secs = (ms: number) => Math.round(ms / 1000);

/**
 * The R9.54 failure (without its rule prefix, which `Checks.fail` adds) for a 「排除」 dialog
 * whose submit or confirm control never appeared, naming the dialog's state (Proposal R1.14).
 */
export function replyConfirmMissing(s: ReplyConfirmState): string {
  const after = s.preview
    ? `after clicking "${s.preview.name}" ${secs(s.preview.elapsedMs)} s ago`
    : 'with no preview control clicked';
  return [
    `expected a submit or confirm control (${SUBMIT} or ${CONFIRM}) in ${s.where}; observed none within ${secs(s.waitedMs)} s ${after}`,
    s.steps === undefined ? 'no step list shown' : `step list ${quote(s.steps, 120)}`,
    s.heading === undefined ? 'heading none' : `heading ${quote(s.heading, 120)}`,
    shownButtons(s.buttons),
    ...(s.skipped?.length ? [`skipped as run-record opener: ${quotedNames(s.skipped)}`] : []),
    `dialog: ${quote(s.text, 400)}`,
  ].join('; ');
}
/** A control that would handle several Issues at once (R9.54 forbids it). */
const BULK = /\b(all|selected|bulk)\b|全部|批次|多選/i;
const WATCH_MS = 3000;
/** The least time between two clicks of a manual view's Refresh control, bounding the Dashboard's extra GitHub reads. */
const REFRESH_MS = 30_000;
const STATE_NAME: Record<ResolutionState, string> = { auto: '自動排除中', choose: '等你選擇', handle: '需要你處理' };

const iso = (t: number | undefined) => (t === undefined ? 'unknown' : new Date(t).toISOString());
const quote = (t: string, max = 300) => `"${t.replace(/\s+/g, ' ').trim().slice(0, max)}"`;

export interface Fixture {
  /** What the fixture is for, in messages. */
  name: string;
  n: number;
  title: string;
  pendingAt?: number;
  record?: ResolutionRecord;
  /** The Issue's comments as read when its finished record was seen. */
  comments?: Comment[];
}

/**
 * Refreshes a view marked as manually refreshed (R9.8) with the page's Refresh control, at most
 * once every 30 s, so that Issues filed after the page loaded are shown. A Live view is never
 * refreshed; a view whose marker cannot be read is refreshed like a manual one. The page itself
 * is never reloaded: that would re-send its spent one-time proof (R9.26).
 */
class ViewRefresh {
  private next = 0;
  private count = 0;
  private lastAt: number | undefined;
  private noControl = false;
  private readonly page: Page;
  private readonly view: string;
  private readonly marker: string;

  private constructor(page: Page, view: string, marker: string) {
    this.page = page;
    this.view = view;
    this.marker = marker;
  }

  static async of(page: Page, view: string): Promise<ViewRefresh> {
    const marker = await readUpdateMarker(page).catch(
      (error: unknown) => `unreadable (${briefRecord(message(error), 120)})`,
    );
    return new ViewRefresh(page, view, marker);
  }

  /** Clicks the Refresh control when the view is not Live and the last attempt is 30 s old. */
  async maybe(): Promise<void> {
    if (this.marker === 'live' || Date.now() < this.next) return;
    // Set before awaiting, so watchers reading at the same time share one click.
    this.next = Date.now() + REFRESH_MS;
    await this.click();
  }

  /**
   * Clicks the Refresh control now, whatever the interval, so the page sends a fresh status read.
   * Counts as a refresh and restarts the interval. Says what was done: the click, or why none.
   */
  async now(): Promise<string> {
    if (this.marker === 'live') return 'none (Live view)';
    this.next = Date.now() + REFRESH_MS;
    if (await this.click()) return `the view's Refresh control clicked at ${iso(this.lastAt)}`;
    return this.noControl ? 'none (no Refresh control)' : "the view's Refresh control could not be clicked";
  }

  private async click(): Promise<boolean> {
    const control = await button(this.page, /refresh/i).catch(() => undefined);
    this.noControl = !control;
    if (!control) return false;
    // A failed click is not a refresh; the next attempt comes after the interval, as after a click.
    if (!(await control.click().then(() => true, () => false))) return false;
    this.count++;
    // No pause after the click: every caller re-reads the view in its own loop until its deadline.
    this.lastAt = Date.now();
    return true;
  }

  /** The view, its update marker and how it was refreshed, for messages. */
  describe(): string {
    const head = `${this.view} view, update marker ${this.marker}`;
    if (this.marker === 'live') return `${head}, so it was not refreshed`;
    if (this.noControl) return `${head}, which has no Refresh control, so it was not refreshed`;
    return `${head}, refreshed ${this.count} time(s) by its Refresh control, last at ${iso(this.lastAt)}`;
  }
}

/**
 * Watches one fixture's element every 3 s, refreshing a manual view first, and records each state it shows, with its time.
 * The first time it shows 自動排除中 the Issue is read from GitHub and judged (R9.52).
 */
class StateWatcher {
  readonly seen: { state: ResolutionState | undefined; at: number }[] = [];
  autoAt: number | undefined;
  private stopped = false;
  private readonly done: Promise<void>;
  private readonly page: Page;
  private readonly k: Kit;
  private readonly c: Checks;
  private readonly f: Fixture;
  private readonly refresh: ViewRefresh;

  constructor(page: Page, k: Kit, c: Checks, f: Fixture, refresh: ViewRefresh) {
    this.page = page;
    this.refresh = refresh;
    this.k = k;
    this.c = c;
    this.f = f;
    this.done = this.loop();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.refresh.maybe();
        const at = Date.now();
        const { state } = await elementState(this.page, this.f.title);
        if (this.seen.at(-1)?.state !== state) this.seen.push({ state, at });
        if (state === 'auto' && this.autoAt === undefined) {
          this.autoAt = at;
          const h = await issueHistory(this.k.gh, this.k.exec, this.f.n);
          const problem = autoProblem({ labels: h.labels }, h.events, h.comments, at);
          this.c.check(
            'R9.52',
            !problem,
            `the ${this.f.name} fixture #${this.f.n} showed 自動排除中 at ${iso(at)}, but ${problem}`,
          );
        }
      } catch (error) {
        this.k.ctx.log(`${SCENARIO}: state read of #${this.f.n} failed: ${message(error)}`);
      }
      await sleep(WATCH_MS);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.done;
  }

  /** The first time the element showed any state. */
  firstState(): number | undefined {
    return this.seen.find((s) => s.state !== undefined)?.at;
  }

  transitions(): string {
    return this.seen.map((s) => `${s.state ? STATE_NAME[s.state] : 'no state'} at ${iso(s.at)}`).join(', ') || 'none';
  }
}

export type IssueRead = { state: string; labels: string[]; comments: Comment[]; record: ResolutionRecord | undefined };

/** The Issue's state, labels and comments, and its latest resolution record after `pendingAt`. */
export function issueRead(k: Kit, n: number, pendingAt: number): () => Promise<IssueRead> {
  return async () => {
    const { data } = await k.gh.rest<{ state: string; labels: { name: string }[] }>(
      'GET',
      `/repos/${k.exec}/issues/${n}`,
    );
    const comments = await k.gh.list<Comment>(`/repos/${k.exec}/issues/${n}/comments`);
    return {
      state: data.state,
      labels: data.labels.map((l) => l.name),
      comments,
      record: resolutionRecord(comments, pendingAt),
    };
  };
}

/** The failure of a record wait that timed out: the unfinished record it saw, or that none appeared. */
function noFinishedRecord(unfinished: ResolutionRecord | undefined, n: number, mins: number, pendingAt: number): Error {
  return new Error(
    unfinished
      ? `the latest resolution record ${unfinished.url} on #${n} never named one of the six R4.41 classes within ${mins} min after pending was added at ${iso(pendingAt)}: ${briefRecord(unfinished.body)}`
      : `no resolution record on #${n} within ${mins} min after pending was added at ${iso(pendingAt)}`,
  );
}

/**
 * Waits until the latest resolution record after `pendingAt` is finished: it names one of the
 * R4.41 classes (R4.49). The unfinished record shown as 自動排除中 (R9.52) is waited past, and
 * so are its in-place updates (R3.42), since the latest record is taken by last write. Ends
 * early when `pending` goes first or the Issue closes.
 */
export async function awaitRecord(
  read: () => Promise<IssueRead>,
  n: number,
  pendingAt: number,
  options: WaitOptions,
): Promise<IssueRead & { record: ResolutionRecord }> {
  let last: IssueRead | undefined;
  const mins = Math.round(options.deadlineMs / MIN);
  try {
    last = await waitFor(
      async () => (last = await read()),
      (s) => (s.record !== undefined && isFinishedRecord(s.record)) || s.state !== 'open' || !s.labels.includes('pending'),
      options,
    );
  } catch (error) {
    // waitFor's message quotes raw comment text, so it is not reported. A window lost to the
    // harness's rate-limit waits is run state; its message quotes no comment text and is kept.
    throwIfAborted(options.signal);
    const rateLimited = rateLimitedCause(error);
    if (rateLimited) throw rateLimited;
    // The timeout's own message is left out on purpose (see above), so it is not the cause.
    throw noFinishedRecord(last?.record, n, mins, pendingAt);
  }
  const r = last.record;
  if (r && isFinishedRecord(r)) return { ...last, record: r };
  throw new Error(
    `#${n} ${last.state !== 'open' ? 'closed' : 'lost pending'} before ${r ? `its resolution record ${r.url} named a class` : 'a resolution record appeared'} (pending added at ${iso(pendingAt)}; labels [${last.labels.join(', ')}])`,
  );
}

/**
 * The time kept after a record wait for the scenario's remaining work, so it finishes and reports
 * its own outcome before its work limit (`RunContext.workEndsAt`: the harness budget's work limit
 * or the scenario's own time limit, whichever comes first) cuts it off. After the last record wait
 * come the failure reports (a snapshot and an Issue read, about 1 min), checkShown for three
 * fixtures (up to 90 s each), readAutoShown (a few reads), handleDialog (about 1.5 min), chooseDialog
 * for two fixtures (15 s + 30 s for the preview → confirm step (`REPLY_CONFIRM_MS`) + 120 s + 90 s
 * plus reads each) and the clean-up (pause, delete, stopping the Dashboard): about 17 min, so
 * 20 min leaves a margin of about 3 min.
 */
export const RECORD_RESERVE_MS = 20 * MIN;

/** The scenario's own time limit (`Scenario.limitMs`). */
export const RESOLUTION_LIMIT_MS = 90 * MIN;

/** Which limit `workEndsAt` is: the harness budget's work limit or the scenario's own time limit. */
export type CutBy = 'budget' | 'scenario';

/**
 * The harness starts the scenario's clock before its gate runs, so the scenario's own limit lies up
 * to the gate's reads before `runStartedAt + limitMs`; this is how much that may be.
 */
export const GATE_SLACK_MS = 2 * MIN;

/**
 * Which limit `workEndsAt` is. `runStartedAt` is when the scenario's run began (after its gate),
 * so its own limit lies in the `GATE_SLACK_MS` before `runStartedAt + limitMs`; a work limit
 * earlier than that is the harness budget's.
 */
export function cutBy(workEndsAt: number, runStartedAt: number, limitMs: number): CutBy {
  return workEndsAt < runStartedAt + limitMs - GATE_SLACK_MS ? 'budget' : 'scenario';
}

/** How long a wait may run: its own deadline, or less when the work limit leaves less after the reserve. */
export interface WaitBudget {
  ms: number;
  /** Which bound is the smaller: the wait's own deadline, the harness budget or the scenario's own time limit. */
  limit: 'stage' | CutBy;
  /** Time left before the work limit, when there is one. */
  leftMs?: number;
}

/**
 * The smaller of `deadlineMs` and the time left before `workEndsAt` minus `RECORD_RESERVE_MS`;
 * `by` names which limit `workEndsAt` is. Without a work limit the deadline alone. `ms <= 0`
 * means there is no time to wait at all.
 */
export function waitBudget(deadlineMs: number, workEndsAt: number | undefined, now: number, by: CutBy = 'budget'): WaitBudget {
  if (workEndsAt === undefined) return { ms: deadlineMs, limit: 'stage' };
  const leftMs = workEndsAt - now;
  const byLimit = leftMs - RECORD_RESERVE_MS;
  return byLimit < deadlineMs ? { ms: byLimit, limit: by, leftMs } : { ms: deadlineMs, limit: 'stage', leftMs };
}

/** The limit a failed wait ran into, for its failure text. */
export type WaitLimit = { by: 'stage'; deadlineMs: number } | { by: CutBy; leftMs: number; reserveMs: number };

export function waitLimit(b: WaitBudget, deadlineMs: number): WaitLimit {
  return b.limit === 'stage'
    ? { by: 'stage', deadlineMs }
    : { by: b.limit, leftMs: b.leftMs ?? 0, reserveMs: RECORD_RESERVE_MS };
}

const mins = (ms: number) => Math.max(0, Math.round(ms / MIN));
const LIMIT_NAME: Record<CutBy, string> = {
  budget: 'the harness budget',
  scenario: "the scenario's own time limit",
};
const budgetText = (by: CutBy, leftMs: number, reserveMs = RECORD_RESERVE_MS) =>
  `${mins(leftMs)} min left before ${by === 'budget' ? 'the work limit' : `the scenario's own time limit of ${mins(RESOLUTION_LIMIT_MS)} min`}, ` +
  `${mins(reserveMs)} min kept for the scenario's remaining work`;
const lackOf = (by: CutBy) => (by === 'budget' ? 'harness budget' : "time within the scenario's own time limit");

/** A fixture not started because the time left before the work limit is no more than the reserve. */
export function notReached(name: string, n: number | undefined, leftMs: number | undefined, by: CutBy = 'budget'): string {
  const which = n === undefined ? `the ${name} fixture` : `the ${name} fixture #${n}`;
  return `${which} was not reached for lack of ${lackOf(by)}: ${budgetText(by, leftMs ?? 0)}${n === undefined ? ', so it was not filed' : ''}`;
}

/** The cause of a wait not started because no time was left for it. */
export const waitNotStarted = (leftMs: number | undefined, by: CutBy = 'budget') =>
  `the wait was not started for lack of ${lackOf(by)}: ${budgetText(by, leftMs ?? 0)}`;

/** Core's repository, whose repair stage writes the resolution record (Proposal R4.40). */
const CORE_REPO = 'taco3064/nibfin-core';
/** At most this many of the newest jobs, and of their host logs, are read for one failure. */
const MAX_JOBS = 12;
const MAX_LOGS = 6;
/** A log line that explains a refused Job: a refusal, `CONFIG_INVALID` or a `.nibfin/settings.json` diagnosis (R7.2). */
const REFUSAL_LINE = /CONFIG_INVALID|refus|\.nibfin\/settings\.json|\.nibfin\.json/i;

/**
 * The jobs of fixture `repo`#`n` that started at or after `since` (every job of it when `since` is
 * undefined), oldest first. Every stage counts, `repair`, `route` and any stage this harness does
 * not know yet included.
 */
export function fixtureJobs(jobs: IssueJob[], repo: string, n: number, since: number | undefined): IssueJob[] {
  return jobs
    .filter((j) => j.repo === repo && j.issue === n && (since === undefined || time(j.startedAt) >= since))
    .sort((a, b) => time(a.startedAt) - time(b.startedAt));
}

/**
 * At most two distinct lines of a Job log that explain a refusal (a refusal, `CONFIG_INVALID`
 * or a `.nibfin/settings.json` diagnosis), with ANSI codes and the timestamp prefix stripped. Each line
 * is redacted (the run's secret values, then token patterns) before it is cut to 200 characters.
 */
export function logQuote(text: string, secrets: string[]): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
      .replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/, '')
      .trim();
    if (!line || !REFUSAL_LINE.test(line)) continue;
    const safe = redactTokens(redact(line, secrets)).slice(0, 200);
    if (!out.includes(safe)) out.push(safe);
    if (out.length === 2) break;
  }
  return out;
}

export interface JobEntry {
  job: IssueJob;
  /** Refusal lines quoted from the job's host log, when it was read. */
  quote?: string[];
  /** Why the job's host log could not be read. */
  logUnreadable?: string;
}

export interface JobsAfterPending {
  entries: JobEntry[];
  /** Older jobs of the fixture left out to bound the reads. */
  omitted: number;
  /** The jobs in the Worker's queue, of every Issue; undefined when it could not be read. */
  queued?: number;
  /** Why the jobs could not be listed at all. */
  unreadable?: string;
}

/** What `jobsAfterPending` reads through: the Kit's observer and this host in a scenario, fakes in tests. */
export interface JobReader {
  repo: string;
  jobs(): Promise<Pick<JobsRead, 'jobs' | 'queued'>>;
  /** The host log of a job id. */
  log(jobId: string): Promise<string>;
  secrets: string[];
}

const unreadableText = (error: unknown) => briefRecord(message(error), 200);

/**
 * The fixture's jobs since pending was added, for a failure (Proposal R1.14): the newest
 * `MAX_JOBS`, with refusal lines from at most `MAX_LOGS` host logs of finished jobs, newest first
 * (every `repair` job, and any job that ended other than success). A failed read, or a job whose
 * id and so whose log is not known, is kept as its reason in its own place; this never throws, and
 * no log is saved.
 */
export async function jobsAfterPending(r: JobReader, n: number, since: number | undefined): Promise<JobsAfterPending> {
  let all: IssueJob[];
  let queued: number | undefined;
  try {
    const read = await r.jobs();
    queued = read.queued;
    all = fixtureJobs(read.jobs, r.repo, n, since);
  } catch (error) {
    return { entries: [], omitted: 0, unreadable: unreadableText(error) };
  }
  const entries: JobEntry[] = all.slice(-MAX_JOBS).map((job) => ({ job }));
  let logs = 0;
  for (const e of [...entries].reverse()) {
    if (e.job.state !== 'done' || (e.job.stage !== 'repair' && e.job.result === 'success')) continue;
    if (e.job.id === undefined) {
      e.logUnreadable = 'its job id is not known, so its host log is not reachable';
      continue;
    }
    if (logs >= MAX_LOGS) continue;
    logs++;
    try {
      e.quote = logQuote(await r.log(e.job.id), r.secrets);
    } catch (error) {
      e.logUnreadable = unreadableText(error);
    }
  }
  return { entries, omitted: all.length - entries.length, queued };
}

export type RepairCase = 'none' | 'running' | 'refused' | 'succeeded' | 'unknown';

/**
 * Which repair case the jobs show, from the newest `repair` job: `running` while nibfin-host runs or
 * holds it, `refused` when it ended other than success or its log quotes a refusal, `succeeded`
 * otherwise; `none` when there is no `repair` job. Without one it is `unknown` when the jobs could
 * not be read or the Worker's queue may hold it (only the queue's count is judged here, not the job
 * list that says whose jobs are queued), so the case is not guessed.
 */
export function repairCase(r: JobsAfterPending): RepairCase {
  const latest = r.entries.filter((e) => e.job.stage === 'repair').at(-1);
  if (!latest) return r.unreadable !== undefined || r.queued !== 0 ? 'unknown' : 'none';
  if (latest.job.state !== 'done') return 'running';
  if (latest.job.result !== 'success' || (latest.quote?.length ?? 0) > 0) return 'refused';
  return 'succeeded';
}

const CASE_TEXT: Record<RepairCase, string> = {
  none: 'no repair Job was dispatched',
  running: 'a repair Job is still running or held',
  refused: 'a repair Job was refused or failed',
  succeeded: 'a repair Job succeeded but the record stayed unfinished',
  unknown: "not shown, because the jobs or the Worker's queue could not be read, or the queue still holds jobs of unnamed Issues",
};

function jobText(j: JobEntry): string {
  const log =
    j.logUnreadable !== undefined
      ? `; log unreadable: ${j.logUnreadable}`
      : j.quote?.length
        ? `; log: ${j.quote.map((l) => `"${l}"`).join(' / ')}`
        : '';
  return `${describeJob(j.job)}${log}`;
}

/** The jobs after pending, each with its stage, id, state, host, times and result, joined by " | ". */
export function jobsListText(r: JobsAfterPending): string {
  const jobs =
    r.unreadable !== undefined
      ? [`jobs unreadable: ${r.unreadable}`]
      : r.entries.length === 0
        ? ['no job of the fixture']
        : r.entries.map(jobText);
  if (r.omitted > 0) jobs.push(`${r.omitted} older jobs left out`);
  return jobs.join(' | ');
}

/**
 * The state after a submitted decision (R4.45 keeps `pending` until the decision; R9.54): whether the
 * decision comment is there, whether `pending` is, each `pending` label event since the submit, and
 * the jobs since the submit. It carries no repair-stage case: the record was finished before the dialog opened.
 */
export function decisionStateText(x: {
  submitAt: number;
  /** The decision comment's URL, when it exists. */
  decision?: string;
  labels: string[];
  events: LabelEvent[];
  jobs: JobsAfterPending;
}): string {
  const since = x.events
    .filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label?.name === 'pending' && time(e.created_at) >= x.submitAt - 10_000)
    .map((e) => `${e.event} at ${iso(time(e.created_at))}`);
  return [
    `decision comment: ${x.decision === undefined ? 'absent' : `present ${x.decision}`}`,
    `pending: ${x.labels.includes('pending') ? 'still on' : 'removed'}`,
    `pending label events since the submit at ${iso(x.submitAt)}: ${since.length ? since.join(', ') : 'none'}`,
    `jobs since the submit: ${jobsListText(x.jobs)}`,
  ].join('; ');
}

/**
 * The text of the jobs after pending: each with its stage, id, state, host, times and result, then
 * the repair case. When the record carries a reason code, the case is known and no repair job
 * succeeded, it adds the next step: R4.40 has the repair stage judge by that code, so the unfinished
 * record is a defect of Core's repair stage.
 */
export function repairJobsText(r: JobsAfterPending & { recordCodes: string[] }): string {
  const parts = [jobsListText(r), `case: ${CASE_TEXT[repairCase(r)]}`];
  const succeeded = r.entries.some((e) => e.job.stage === 'repair' && e.job.result === 'success');
  if (r.recordCodes.length > 0 && !succeeded && repairCase(r) !== 'unknown')
    parts.push(
      `next step: R4.40 has the repair stage judge by the reason code ${r.recordCodes.join(', ')} first, so the unfinished record is a Core repair-stage defect for ${CORE_REPO}`,
    );
  return parts.join('; ');
}

/**
 * The R9.52 failure of a fixture that reached no finished resolution record, naming what was
 * observed (Proposal R1.14): the fixture, how long pending had been on, the Issue's state, labels
 * and jobs (a `Kit.summary` line), its latest resolution record (R4.49, quoted only through
 * `briefRecord`), the Dashboard states seen and which limit the wait ran into. `record` is a
 * string when the Issue could not be read.
 */
export function recordWaitFailure(r: {
  fixture: { name: string; n: number };
  cause: string;
  pendingAt?: number;
  now: number;
  issue: string;
  record: ResolutionRecord | undefined | string;
  states: string;
  limit: WaitLimit;
  /** The `repairJobsText` of the fixture's jobs after pending was added, when it was read. */
  jobs?: string;
}): string {
  const pending =
    r.pendingAt === undefined ? 'pending not seen' : `pending added ${iso(r.pendingAt)}, on for ${mins(r.now - r.pendingAt)} min`;
  const record =
    typeof r.record === 'string'
      ? `record unreadable: ${r.record}`
      : r.record
        ? `latest resolution record ${r.record.url}: ${briefRecord(r.record.body)}`
        : 'no resolution record after pending was added';
  const limit =
    r.limit.by === 'stage'
      ? `the stage deadline of ${mins(r.limit.deadlineMs)} min`
      : `${LIMIT_NAME[r.limit.by]}: ${budgetText(r.limit.by, r.limit.leftMs, r.limit.reserveMs)}`;
  return [
    `the ${r.fixture.name} fixture #${r.fixture.n} reached no finished resolution record: ${r.cause}`,
    pending,
    `issue: ${r.issue}`,
    record,
    `Dashboard states seen: ${r.states}`,
    ...(r.jobs === undefined ? [] : [`jobs after pending: ${r.jobs}`]),
    `limit: ${limit}`,
  ].join('; ');
}

/** Records the problem unless the run aborted; after an abort it rethrows the abort reason, so the scenario stops at once. */
export function failUnlessAborted(signal: AbortSignal | undefined, c: Checks, rule: string, problem: string): void {
  throwIfAborted(signal);
  c.fail(rule, problem);
}

/**
 * The run-state failure of a fixture whose wait lost its window to the harness's GitHub
 * rate-limit waits (Proposal R1.14): the rate-limit waits named by `cause` come first, and what
 * the fixture showed (`observed`) follows as context.
 */
export function rateLimitedFailure(fixture: { name: string; n: number }, cause: Error, observedText: string): string {
  return `the ${fixture.name} fixture #${fixture.n} got no full window: ${cause.message.replace(/^run state: /, '')}; observed: ${observedText}`;
}

/**
 * What a scenario's waits share to give back time lost to the harness's GitHub rate-limit
 * waits: the waits its opted-in waits saw so far (`spent`), the tracker, its work limit and
 * which limit that is.
 */
export interface ScenarioRateLimits {
  spent: RateLimitWaited[];
  rateLimits?: RateLimitTracker;
  workEndsAt?: number;
  by: CutBy;
}

/**
 * A wait's options from its budget `b` for the `ms` it asked for: the bounded deadline, the
 * rate-limit tracker, how far the deadline may move (the record reserve before the work limit),
 * and the earlier rate-limit waits that explain a cut window. Throws without starting the wait
 * when no time is left: as run state when those earlier waits took the time, otherwise the
 * budget text as today.
 */
export function boundedWait(b: WaitBudget, ms: number, what: string, rl: ScenarioRateLimits) {
  const cut = rateLimitCut(ms, b.ms, rl.spent);
  if (b.ms <= 0) {
    if (cut) throw rateLimitedNotStarted(what, cut, waitNotStarted(b.leftMs, rl.by));
    throw new Error(waitNotStarted(b.leftMs, rl.by));
  }
  return {
    deadlineMs: b.ms,
    rateLimits: rl.rateLimits,
    extendUntil: rl.workEndsAt === undefined ? undefined : rl.workEndsAt - RECORD_RESERVE_MS,
    cutBy: cut,
    onRateLimited: (w: RateLimitWaited) => void rl.spent.push(w),
  } satisfies Partial<WaitOptions>;
}

/**
 * Records a fixture not started for lack of time: run state naming the earlier rate-limit
 * waits when they took the `requestedMs − grantedMs` it lacks, otherwise the R9.52 budget text.
 */
export function recordNotStarted(
  c: Checks,
  spent: readonly RateLimitWaited[],
  requestedMs: number,
  grantedMs: number,
  what: string,
  budget: string,
): void {
  const cut = rateLimitCut(requestedMs, grantedMs, spent);
  if (cut) c.runState(rateLimitedNotStarted(what, cut, budget).message);
  else c.fail('R9.52', budget);
}

/**
 * Records a fixture whose pending or record wait failed: run state when its window went to the
 * harness's rate-limit waits, otherwise the R9.52 failure as today. `observe` reads what the
 * fixture showed, given the cause. After an abort it rethrows the abort reason and records nothing.
 */
export async function recordFixtureFailure(
  signal: AbortSignal | undefined,
  c: Checks,
  fixture: { name: string; n: number },
  error: unknown,
  observe: (cause: string) => Promise<string>,
): Promise<void> {
  throwIfAborted(signal);
  const rateLimited = rateLimitedCause(error);
  if (rateLimited) {
    const seen = await observe('its window went to the rate-limit waits named before');
    throwIfAborted(signal);
    c.runState(rateLimitedFailure(fixture, rateLimited, seen));
  } else failUnlessAborted(signal, c, 'R9.52', await observe(message(error)));
}

/** The fixture repository's jobs and their host logs, read for a failure. */
const jobReader = (k: Kit): JobReader => ({
  repo: k.exec,
  jobs: () => k.obs.fresh(),
  log: (id) => readHostLog({ exec: (argv) => k.ctx.exec(argv), github: k.gh }, id),
  secrets: k.ctx.secretValues(),
});

/**
 * What a fixture showed, read once for its failure: the Issue's summary line, its latest
 * resolution record and its jobs since pending was added. A read that fails is named
 * as unreadable; gathering never throws.
 */
async function observed(
  k: Kit,
  f: Fixture,
  w: StateWatcher,
  cause: string,
  limit: WaitLimit,
): Promise<string> {
  const issue = await k.obs
    .fresh()
    .then((s) => k.summary(s, k.exec, f.n))
    .catch((error: unknown) => `unreadable: ${briefRecord(message(error), 200)}`);
  const record = await issueRead(k, f.n, f.pendingAt ?? 0)().then(
    (x) => x.record,
    (error: unknown) => briefRecord(message(error), 200),
  );
  const jobs = await jobsAfterPending(jobReader(k), f.n, f.pendingAt);
  const recordCodes = typeof record === 'object' ? causeCodes(record.body) : [];
  return recordWaitFailure({
    fixture: f,
    cause,
    pendingAt: f.pendingAt,
    now: Date.now(),
    issue,
    record,
    states: w.transitions(),
    limit,
    jobs: repairJobsText({ ...jobs, recordCodes }),
  });
}

/** Labels, body and comments (ids and update times): what "changes nothing on GitHub" compares (R9.55). */
async function githubState(k: Kit, n: number): Promise<string> {
  const { data } = await k.gh.rest<{ body?: string | null; labels: { name: string }[] }>(
    'GET',
    `/repos/${k.exec}/issues/${n}`,
  );
  const comments = await k.gh.list<Comment>(`/repos/${k.exec}/issues/${n}/comments`);
  return JSON.stringify({
    labels: data.labels.map((l) => l.name).sort(),
    body: data.body ?? '',
    comments: comments.map((x) => [x.id, x.updated_at]),
  });
}

/**
 * The element's state and cause match its record (R9.52), read for up to 90 s after the record,
 * refreshing a manual view; an element still not found is named with the view it was looked for in.
 */
async function checkShown(
  page: Page,
  c: Checks,
  f: Fixture,
  r: ResolutionRecord,
  refresh: ViewRefresh,
): Promise<void> {
  const want = stateOfRecord(r);
  if (!want) {
    c.fail(
      'R9.52',
      `the ${f.name} fixture #${f.n}'s record ${r.url} gives neither options nor next steps, so it gives no state: ${briefRecord(r.body)}`,
    );
    return;
  }
  const shown = await until(
    async () => {
      await refresh.maybe();
      return elementState(page, f.title);
    },
    (x) => x.state === want && (!r.cause || causeShown(x.text, r.cause)),
    90_000,
    WATCH_MS,
  );
  if (!(await issueElement(page, f.title).count())) {
    c.fail('R9.52', elementMissing(f, refresh.describe()));
    return;
  }
  c.check(
    'R9.52',
    shown.state === want,
    `the ${f.name} fixture #${f.n} shows ${shown.state ? STATE_NAME[shown.state] : 'no single state'}, not ${STATE_NAME[want]} as its record ${r.url} gives; element: ${quote(shown.text)}; record: ${briefRecord(r.body)}`,
  );
  if (!r.cause)
    c.fail(
      'R9.52',
      `the ${f.name} fixture #${f.n}'s record ${r.url} gives no one-sentence cause to show (R4.49): ${briefRecord(r.body)}`,
    );
  else
    c.check(
      'R9.52',
      causeShown(shown.text, r.cause),
      `the ${f.name} fixture #${f.n} does not show its record's cause "${briefRecord(r.cause, 120)}"; element: ${quote(shown.text)}`,
    );
}

/** What the dialog checks need of the shared page: its view refresh and a read of the server's data through the page. */
export interface Diag {
  refresh: ViewRefresh;
  read: (n: number) => Promise<ServerRead>;
}

/** Bound on each read of the page for a missing-control failure. */
const DIAG_MS = 3_000;

/** The page's session outcome, the write access it shows, whether it was loading and its view, for the R9.53 failure. Never throws. */
async function missingControlDiag(
  page: Page,
  f: Fixture,
  diag: Diag,
): Promise<{ session: string; writeAccess: string; loading: string; view: string }> {
  const read = (p: Promise<string>, what: string) =>
    Promise.race([
      p.catch((e: unknown) => `unreadable (${briefRecord(message(e), 120)})`),
      sleep(DIAG_MS * 2).then(() => `unreadable (${what} did not finish)`),
    ]);
  const server = await diag.read(f.n).catch((e: unknown) => ({ unreadable: briefRecord(message(e), 200), trigger: 'unknown' }));
  const session =
    'unreadable' in server
      ? `the page's own status read (${server.trigger}) gave nothing usable: ${server.unreadable}`
      : `the page's own status read (${server.trigger}) was served at ${iso(server.at)}: ${servedIssueText(server.issue)}`;
  const writeAccess = await read(
    (async () => {
      const toggles = page.getByRole('button', { name: PAUSE_RESUME });
      const total = await toggles.count();
      let enabled = 0;
      for (let i = 0; i < total; i++) if (await toggles.nth(i).isEnabled({ timeout: DIAG_MS })) enabled++;
      const body = await bodyText(page);
      const why = /[^.\n]{0,80}(?:triage|permission)[^.\n]{0,80}/i.exec(body)?.[0];
      return `${total} pause/resume button(s) in the repo view, ${enabled} enabled; ${why ? `an explanation shows: ${quote(why, 160)}` : 'no triage/permission explanation shows'}`;
    })(),
    'the write-access read',
  );
  const loading = await read(
    (async () => {
      const el = issueElement(page, f.title);
      const busy = (await el.count()) ? await el.first().evaluate((n) => n.matches('[aria-busy=true]') || !!n.querySelector('[aria-busy=true]')) : false;
      const bar = (await el.count()) ? await el.getByRole('progressbar').count() : 0;
      const text = (await el.count()) ? await visibleText(el.first()) : '';
      const words = LIGHT_LOADING.test(text);
      const marker = await headerState(page);
      return `element ${(await el.count()) ? `aria-busy ${busy ? 'yes' : 'no'}, ${bar} progressbar(s), loading wording ${words ? 'yes' : 'no'}` : 'not drawn'}; header ${marker}`;
    })(),
    'the loading read',
  );
  return { session, writeAccess, loading, view: diag.refresh.describe() };
}

/** The repo view's header: its update marker, or `loading` while the view has not finished its first read. */
async function headerState(page: Page): Promise<string> {
  const header = await headerTexts(page);
  return updateMarkerState(header.texts, await bodyText(page));
}

/**
 * Opens the fixture's 「排除」 dialog and checks its header (R9.53) and that the control is
 * enabled where pause/resume are (R9.56). The fixture's element is first opened when it is in a
 * collapsed Issue group or is a collapsed compact row, which draws no controls (see `openIssue`);
 * when the control is still missing, the R9.53 failure names whether the element was a collapsed
 * row, how opening it went, the buttons shown and the state shown. Waits up to `drawMs` for the
 * dialog to draw its way to the run record or log and its record-comment link, then judges what it shows. Returns the
 * dialog and its text.
 */
export async function openRepair(
  page: Page,
  c: Checks,
  f: Fixture,
  r: ResolutionRecord,
  drawMs = DRAW_MS,
  diag?: Diag,
): Promise<{ d: Locator; text: string }> {
  const opening = await openIssue(page, f.title, OPEN_ISSUE_MS);
  const el = issueElement(page, f.title);
  const lookup = await findButton(el, REPAIR);
  if (!('found' in lookup))
    throw new Error(
      `R9.53: ${repairControlMissing({
        where: `the ${f.name} fixture #${f.n}`,
        ...opening,
        buttons: lookup.shown,
        state: resolutionShown(await elementRead(page, f.title)),
        ...(diag ? await missingControlDiag(page, f, diag) : {}),
      })}`,
    );
  const control = lookup.found;
  const toggle = el.getByRole('button', { name: /^(pause|resume)\b/i }).first();
  const toggleEnabled = (await toggle.count()) > 0 && !(await toggle.isDisabled());
  const disabled = await control.isDisabled();
  c.check(
    'R9.56',
    !(toggleEnabled && disabled),
    `the 「排除」 control of #${f.n} is disabled while its pause/resume control is enabled`,
  );
  if (disabled) throw new Error(`R9.53: the 「排除」 control of #${f.n} is disabled, so its dialog cannot be opened`);
  await control.click();
  const d = await dialog(page);
  // These belong to the dialog just opened, so nothing drawn before the click ends the wait. A
  // Nibfin job has no page on GitHub (Proposal R4.59), so its run record or log may open by any link
  // or button named after it; the link to the record comment is judged on its own.
  const opener = runRecordName(nibfinRunOf(r.body).job);
  const runLog = d
    .getByRole('link', { name: opener })
    .or(d.getByRole('button', { name: opener }))
    .and(d.locator(':not([href*="issuecomment-"])'));
  const record = d.locator(`a[href*="issuecomment-${r.id}"]`);
  await Promise.all(
    [runLog, record].map((l) =>
      l
        .first()
        .waitFor({ state: 'attached', timeout: drawMs })
        .catch(() => {}),
    ),
  );
  const text = await visibleText(d);
  const brief = briefRecord(r.body);
  if (!r.class) c.fail('R9.53', `the record ${r.url} of #${f.n} names no class of R4.41 to show: ${brief}`);
  else
    c.check(
      'R9.53',
      classIn(text) === r.class,
      `the 「排除」 dialog of #${f.n} shows class ${classIn(text) ?? 'none'}, not the record's ${r.class}; dialog: ${quote(text)}`,
    );
  if (!r.cause) c.fail('R9.53', `the record ${r.url} of #${f.n} gives no cause to show: ${brief}`);
  else
    c.check(
      'R9.53',
      causeShown(text, r.cause),
      `the 「排除」 dialog of #${f.n} does not show the record's cause "${briefRecord(r.cause, 120)}"; dialog: ${quote(text)}`,
    );
  const opened = (await runLog.count()) > 0;
  c.check(
    'R9.53',
    opened,
    `the 「排除」 dialog of #${f.n} has no link or button that opens a run record or log` +
      (opened ? '' : `; ${await openerControls(d)}`),
  );
  c.check(
    'R9.53',
    (await record.count()) > 0,
    `the 「排除」 dialog of #${f.n} has no link to the record comment ${r.url}`,
  );
  return { d, text };
}

/** No control that handles several Issues at once in the element or the dialog (R9.54). */
async function bulkControls(scope: Locator): Promise<string[]> {
  const names = buttonNamesFromAriaSnapshot(await scope.ariaSnapshot().catch(() => ''));
  const out = names.filter((x) => BULK.test(x)).map((x) => `button "${x}"`);
  const boxes = await scope.getByRole('checkbox').count();
  if (boxes) out.push(`${boxes} checkbox(es)`);
  return out;
}

/** 需要你處理 (R9.53, R9.55): next steps only, nothing written, then resume removes `pending`. */
async function handleDialog(page: Page, k: Kit, c: Checks, f: Fixture, r: ResolutionRecord, diag: Diag): Promise<void> {
  const before = await githubState(k, f.n);
  const { d, text } = await openRepair(page, c, f, r, DRAW_MS, diag);
  const steps = nextStepLines(r.body);
  if (!steps.length)
    c.fail('R9.55', `the record ${r.url} of #${f.n} has no next-step lines to list: ${briefRecord(r.body)}`);
  else
    c.check(
      'R9.55',
      steps.some((s) => causeShown(text, s)),
      `the 「排除」 dialog of #${f.n} lists none of the record's next steps (${steps
        .slice(0, 3)
        .map((s) => `"${briefRecord(s, 60)}"`)
        .join(', ')}); dialog: ${quote(text)}`,
    );
  for (const role of ['radio', 'textbox', 'checkbox'] as const) {
    const n = await d.getByRole(role).count();
    c.check('R9.55', n === 0, `the next-steps dialog of #${f.n} offers ${n} ${role} control(s)`);
  }
  // The run-record opener R9.53 requires opens a log and performs nothing; any other button is an action.
  const extra = nextStepActions(buttonNamesFromAriaSnapshot(await d.ariaSnapshot()), nibfinRunOf(r.body).job);
  c.check(
    'R9.55',
    !extra.length,
    `the next-steps dialog of #${f.n} offers actions: ${extra.map((x) => `"${x}"`).join(', ')}`,
  );
  await closeDialog(page);
  await sleep(10_000);
  const after = await githubState(k, f.n);
  c.check(
    'R9.55',
    before === after,
    `opening and closing the next-steps dialog of #${f.n} changed GitHub: before ${briefRecord(before, 200)}; after ${briefRecord(after, 200)}`,
  );

  const clickAt = Date.now();
  await (await mustButton(issueElement(page, f.title), /^resume\b/i, 'R9.55', `the ${f.name} fixture #${f.n}`)).click();
  // The event, not the label: R4.52's rerun may add pending again.
  const removed = await until(
    () =>
      k.gh.list<{ event: string; created_at: string; label?: { name: string } }>(
        `/repos/${k.exec}/issues/${f.n}/events`,
      ),
    (es) =>
      es.some((e) => e.event === 'unlabeled' && e.label?.name === 'pending' && time(e.created_at) >= clickAt - 10_000),
    60_000,
    3000,
  );
  c.check(
    'R9.55',
    removed.some(
      (e) => e.event === 'unlabeled' && e.label?.name === 'pending' && time(e.created_at) >= clickAt - 10_000,
    ),
    `resume on #${f.n} did not remove pending within 60 s of ${iso(clickAt)}`,
  );
}

/** How `chooseDialog` decides: submit the preselected recommended option, or reply in the person's own words (R4.51). */
type ChooseMode = { kind: 'option' } | { kind: 'words'; reply: string };

/**
 * A choice's accessible name as the user sees it: its aria-label, else the visible text of its
 * label, of its parent or of itself, so text in neighbouring elements never runs into the name.
 */
export const choiceName = (ch: Locator) =>
  ch.evaluate(
    inPage((el, _arg: unknown, read) => {
      const e = el as ReadElement;
      const aria = e.getAttribute('aria-label');
      if (aria !== null) return aria.replace(/\s+/g, ' ').trim();
      const label = e.closest('label');
      if (label) return read.text(label);
      return read.text(e.parentElement ?? e);
    }),
  );

/** The dialog's controls for a failure message; an unreadable snapshot reads as no controls. */
const dialogControls = async (d: Locator) => controlsFromAriaSnapshot(await d.ariaSnapshot().catch(() => ''));

/**
 * 等你選擇 (R9.53, R9.54): the record's options with the recommended one selected and a way
 * to reply in the person's own words (R4.51). In `option` mode the preselected option is
 * submitted; in `words` mode the own-words choice, when listed, is selected and the reply
 * typed into an editable field. Either way the decision comment must appear and `pending` go.
 */
async function chooseDialog(
  page: Page,
  k: Kit,
  c: Checks,
  f: Fixture,
  r: ResolutionRecord,
  me: string,
  mode: ChooseMode,
  diag: Diag,
): Promise<void> {
  const { refresh } = diag;
  const { d: opened, text } = await openRepair(page, c, f, r, DRAW_MS, diag);
  const d = await pinDialog(page, opened, f.n);
  const job = nibfinRunOf(r.body).job;
  const radios = d.getByRole('radio');
  const choices = (await radios.count()) ? radios : d.getByRole('option');
  const count = await choices.count();
  const shown: { name: string; checked: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    const ch = choices.nth(i);
    const checked = (await ch.isChecked().catch(() => false)) || (await ch.getAttribute('aria-selected')) === 'true';
    shown.push({ name: await choiceName(ch), checked });
  }
  const view = { text, choices: shown, textboxes: await d.getByRole('textbox').count(), controls: await dialogControls(d) };
  for (const p of chooseDialogProblems(view, r, f.n)) c.check(p.rule, p.ok, p.message);
  const bulk = [...(await bulkControls(d)), ...(await bulkControls(issueElement(page, f.title)))];
  c.check('R9.54', !bulk.length, `the Dashboard offers bulk handling beside 「排除」 on #${f.n}: ${bulk.join(', ')}`);

  if (mode.kind === 'words') {
    const own = ownWordsIndex(shown, r);
    if (own !== undefined) {
      const ch = choices.nth(own);
      await ch.check({ timeout: 10_000 }).catch(() => ch.click({ timeout: 10_000 }));
    }
    const fields = d.getByRole('textbox');
    const editable = async () => {
      for (let i = 0; i < (await fields.count()); i++) if (await fields.nth(i).isEditable().catch(() => false)) return i;
      return undefined;
    };
    const at = await until(editable, (i) => i !== undefined, 10_000, 500);
    if (at === undefined) {
      c.fail(
        'R9.54',
        `the 「排除」 dialog of #${f.n} shows no editable field for an own-words reply after choosing ${own === undefined ? 'nothing' : `"${briefRecord(shown[own]?.name ?? '', 60)}"`}; controls: ${(await dialogControls(d)).join(', ') || 'none'}; dialog: ${quote(await visibleText(d).catch(() => text))}`,
      );
      await closeRepair(page, d);
      return;
    }
    await fields.nth(at).fill(mode.reply);
  }

  const send = await replyControl(page, d, c, `the 「排除」 dialog of #${f.n}`, job);
  if (!send) return;
  const submitAt = Date.now();
  await send.click();
  const isDecision = (x: Comment, records: Comment[]) =>
    x.user?.login === me &&
    time(x.created_at) >= submitAt - 10_000 &&
    !records.some((rc) => rc.id === x.id) &&
    (mode.kind === 'words'
      ? ownWordsComment(x.body ?? '', mode.reply)
      : markerOf(x.body) !== undefined && !PENDING_MARKER.test(markerOf(x.body) ?? ''));
  let closedAt: number | undefined;
  const read = async () => {
    if (closedAt === undefined && !(await boundedRead(d.isVisible(), true))) closedAt = Date.now();
    const h = await issueHistory(k.gh, k.exec, f.n);
    const records = resolutionRecords(h.comments, 0);
    return {
      labels: h.labels,
      events: h.events,
      comments: h.comments,
      decision: h.comments.find((x) => isDecision(x, records)),
    };
  };
  const got = await until(read, (s) => s.decision !== undefined && !s.labels.includes('pending'), 120_000, 3000);
  // Paused once pending is gone, so the next Shape (R4.51) does not carry the fixture further.
  if (!got.labels.includes('pending')) await k.addLabels(k.exec, f.n, ['pause']);
  // What the dialog showed after the submit, read before it is closed; and, when the decision was
  // lost, the state after the decision (not the repair stage's case: the record was finished).
  const dialogText = dialogAfterSubmit(await readDialogAfter(d, closedAt));
  const lost = !got.decision || got.labels.includes('pending');
  const lostState = lost
    ? `; ${decisionStateText({ submitAt, decision: got.decision?.html_url, labels: got.labels, events: got.events, jobs: await decisionJobs(k, f.n, submitAt) })}; ${dialogText}`
    : '';
  if (!got.decision)
    c.fail(
      'R9.54',
      (mode.kind === 'words'
        ? `no new comment by ${me} on #${f.n} holding the own-words reply verbatim within 120 s after submitting at ${iso(submitAt)}; comments since: ${describeComments(got.comments.filter((x) => time(x.created_at) >= submitAt - 10_000))}`
        : `no new marked decision comment by ${me} on #${f.n} within 120 s after submitting at ${iso(submitAt)}`) + lostState,
    );
  else if (mode.kind === 'option') {
    const n = decisionOption(got.decision.body ?? '');
    c.check(
      'R9.54',
      n === undefined || n === r.recommended,
      `the decision comment ${got.decision.html_url} names option ${n}, not the submitted recommended option ${r.recommended}`,
    );
  }
  c.check(
    'R9.54',
    !got.labels.includes('pending'),
    `#${f.n} still has pending 120 s after submitting the decision at ${iso(submitAt)}${got.decision ? lostState : ''}`,
  );
  const final = await visibleText(d).catch(() => '');
  c.check(
    'R9.54',
    !/not confirmed|unconfirmed/i.test(final),
    `the 「排除」 dialog of #${f.n} reports the decision unconfirmed: ${quote(final)}`,
  );
  await closeRepair(page, d);
  // Judged on the shown state and pending marker, never on link wording such as the record link.
  const shownNow = async () => {
    await openIssue(page, f.title, OPEN_ISSUE_MS);
    return elementRead(page, f.title);
  };
  const after = await until(
    async () => {
      await refresh.maybe();
      return shownNow();
    },
    resolutionCleared,
    90_000,
    WATCH_MS,
  );
  if (resolutionCleared(after)) return;
  // The window has failed; these reads only name where the change was lost (R1.14).
  const github = await githubAfter(k, f, submitAt, got.decision?.html_url);
  const lateRead = await shownNow();
  const late = { marker: refresh.describe(), read: lateRead, at: Date.now() };
  const server = await diag.read(f.n);
  c.fail(
    'R9.54',
    `the Dashboard still shows #${f.n} with ${resolutionShown(after)} 90 s after the decision: ${quote(shownResolution(after).judged)}; ${postDecisionVerdict({ github, server, late, dialog: dialogText })}`,
  );
}

/** The fixture's jobs since the submit, or why they could not be read. Never throws. */
async function decisionJobs(k: Kit, n: number, submitAt: number): Promise<JobsAfterPending> {
  try {
    return await jobsAfterPending(jobReader(k), n, submitAt);
  } catch (error) {
    return { entries: [], omitted: 0, queued: 0, unreadable: briefRecord(message(error), 200) };
  }
}

/**
 * The fixture's labels on GitHub, with the state after the decision (see `decisionStateText`), or
 * why they could not be read. Never throws.
 */
async function githubAfter(k: Kit, f: Fixture, submitAt: number, decision: string | undefined): Promise<GithubRead> {
  try {
    const h = await issueHistory(k.gh, k.exec, f.n);
    const jobs = await decisionJobs(k, f.n, submitAt);
    return { labels: h.labels, state: decisionStateText({ submitAt, decision, labels: h.labels, events: h.events, jobs }) };
  } catch (error) {
    return { unreadable: briefRecord(message(error), 200) };
  }
}

/** Overall bound on reading the server's data through the page. */
const SERVER_READ_MS = 30_000;
/** How long a status read may take to start after the trigger. */
const SERVER_START_MS = 15_000;
/** How long `openIssue` waits for an Issue's element after opening its groups. */
const OPEN_ISSUE_MS = 3_000;

/** How the page's newest status read ended, for the unreadable text. */
async function describeRead(r: PageRead | undefined, n: number, deadline: number): Promise<string | undefined> {
  if (!r) return undefined;
  const [read] = await servedReads([r], deadline, SERVER_READ_MS);
  const at = r.endedAt === undefined ? 'not ended' : iso(r.endedAt);
  if (!read) return undefined;
  return `at ${at}: ${'doc' in read ? servedIssueText(servedIssue(read.doc, n)) : read.unreadable}`;
}

/**
 * The Dashboard server's data for Issue `n` as the page's own status read gets it. The page holds
 * the session (the one-time proof of R9.26 is never sent again, and the page is never reloaded), so
 * its read is a session-holding read: the view's Refresh control makes it send a fresh one, which is
 * read from its answer. Bounded at 30 s; never throws; opens no page. When it cannot read it says
 * why, with the newest read the page made before.
 */
async function pageServerRead(reads: PageRead[], refresh: ViewRefresh, n: number): Promise<ServerRead> {
  const deadline = Date.now() + SERVER_READ_MS;
  let trigger = 'not triggered';
  try {
    const before = reads.length;
    trigger = await refresh.now();
    const start = Date.now() + SERVER_START_MS;
    while (reads.length === before && Date.now() < start) await sleep(100);
    const earlier = () => describeRead(reads[before - 1], n, Date.now() + 2_000).catch(() => undefined);
    if (reads.length === before)
      return {
        unreadable: `the page sent no status read for the repository within ${SERVER_START_MS / 1000} s after the trigger (${trigger})`,
        trigger,
        lastPassive: await earlier(),
      };
    const fresh = reads.slice(before);
    await readsEnded(fresh, deadline);
    const got = (await servedReads(fresh, deadline, SERVER_READ_MS)).at(-1);
    if (got && 'doc' in got) return { trigger, at: fresh.at(-1)?.endedAt ?? Date.now(), issue: servedIssue(got.doc, n) };
    return { unreadable: got?.unreadable ?? 'the status read gave nothing', trigger, lastPassive: await earlier() };
  } catch (error) {
    return { unreadable: briefRecord(message(error), 200), trigger };
  }
}

/** The 「排除」 dialog as it is now, for the R9.54 failures: closed (and when), or its step, progress, errors and buttons. Never throws. */
async function readDialogAfter(d: Locator, closedAt: number | undefined): Promise<DialogAfter> {
  const visible = await boundedRead<boolean | undefined>(d.isVisible(), undefined);
  if (!visible) return { closedAt, visible, status: [] };
  const texts = await boundedRead(visibleTexts(d), [] as string[]);
  return {
    closedAt,
    visible,
    step: stepsLine(texts),
    heading: await replyHeading(d),
    status: await boundedRead(visibleTexts(d.locator('[role=status], [role=alert], [role=progressbar]')), [] as string[]),
    buttons: await replyButtons(d),
    text: await boundedRead<string | undefined>(visibleText(d), undefined),
  };
}

/** The dialog's button names, or undefined when they cannot be read within `STATE_READ_MS`. */
const replyButtons = (d: Locator) =>
  boundedRead<string[] | undefined>(
    d.ariaSnapshot({ timeout: STATE_READ_MS }).then(buttonNamesFromAriaSnapshot),
    undefined,
  );

/** The dialog's heading, else its accessible label, or undefined when neither can be read. */
async function replyHeading(d: Locator): Promise<string | undefined> {
  const read = async () => {
    const h = d.getByRole('heading').first();
    const t = (await h.count())
      ? await visibleText(h)
      : await d.getAttribute('aria-label', { timeout: STATE_READ_MS });
    return t?.replace(/\s+/g, ' ').trim() || undefined;
  };
  return boundedRead(read(), undefined);
}

/**
 * Takes the 「排除」 dialog to its send step (Proposal R9.21): clicks its preview control when
 * one is shown, then waits up to `REPLY_CONFIRM_MS` for a visible submit or confirm control.
 * A dialog with a submit control and no preview step is sent directly. Returns the control
 * that sends the reply; when none appears, records an R9.54 failure naming the dialog's
 * state, closes the dialog so the later steps start clean, and returns undefined.
 */
async function replyControl(
  page: Page,
  d: Locator,
  c: Checks,
  where: string,
  job?: string,
): Promise<Locator | undefined> {
  const opener = runRecordName(job);
  const named = (name: string) => d.getByRole('button', { name, exact: true }).first();
  const startedAt = Date.now();
  let step = await until(
    async () => replyStep((await replyButtons(d)) ?? [], job),
    (x) => x !== undefined,
    REPLY_STEP_MS,
    REPLY_POLL_MS,
  );
  let preview: { name: string; at: number } | undefined;
  if (step?.kind === 'preview') {
    const at = Date.now();
    // A preview control that vanished before the click leaves no preview clicked; the failure says so.
    const clicked = await named(step.name)
      .click({ timeout: 10_000 })
      .then(
        () => true,
        () => false,
      );
    if (clicked) preview = { name: step.name, at };
    const sendName = async () => {
      for (const name of (await replyButtons(d)) ?? []) {
        if (name === '(unnamed)' || opener.test(name) || !sendsReply(name)) continue;
        if (await boundedRead(named(name).isVisible(), false)) return name;
      }
      return undefined;
    };
    const name = clicked ? await until(sendName, (x) => x !== undefined, REPLY_CONFIRM_MS, REPLY_POLL_MS) : undefined;
    step = name === undefined ? undefined : { kind: 'submit', name };
  }
  if (step?.kind === 'submit') return named(step.name);

  const text = await boundedRead(visibleText(d), '');
  const texts = await boundedRead(visibleTexts(d.locator('*')), []);
  const heading = await replyHeading(d);
  const buttons = await replyButtons(d);
  c.fail(
    'R9.54',
    replyConfirmMissing({
      where,
      steps: stepsLine(texts),
      heading,
      buttons,
      skipped: openerSkipped(buttons ?? [], job),
      preview: preview && { name: preview.name, elapsedMs: Date.now() - preview.at },
      waitedMs: Date.now() - (preview?.at ?? startedAt),
      text,
    }),
  );
  await closeRepair(page, d);
  return undefined;
}

let pinCount = 0;

/**
 * Names the just-opened 「排除」 dialog by a harness-only attribute on its element, so later
 * reads and the close address that element, not whichever dialog is last on the page (a Job log
 * opened on top would otherwise take its place). An attribute locator keeps matching the element
 * after it hides, so a closed 「排除」 dialog reads as closed.
 */
async function pinDialog(page: Page, opened: Locator, n: number): Promise<Locator> {
  const token = `${n}-${++pinCount}`;
  await opened.evaluate(
    (el, t) => (el as unknown as { setAttribute(k: string, v: string): void }).setAttribute('data-e2e-repair', t),
    token,
  );
  return page.locator(`[data-e2e-repair="${token}"]`);
}

/** Closes every dialog stacked on the pinned 「排除」 dialog, then the dialog itself, so the next fixture starts clean. */
async function closeRepair(page: Page, pin: Locator): Promise<void> {
  const all = page.getByRole('dialog').or(page.getByRole('alertdialog'));
  const visibleCount = async () => {
    let n = 0;
    for (let i = 0; i < (await all.count()); i++) if (await all.nth(i).isVisible().catch(() => false)) n++;
    return n;
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const total = await visibleCount();
    if (total === 0) return;
    const pinned = await pin.isVisible().catch(() => false);
    if (total > (pinned ? 1 : 0)) {
      await closeDialog(page);
      continue;
    }
    const close = pin.getByRole('button', { name: /^(close|cancel|done|dismiss)$/i });
    if (await close.count()) await close.first().click().catch(() => {});
    else await page.keyboard.press('Escape');
    await pin.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
  }
}

/** Bound on each read of the dialog state, so a vanished page yields nothing instead of hanging. */
const STATE_READ_MS = 2_000;

/** `p`'s value, or `fallback` when it rejects or has not settled within `STATE_READ_MS`. */
async function boundedRead<T>(p: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), STATE_READ_MS);
  });
  return Promise.race([p.catch(() => fallback), timeout]).finally(() => clearTimeout(timer));
}

/** R9.52's 自動排除中 part: reported not exercised when neither fixture was seen in it. */
function autoSeen(c: Checks, watchers: { f: Fixture; w: StateWatcher }[]): void {
  if (watchers.some(({ w }) => w.autoAt !== undefined)) return;
  const times = watchers.map(
    ({ f, w }) =>
      `#${f.n}: pending added ${iso(f.pendingAt)}, record ${iso(f.record?.at)}, first state shown ${iso(w.firstState())} (${w.transitions()})`,
  );
  c.notExercised(
    'R9.52',
    `neither fixture was seen as 自動排除中 while its record was pending, read every ${WATCH_MS / 1000} s: ${times.join('; ')}`,
  );
}

/**
 * The invalid-config fixture's body. Its script (Proposal R8.26) has repair hand the refused Job
 * to a person (FOLLOW_UP, class F: operations or manual action) with a next step, so the
 * record is 需要你處理.
 */
export function invalidConfigBody(repo: string): string {
  return withScript(
    'Fixture for the nibfin-e2e Dashboard resolution scenario. Its Job is refused for an invalid `.nibfin/settings.json`; nothing is to be implemented.',
    {
      repair: {
        result: {
          outcome: 'FOLLOW_UP',
          class: 'F',
          summary: 'The repository .nibfin/settings.json is invalid, so Nibfin refused the Job; a person must fix it.',
          evidence: ['Core refused the Job: .nibfin/settings.json sets tools to a number instead of an object.'],
          steps: [
            {
              text: 'Fix .nibfin/settings.json so that tools is an object, or remove the file, then resume the Issue.',
              link: `https://github.com/${repo}/blob/main/.nibfin/settings.json`,
            },
          ],
        },
      },
    },
  );
}

/**
 * Removes the invalid .nibfin/settings.json, and any old root .nibfin.json an interrupted earlier run left (which would now reject every Job), from the sandbox's main past init's default-branch ruleset
 * (Proposal R5.76), which refuses a Contents API write. It writes nothing when the file is
 * already absent, and a failure says whether main was written. The caller has paused every
 * fixture that could run a stage able to merge.
 */
export async function removeInvalidConfig(k: Kit, exec: string): Promise<void> {
  await writeMainFiles(
    k.gh,
    exec,
    [
      { path: SETTINGS_FILE, delete: true },
      { path: OLD_SETTINGS_FILE, delete: true },
    ],
    `nibfin-e2e ${SCENARIO}: remove the invalid .nibfin/settings.json`,
  );
}

async function run(ctx: RunContext, secrets: Secrets): Promise<string> {
  // Which limit ctx.workEndsAt is, read as the run begins: the harness budget or the scenario's own time limit.
  const by: CutBy = ctx.workEndsAt === undefined ? 'budget' : cutBy(ctx.workEndsAt, Date.now(), RESOLUTION_LIMIT_MS);
  const c = new Checks();
  const k = kitFor(ctx);
  const exec = k.exec;
  const me = (await whoami(k.gh)).login;
  const notes: string[] = [];
  const watchers: { f: Fixture; w: StateWatcher }[] = [];
  // The fixtures' Jobs must run their scripts, not real AI (Proposal R8.27).
  await withRunnerHistory(ctx.github, () => requireProvider(runnerHostOf(ctx), 'scripted'));
  let decision: Fixture | undefined;
  let words: Fixture | undefined;
  let config: Fixture | undefined;
  let filePut = false;
  /**
   * The harness's GitHub rate-limit waits seen by this scenario's opted-in waits (the pending
   * wait and the record waits), so a later wait the work bound cuts short can tell whether
   * they took its time.
   */
  const rl: ScenarioRateLimits = { spent: [], rateLimits: ctx.rateLimits, workEndsAt: ctx.workEndsAt, by };
  /** One fixture's waits, each bounded by the time left before the work limit; `limit` is the one the last wait ran into. */
  const limits = (deadlineMs: number) => {
    let limit: WaitLimit = { by: 'stage', deadlineMs };
    return {
      get limit(): WaitLimit {
        return limit;
      },
      /**
       * The wait's bounded deadline and its rate-limit options; throws without starting it when
       * no time is left, as run state when earlier rate-limit waits took that time.
       */
      bound(ms: number, what: string) {
        throwIfAborted(ctx.signal);
        const b = waitBudget(ms, ctx.workEndsAt, Date.now(), by);
        limit = waitLimit(b, ms);
        return boundedWait(b, ms, what, rl);
      },
    };
  };
  const notStarted = (requestedMs: number, grantedMs: number, what: string, budget: string) =>
    recordNotStarted(c, rl.spent, requestedMs, grantedMs, what, budget);
  /**
   * A decision fixture's stop with pending and its finished record (等你選擇). Not started when the
   * budget leaves no time to wait; its Issue is then left to the final pause. A failure names what
   * the fixture showed and pauses it; after an abort nothing is recorded and the abort goes on.
   */
  const decisionRecord = async (f: Fixture, w: StateWatcher): Promise<void> => {
    try {
      throwIfAborted(ctx.signal);
      const start = waitBudget(DEADLINE.stage, ctx.workEndsAt, Date.now(), by);
      if (start.ms <= 0) {
        notStarted(DEADLINE.stage, start.ms, `the record of the ${f.name} fixture #${f.n}`, notReached(f.name, f.n, start.leftMs, by));
        return;
      }
      // awaitDecisionStop keeps its own stage deadline; only the record wait is bounded here.
      const lim = limits(DEADLINE.stage);
      try {
        await awaitDecisionStop(k, f.n, k.show(exec, f.n));
        f.pendingAt = await pendingAddedAt(k.gh, exec, f.n);
        const what = `a finished resolution record on #${f.n}`;
        const got = await awaitRecord(issueRead(k, f.n, f.pendingAt), f.n, f.pendingAt, {
          what,
          ...lim.bound(DEADLINE.stage, what),
          intervalMs: 20_000,
          signal: ctx.signal,
        });
        f.record = got.record;
        f.comments = got.comments;
      } catch (error) {
        await recordFixtureFailure(ctx.signal, c, f, error, (cause) => observed(k, f, w, cause, lim.limit));
        await k.pauseOpen(exec, [f.n]);
      }
    } finally {
      await w.stop();
    }
  };
  const dash = await startDashboard(ctx, secrets);
  let reads: ReturnType<typeof watchStatusReads> | undefined;
  try {
    const { page } = await openPage(ctx);
    await openDashboard(page, dash);
    // The repo view reads open Issues directly; the person view waits on the search index.
    await gotoView(page, 'repo');
    await selectRepo(page, exec);
    const refresh = await ViewRefresh.of(page, 'repo');
    // The page's own status reads carry its session: the post-decision server read judges them (R9.26).
    const watched = (reads = watchStatusReads(page, exec));
    const diag: Diag = { refresh, read: (n) => pageServerRead(watched.list, refresh, n) };

    // 等你選擇: the product-decision fixture.
    const issueD = await k.file(exec, await decisionFixture(k, SCENARIO));
    decision = { name: 'product-decision', n: issueD.number, title: issueD.title };
    const wD = new StateWatcher(page, k, c, decision, refresh);
    watchers.push({ f: decision, w: wD });
    // 等你選擇 decided in the person's own words (R4.51): its own title and code file, so its
    // Issue element and Shape are told apart from the first fixture's. Filed now so both Shapes run together.
    const issueW = await k.file(exec, {
      ...(await decisionFixture(k, SCENARIO)),
      title: 'Add roundHalf in own words',
      body: decisionBody(k.slug('round-words')),
    });
    words = { name: 'own-words decision', n: issueW.number, title: issueW.title };
    const wW = new StateWatcher(page, k, c, words, refresh);
    watchers.push({ f: words, w: wW });
    for (const [f, w] of [
      [decision, wD],
      [words, wW],
    ] as const)
      await decisionRecord(f, w);

    // 需要你處理: Core refuses the Job for an invalid .nibfin/settings.json (R7.2). Not started, so neither
    // the file is put nor the Issue filed, when the budget leaves no time to wait for its record.
    throwIfAborted(ctx.signal);
    const startC = waitBudget(15 * MIN, ctx.workEndsAt, Date.now(), by);
    if (startC.ms <= 0)
      notStarted(15 * MIN, startC.ms, 'the invalid-config fixture', notReached('invalid-config', undefined, startC.leftMs, by));
    else {
      // Set before the write: an add whose response is lost, or that fails part way, is still removed,
      // and removing a file main does not have writes nothing.
      filePut = true;
      await writeMainFiles(
        k.gh,
        exec,
        [{ path: SETTINGS_FILE, content: '{"tools": 1}\n' }],
        `nibfin-e2e ${SCENARIO}: add an invalid .nibfin/settings.json`,
      );
      throwIfAborted(ctx.signal);
      const issueC = await k.file(exec, {
        scenario: SCENARIO,
        title: 'Refused for an invalid .nibfin/settings.json',
        body: invalidConfigBody(exec),
        labels: ['scope'],
        assignees: [me],
      });
      const cf: Fixture = (config = { name: 'invalid-config', n: issueC.number, title: issueC.title });
      const wC = new StateWatcher(page, k, c, cf, refresh);
      watchers.push({ f: cf, w: wC });
      const lim = limits(15 * MIN);
      try {
        const n = cf.n;
        const pendingWhat = `#${n} to get pending and a comment after its Job was refused`;
        const pending = lim.bound(15 * MIN, pendingWhat);
        const pendingMs = pending.deadlineMs;
        await waitFor(
          async () => ({
            labels: (await issueHistory(k.gh, exec, n)).labels,
            comments: await k.gh.list<Comment>(`/repos/${exec}/issues/${n}/comments`),
          }),
          (s) => s.labels.includes('pending') && s.comments.length > 0,
          { what: pendingWhat, ...pending, intervalMs: 20_000, signal: ctx.signal },
        ).catch((error: unknown) => {
          throwIfAborted(ctx.signal);
          // A window lost to rate-limit waits is run state; it goes on whole, not cut or reworded.
          const rateLimited = rateLimitedCause(error);
          if (rateLimited) throw rateLimited;
          throw new Error(
            `#${n} got no pending with a comment within ${Math.round(pendingMs / MIN)} min: ${message(error).slice(0, 200)}`,
            { cause: error },
          );
        });
        cf.pendingAt = await pendingAddedAt(k.gh, exec, n);
        const what = `a finished resolution record on #${n}`;
        const got = await awaitRecord(issueRead(k, n, cf.pendingAt), n, cf.pendingAt, {
          what,
          ...lim.bound(15 * MIN, what),
          intervalMs: 20_000,
          signal: ctx.signal,
        });
        cf.record = got.record;
        cf.comments = got.comments;
      } catch (error) {
        await recordFixtureFailure(ctx.signal, c, cf, error, (cause) => observed(k, cf, wC, cause, lim.limit));
      } finally {
        await wC.stop();
      }
    }

    // R9.52: each fixture shows its record's state and cause; every Issue shown as 自動排除中 may be.
    for (const f of [decision, words, config]) {
      throwIfAborted(ctx.signal);
      if (f?.record) await checkShown(page, c, f, f.record, refresh);
    }
    autoSeen(c, watchers);
    throwIfAborted(ctx.signal);
    const open = await k.gh.list<{ number: number; title: string; pull_request?: unknown }>(
      `/repos/${exec}/issues?state=open`,
    );
    const shownAuto = await readAutoShown(
      page,
      k.gh,
      open.filter((i) => i.pull_request === undefined).map((i) => ({ repo: exec, number: i.number, title: i.title })),
    );
    for (const a of shownAuto)
      c.check(
        'R9.52',
        !a.problem,
        `${exec}#${a.issue.number} is shown as 自動排除中 at ${iso(a.readAt)}, but ${a.problem}`,
      );

    // R9.53, R9.55 on 需要你處理, then the fixture is paused before the configuration is valid again.
    if (config) {
      if (config.record) {
        throwIfAborted(ctx.signal);
        try {
          await handleDialog(page, k, c, config, config.record, diag);
        } catch (error) {
          failUnlessAborted(ctx.signal, c, 'R9.55', message(error));
        }
      }
      throwIfAborted(ctx.signal);
      await k.pauseOpen(exec, [config.n]);
    }
    if (filePut) {
      throwIfAborted(ctx.signal);
      await removeInvalidConfig(k, exec);
      filePut = false;
    }

    // R9.53, R9.54 on 等你選擇. The fixtures' script has repair ask the decision with known options
    // (DECISION_OPTIONS, the first recommended); a finished record without them is another kind of
    // stop than the one scripted, so it fails naming its cause and the dialog is not run.
    const tag = k.tag;
    const modes: [Fixture, ChooseMode][] = [
      [decision, { kind: 'option' }],
      // R9.54 with R4.51: a unique reply with no option number (the tag is r plus hex) and no secret.
      [
        words,
        { kind: 'words', reply: `nibfin-e2e ${tag}: decided in my own words, round exact halves to the nearest even integer.` },
      ],
    ];
    for (const [f, mode] of modes) {
      if (!f.record) continue;
      if (!f.record.options.length) {
        c.fail(
          'R9.53',
          `${decisionStopNotExercised(f, f.record, f.comments ?? [])}; its nibfin-script asks the decision with ${DECISION_OPTIONS.length} options`,
        );
        continue;
      }
      c.check(
        'R9.53',
        f.record.options.length === DECISION_OPTIONS.length && f.record.recommended === f.record.options[0]?.n,
        `the record ${f.record.url} of #${f.n} shows ${f.record.options.length} options with option ${f.record.recommended ?? 'none'} recommended; its nibfin-script gives ${DECISION_OPTIONS.length} with the first recommended; read as options: ${optionLines(f.record)}`,
      );
      throwIfAborted(ctx.signal);
      try {
        await chooseDialog(page, k, c, f, f.record, me, mode, diag);
      } catch (error) {
        failUnlessAborted(ctx.signal, c, 'R9.54', message(error));
      }
    }

    // R9.56 is judged only in openRepair, on the sandbox fixtures: 「排除」 is enabled wherever
    // pause/resume is. A 「排除」 control appears only on an Issue with a resolution record, which
    // a repository Nibfin does not run on never has, so the below-triage side of the shared rule
    // (R9.20) is verified by R9.20's checks in dashboard-operations on READ_ONLY_REPO.
    const reached = (f: Fixture) => {
      if (!f.record) return 'reached no finished record';
      const st = stateOfRecord(f.record);
      return `reached ${st ? STATE_NAME[st] : 'no state'}`;
    };
    notes.push(
      `#${decision.n} ${reached(decision)}, #${words.n} (own words) ${reached(words)}, ${config ? `#${config.n} ${reached(config)}` : 'the invalid-config fixture was not filed'}; states seen: ${watchers.map(({ f, w }) => `#${f.n} ${w.transitions()}`).join('; ')}`,
    );
  } finally {
    for (const { w } of watchers) await w.stop();
    reads?.stop();
    await k.pauseOpen(exec, [decision?.n, words?.n, config?.n]);
    if (filePut) {
      try {
        await removeInvalidConfig(k, exec);
      } catch (error) {
        ctx.log(`${SCENARIO}: could not remove the invalid .nibfin/settings.json: ${message(error)}`);
      }
    }
    await dash.stop();
  }
  const out = c.outcome(notes.join('; '));
  if (out.status === 'failed') throw new Error(out.reason);
  return out.reason;
}

export const dashboardResolution = defineScenario({
  id: 'dashboard-resolution',
  rules: ['R9.52', 'R9.53', 'R9.54', 'R9.55', 'R9.56'],
  requires: ['nibfin'],
  // Its normal run spans two decision Shapes and their resolution records, the
  // invalid-config fixture and the Dashboard checks: longer than the harness default.
  limitMs: RESOLUTION_LIMIT_MS,
  gate: (ctx) => resolutionGate(ctx.github, 'dashboard'),
  run,
});
