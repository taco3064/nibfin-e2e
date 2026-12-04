// Pure checks the Dashboard and site scenarios use. No network, no browser.
import type { Comment } from '../lib/analysis.ts';
import { markerOf, time } from '../lib/analysis.ts';
import { PENDING_MARKER } from '../lib/marks.ts';
import { causeCodes } from '../lib/joblog.ts';
import { briefRecord, labelAddedAt, RESOLUTION_CLASSES, resolutionRecord } from '../lib/resolution.ts';
import type { ResolutionRecord } from '../lib/resolution.ts';
import { runnerSlot } from '../lib/runners.ts';

/** The Nibfin image Job containers run (Proposal R5.7); only image and event data are used, never product label keys. */
export const NIBFIN_IMAGE = 'ghcr.io/taco3064/nibfin';

/** Throws a failure naming the rule, what it expected and what it observed. */
export function fail(rule: string, expected: string, observed: string): never {
  throw new Error(`${rule}: expected ${expected}; observed ${observed}`);
}

export function check(ok: unknown, rule: string, expected: string, observed: string | (() => string)): void {
  if (!ok) fail(rule, expected, typeof observed === 'function' ? observed() : observed);
}

const PROOF = /([#&?]proof=)[^\s&#"']+/g;

/** Removes session proofs and the given secrets from text that may reach a reason or a log. */
export function redact(text: string, secrets: Iterable<string> = []): string {
  let out = text.replace(PROOF, '$1<redacted>');
  for (const s of secrets) if (s) out = out.split(s).join('<redacted>');
  return out;
}

export interface SessionUrl {
  sessionUrl: string;
  origin: string;
  port: number;
  proof: string;
}

/** Finds the Dashboard's session URL in its output; the proof must be only in the fragment (Proposal R9.26). */
export function parseSessionUrl(output: string): SessionUrl | undefined {
  const m = /http:\/\/127\.0\.0\.1:(\d+)\/\S*/.exec(output);
  if (!m) return undefined;
  const url = new URL(m[0]);
  const proof = new URLSearchParams(url.hash.slice(1)).get('proof');
  if (!proof) return undefined;
  if (url.search.includes(proof) || url.pathname.includes(proof)) return undefined;
  return { sessionUrl: url.toString(), origin: url.origin, port: Number(m[1]), proof };
}

// ---- Local Job starts ----------------------------------------------------------

export interface ContainerStart {
  /** Milliseconds since the epoch. */
  at: number;
  name: string;
  image: string;
  /** The event's container labels (its `Attributes` without `image` and `name`); `{}` when it carried none. */
  labels: Record<string, string>;
}

/** The labels in an event's `Attributes` object, without the image and name podman puts beside them. */
function eventLabels(attributes: unknown): Record<string, string> {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attributes as Record<string, unknown>))
    if (k !== 'image' && k !== 'name') out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  return out;
}

/** Parses `podman events --format json` lines into container starts of the Nibfin image. */
export function parseJobStarts(output: string): ContainerStart[] {
  const out: ContainerStart[] = [];
  for (const line of output.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    const status = String(e.Status ?? e.status ?? '');
    const type = String(e.Type ?? e.type ?? 'container');
    const image = String(e.Image ?? e.image ?? '');
    if (status !== 'start' || type !== 'container' || !image.startsWith(NIBFIN_IMAGE)) continue;
    const nano = e.timeNano ?? e.TimeNano;
    const at =
      typeof nano === 'number'
        ? Math.floor(nano / 1e6)
        : typeof e.time === 'number'
          ? e.time * 1000
          : Date.parse(String(e.Time ?? e.time ?? ''));
    out.push({
      at: Number.isFinite(at) ? at : Date.now(),
      name: String(e.Name ?? e.name ?? ''),
      image,
      labels: eventLabels(e.Attributes ?? e.attributes),
    });
  }
  return out;
}

export function startsInWindow(starts: ContainerStart[], from: number, to: number): ContainerStart[] {
  return starts.filter((s) => s.at >= from && s.at <= to);
}

// ---- A Runner busy with an Issue (R9.23, R9.5) ---------------------------------

/** The words and patterns dashboard-updates judges a Runner row busy with an Issue by; the failure text uses the same ones. */
export const BUSY_WORD = /\bbusy\b/i;
export const SHAPE_STAGE = /\bshape\b/i;
export const ROW_TIME = /\b\d{1,2}:\d{2}\b|\b\d+\s?(s|m|min)\b/;
export const issueRef = (n: number) => new RegExp(`#${n}\\b`);
/** The elements a Runner row may be. */
export const RUNNER_ROW = 'li, [role="row"], [role="listitem"], article';

/**
 * One Runner row as read: its whitespace-collapsed text and its `aria-current` step text ('' when it
 * has none). `link` is present only when the read was given an Issue URL: whether the row holds a
 * link to that Issue. The busy check ignores it.
 */
export interface RunnerRow {
  text: string;
  stage: string;
  link?: boolean;
}

/** What the harness took from one Runner row, and which parts of the busy-with-#n check it missed. */
export interface RunnerRowReading {
  state: string | undefined;
  refs: string[];
  /** The `aria-current` step text, else the first stage word in the row, else undefined. */
  stage: string | undefined;
  time: string | undefined;
  misses: string[];
}

const STATE_WORD = /\b(idle|busy|offline)\b/i;
const STAGE_WORD = /\b(request|scope|shape|deliver|accept|review|merge|closure)\w*/i;

/**
 * Reads one Runner row the way the busy check judges it: the row needs `#n`, the word busy, Shape
 * in its `aria-current` step (or in its own text when it has none) and a time.
 */
export function readRunnerRow(row: RunnerRow, n: number): RunnerRowReading {
  const stage = row.stage || STAGE_WORD.exec(row.text)?.[0];
  const time = ROW_TIME.exec(row.text)?.[0];
  const misses: string[] = [];
  if (!issueRef(n).test(row.text)) misses.push(`no #${n}`);
  if (!BUSY_WORD.test(row.text)) misses.push('no busy');
  if (!SHAPE_STAGE.test(row.stage || row.text)) misses.push(`stage not Shape (read: ${stage ? `"${stage}"` : 'none'})`);
  if (!time) misses.push('no time');
  return {
    state: STATE_WORD.exec(row.text)?.[1]?.toLowerCase(),
    refs: [...new Set(row.text.match(/#\d+\b/g) ?? [])],
    stage,
    time,
    misses,
  };
}

/** The index of the row the busy check judges: the last one whose text has both `#n` and busy; -1 when none. */
export function judgedRunnerRow(rows: RunnerRow[], n: number): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const t = (rows[i] as RunnerRow).text;
    if (issueRef(n).test(t) && BUSY_WORD.test(t)) return i;
  }
  return -1;
}

/**
 * The busy check on one read of the Runner rows: the row it judges (`judgedRunnerRow`, -1 when no
 * row has both `#n` and busy) and whether that row has every part `readRunnerRow` looks for, so
 * the check and its failure text judge by the same rules.
 */
export function busyRow(rows: RunnerRow[], n: number): { index: number; matched: boolean; misses: string[] } {
  const index = judgedRunnerRow(rows, n);
  if (index < 0) return { index, matched: false, misses: [`no row has both #${n} and busy`] };
  const misses = readRunnerRow(rows[index] as RunnerRow, n).misses;
  return { index, matched: misses.length === 0, misses };
}

/** One busy-check read: when it started and ended, the row it judged, and its verdict or the error it threw. */
export interface JudgeRead {
  startedAt: number;
  endedAt: number;
  /** The judged row's text; absent when no row had both `#n` and busy or the read threw. */
  row?: string;
  matched: boolean;
  misses: string[];
  /** The read's error, which counts as not seen. */
  error?: string;
}

/** Reads the Runner rows once with `read` and judges them for `#n`, recording the read's start and end. Never throws. */
export async function judgeRunnerRows(read: () => Promise<RunnerRow[]>, n: number, now: () => number): Promise<JudgeRead> {
  const startedAt = now();
  try {
    const rows = await read();
    const b = busyRow(rows, n);
    return {
      startedAt,
      endedAt: now(),
      ...(b.index < 0 ? {} : { row: (rows[b.index] as RunnerRow).text }),
      matched: b.matched,
      misses: b.misses,
    };
  } catch (e) {
    return { startedAt, endedAt: now(), matched: false, misses: [], error: (e as Error).message };
  }
}

/**
 * Judges the Runner rows for `#n` at least once and until `ms` passed, `everyMs` apart, each time
 * on a fresh read; every read is recorded in `reads` as it ends. `ms` is the time to the first
 * read that matched, undefined when none did. The clock and sleep are injected so the window can
 * be tested without real waiting.
 */
export async function busyWithin(o: {
  read: () => Promise<RunnerRow[]>;
  n: number;
  ms: number;
  everyMs: number;
  reads: JudgeRead[];
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<number | undefined> {
  const from = o.now();
  for (;;) {
    const r = await judgeRunnerRows(o.read, o.n, o.now);
    o.reads.push(r);
    if (r.matched) return r.endedAt - from;
    if (o.now() - from > o.ms) return undefined;
    await o.sleep(o.everyMs);
  }
}

/** One workflow run titled with the Issue, and its self-hosted job when it has one. */
export interface ERunRecord {
  id: number;
  status: string;
  conclusion: string | null;
  updated_at?: string;
  job?: {
    status: string;
    conclusion: string | null;
    runner_name: string | null;
    started_at: string | null;
    completed_at: string | null;
  };
}

/** The runs titled with Issue `issue` as read from GitHub, or the error that stopped the read. */
export interface ERun {
  issue: number;
  runs: ERunRecord[];
  error?: string;
}

/** Whether each run titled `#n` was still running at `deadlineAt`, or when it completed, with its self-hosted job. */
export function describeERun(run: ERun, deadlineAt: number): string {
  if (run.error !== undefined) return `E's run could not be read: ${run.error}`;
  if (!run.runs.length) return `no run titled #${run.issue} was found`;
  return run.runs
    .map((r) => {
      const j = r.job;
      const job = j
        ? `self-hosted job ${j.status} on ${j.runner_name ?? 'no Runner yet'}, started ${j.started_at ?? 'not yet'}`
        : 'no self-hosted job';
      const doneAt = r.status === 'completed' ? Date.parse(j?.completed_at ?? r.updated_at ?? '') : NaN;
      let state: string;
      if (r.status !== 'completed') state = `still ${r.status} at the deadline`;
      else if (!Number.isFinite(doneAt)) state = `completed (${r.conclusion ?? 'no conclusion'}) at an unknown time`;
      else {
        const d = doneAt - deadlineAt;
        const when = d <= 0 ? `${seconds(-d)} before the deadline` : `${seconds(d)} after the deadline, so in progress at it`;
        state = `completed (${r.conclusion ?? 'no conclusion'}) at ${new Date(doneAt).toISOString()}, ${when}`;
      }
      return `run ${r.id} ${state}; ${job}`;
    })
    .join(' | ');
}

/** One read of the Runner view: when, the rows found (undefined when unreadable) and, with no rows, a text excerpt. */
export interface RunnerRead {
  at: number;
  rows: RunnerRow[] | undefined;
  error?: string;
  excerpt?: string;
}

/** The most rows a Runner read lists in a failure. */
export const RUNNER_ROWS_MAX = 12;

/** One Runner read as the busy check lists it: each row with what the harness took from it and which part missed. */
function describeRunnerRead(read: RunnerRead, n: number): string {
  const judged = read.rows ? judgedRunnerRow(read.rows, n) : -1;
  return describeRows(read, {
    judgedText: read.rows && judged >= 0 ? (read.rows[judged] as RunnerRow).text : undefined,
    noRow: judged < 0 ? `no row has both #${n} and busy` : '',
    reading: (row) => {
      const r = readRunnerRow(row, n);
      const took = `state ${r.state ?? 'none'}, Issue ${r.refs.join(' ') || 'none'}, stage ${r.stage ? `"${r.stage}"` : 'none'}, time ${r.time ?? 'none'}`;
      const verdict = r.misses.length ? `misses: ${r.misses.join(', ')}` : 'matches';
      return { stated: r.state !== undefined, note: `${took}; ${verdict}` };
    },
  });
}

/**
 * One read of the Runner view as a failure lists it: why it could not be read, or that it had no
 * row (with the view's text excerpt), or each distinct row text once, rows with a state word
 * first, at most `RUNNER_ROWS_MAX` with the count of the rest. Each row carries the note
 * `reading` gives it; the row whose text is `judgedText` is marked, and `noRow`, when not empty,
 * is added to say the check judged no row.
 */
function describeRows(
  read: RunnerRead,
  o: { judgedText: string | undefined; noRow: string; reading: (row: RunnerRow) => { stated: boolean; note: string } },
): string {
  if (read.rows === undefined) return `could not be read (${read.error ?? 'unknown error'})`;
  if (!read.rows.length)
    return `no Runner row (0 elements matched ${RUNNER_ROW}); view text: ${read.excerpt === undefined ? '(none)' : `"${read.excerpt}"`}`;
  // Nested elements repeat their parent's text: each text is listed once.
  const unique = read.rows.filter((r, i, all) => all.findIndex((x) => x.text === r.text) === i);
  const readings = unique.map((row) => ({ row, r: o.reading(row) }));
  const ordered = [...readings.filter((x) => x.r.stated), ...readings.filter((x) => !x.r.stated)];
  const items = ordered.slice(0, RUNNER_ROWS_MAX).map(({ row, r }, i) => {
    const text = row.text.length > 300 ? `${row.text.slice(0, 300)}…` : row.text;
    return `[${i + 1}]${row.text === o.judgedText ? ' (the row the check judged)' : ''} "${text}" (${r.note})`;
  });
  const more = ordered.length > RUNNER_ROWS_MAX ? ` … and ${ordered.length - RUNNER_ROWS_MAX} more` : '';
  const none = o.noRow ? `; ${o.noRow}` : '';
  return `${read.rows.length} element(s), ${unique.length} distinct row(s): ${items.join(' ')}${more}${none}`;
}

/**
 * The label entries that name the execution repository and those that name Issue `n`, picked by
 * value: the harness does not rely on the product's label keys. One value such as `<repo>#<n>`
 * names both; `#7650` never names Issue 765.
 */
function labelsNaming(labels: Record<string, string>, repo: string, n: number) {
  const entries = Object.entries(labels);
  const issue = new RegExp(`(^|[^0-9])#?${n}$`);
  const both = `${repo}#${n}`;
  const byRepo = entries.filter(([, v]) => v === repo || v.endsWith(repo) || v === both || v.endsWith(`/${both}`));
  const byIssue = entries.filter(([, v]) => issue.test(v));
  return { entries, byRepo, byIssue };
}

/**
 * The container labels that name the execution repository or Issue `n`, picked by value (the
 * harness does not rely on the product's label keys), or what the start event lacked.
 */
function describeStartLabels(labels: Record<string, string>, repo: string, n: number): string {
  const { entries, byRepo, byIssue } = labelsNaming(labels, repo, n);
  if (!entries.length) return 'the start event carried no labels';
  // A `<repo>#<n>` value names both and is listed once.
  const named = [...new Set([...byRepo, ...byIssue].map(([k, v]) => `${k}=${v}`))];
  const missing = [!byRepo.length && repo, !byIssue.length && `#${n}`].filter(Boolean);
  const keys = missing.length ? `; no label names ${missing.join(' / ')} (label keys: ${entries.map(([k]) => k).join(', ')})` : '';
  return `labels ${named.length ? named.join(', ') : 'none naming them'}${keys}`;
}

/**
 * Whether a container start is the Job container of Issue `n` in `repo` (Proposal R9.23): its
 * labels name the repository and the Issue by value; one value may name both.
 */
export function isJobStartOf(start: ContainerStart, repo: string, n: number): boolean {
  const { byRepo, byIssue } = labelsNaming(start.labels, repo, n);
  return byRepo.length > 0 && byIssue.length > 0;
}

/** A selection of Issue `n`'s Job container starts out of the Nibfin-image starts in a window. */
export interface JobStartSelection {
  /** The first of `mine`, when there is one. */
  start?: ContainerStart;
  /** The starts whose labels name the repository and Issue `n`, in time order. */
  mine: ContainerStart[];
  /** The other Nibfin-image starts in the window, in time order. */
  leftOut: ContainerStart[];
}

/** Splits the starts at or after `since` into Issue `n`'s Job container starts and the rest. */
export function selectJobStart(starts: ContainerStart[], repo: string, n: number, since: number): JobStartSelection {
  const inWindow = starts.filter((s) => s.at >= since).sort((a, b) => a.at - b.at);
  const mine = inWindow.filter((s) => isJobStartOf(s, repo, n));
  const leftOut = inWindow.filter((s) => !mine.includes(s));
  return mine.length ? { start: mine[0], mine, leftOut } : { mine, leftOut };
}

/** The most label entries one listed start shows in a failure. */
export const START_LABELS_MAX = 12;

/** One container start as a failure lists it: its name, time and labels. */
export function describeStart(s: ContainerStart): string {
  const entries = Object.entries(s.labels);
  const shown = entries.slice(0, START_LABELS_MAX).map(([k, v]) => `${k}=${v}`);
  const more = entries.length > START_LABELS_MAX ? ` … and ${entries.length - START_LABELS_MAX} more` : '';
  const labels = entries.length ? `labels ${shown.join(', ')}${more}` : 'the start event carried no labels';
  return `${s.name || '(unnamed)'} at ${new Date(s.at).toISOString()}, ${labels}`;
}

/** The Nibfin-image starts a check left out, numbered, each with its name, time and labels; `none` when there were none. */
export function describeLeftOut(leftOut: ContainerStart[]): string {
  return leftOut.length ? leftOut.map((s, i) => `[${i + 1}] ${describeStart(s)}`).join(' ') : 'none';
}

/**
 * The observed text when Issue `issue`'s Job container start never appeared in the wait (Proposal
 * R9.23, R1.14): each Nibfin-image start that was left out with its name, time and labels, and E's run.
 */
export function jobStartMissing(o: {
  issue: number;
  execution: string;
  leftOut: ContainerStart[];
  waitedMs: number;
  run: ERun;
  deadlineAt: number;
}): string {
  return [
    `no Job container start with labels naming ${o.execution} and #${o.issue} was seen in ${seconds(o.waitedMs)}`,
    `Nibfin-image starts left out: ${describeLeftOut(o.leftOut)}`,
    `E's run: ${describeERun(o.run, o.deadlineAt)}`,
  ].join('; ');
}

/**
 * The observed text of a failed Runner-busy check (Live R9.23 or manual R9.5, R1.14): each Runner
 * row read at the deadline (and at the check, when that read is later) with what the harness took
 * from it and which part missed, the Job container start with its time and labels, the time from
 * that start to each read, E's run at the deadline, and for a manual view how it was refreshed.
 * `deadline` is absent when the row was seen in time and only the reload failed the check.
 */
export function runnerBusyMissed(o: {
  issue: number;
  start: ContainerStart;
  execution: string;
  firstReadAt: number | undefined;
  lastJudgedAt?: number;
  deadline?: RunnerRead;
  last?: RunnerRead;
  run: ERun;
  deadlineAt: number;
  refresh?: ManualRefresh & { sinceStartMs: number };
  reloaded?: boolean;
  /** The error a busy-check read threw, which counted as not seen. */
  judgeError?: string;
  /** Every busy-check read, in order, with its start, end and the row it judged. */
  judgeReads?: JudgeRead[];
}): string {
  const since = (at: number | undefined) => (at === undefined ? 'never' : `+${seconds(at - o.start.at)}`);
  const parts: string[] = [o.reloaded ? `the busy row was seen but the Runner view's document was reloaded` : 'not shown'];
  if (o.judgeError !== undefined) parts.push(`a busy-check read failed: ${o.judgeError}`);
  if (o.refresh) parts.push(`refreshed by ${o.refresh.method} at +${seconds(o.refresh.sinceStartMs)} after the Job start`);
  if (o.deadline) parts.push(`Runner view at the deadline: ${describeRunnerRead(o.deadline, o.issue)}`);
  if (o.last && (!o.deadline || o.last.at !== o.deadline.at))
    parts.push(`Runner view at the check: ${describeRunnerRead(o.last, o.issue)}`);
  parts.push(
    `Job container ${o.start.name || '(unnamed)'} started at ${new Date(o.start.at).toISOString()}; ${describeStartLabels(o.start.labels, o.execution, o.issue)}`,
  );
  const reads = [`first read ${since(o.firstReadAt)}`];
  if (o.lastJudgedAt !== undefined) reads.push(`last judged read ${since(o.lastJudgedAt)}`);
  if (o.deadline) reads.push(`deadline read ${since(o.deadline.at)}`);
  if (o.last) reads.push(`check read ${since(o.last.at)}`);
  parts.push(`Runner view reads after the Job start: ${reads.join(', ')}`);
  if (o.judgeReads) parts.push(`busy-check reads: ${describeJudgeReads(o.judgeReads, o.start.at, 'the Job start')}`);
  parts.push(`E's run: ${describeERun(o.run, o.deadlineAt)}`);
  return parts.join('; ');
}

/**
 * The observed text when fixture E's Issue element did not appear in the Runner view while a
 * Runner was busy with it (Proposal R9.2, R9.5, R1.14): how long the check waited, the view's
 * update marker before and after (and, for a manual view, how it was refreshed), each distinct
 * Runner row with whether it holds E's link, E's title and `#n`, whether any row holds E's link
 * or title, and E's run. Each part is bounded like `runnerBusyMissed`.
 */
export function runnerIssueMissing(o: {
  issue: number;
  title: string;
  url: string;
  read: RunnerRead;
  marker: string;
  markerAfter: string;
  refresh?: ManualRefresh;
  waitedMs: number;
  boundMs: number;
  run: ERun;
}): string {
  // Collapsed and case-insensitive, as the Issue selector engine compares titles.
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const title = norm(o.title);
  const hasTitle = (r: RunnerRow) => title !== '' && norm(r.text).includes(title);
  const yes = (b: boolean | undefined) => (b === undefined ? 'unknown' : b ? 'yes' : 'no');
  const parts = [
    `not found within ${seconds(o.waitedMs)} (bound ${seconds(o.boundMs)})`,
    `Runner view update marker: ${o.marker} (after the wait: ${o.markerAfter})`,
  ];
  if (o.refresh) parts.push(`refreshed by ${o.refresh.method} at +${seconds(o.refresh.atMs)} after E was created`);
  const rows = o.read.rows;
  if (rows === undefined) parts.push(`Runner rows could not be read (${o.read.error ?? 'unknown error'})`);
  else if (!rows.length)
    parts.push(
      `no Runner row (0 elements matched ${RUNNER_ROW}); view text: ${o.read.excerpt === undefined ? '(none)' : `"${o.read.excerpt}"`}`,
    );
  else {
    // Nested elements repeat their parent's text: each text and link flag is listed once.
    const unique = rows.filter((r, i, all) => all.findIndex((x) => x.text === r.text && x.link === r.link) === i);
    const items = unique.slice(0, RUNNER_ROWS_MAX).map((r, i) => {
      const text = r.text.length > 300 ? `${r.text.slice(0, 300)}…` : r.text;
      return `[${i + 1}] "${text}" (E's link: ${yes(r.link)}, E's title: ${yes(hasTitle(r))}, #${o.issue}: ${yes(issueRef(o.issue).test(r.text))})`;
    });
    const more = unique.length > RUNNER_ROWS_MAX ? ` … and ${unique.length - RUNNER_ROWS_MAX} more` : '';
    parts.push(`Runner rows: ${rows.length} element(s), ${unique.length} distinct: ${items.join(' ')}${more}`);
  }
  // Without link flags (a read given no URL) a row's link is unknown, not absent.
  let link: string;
  if (rows === undefined) link = 'unknown';
  else if (rows.some((r) => r.link)) link = 'yes';
  else link = rows.some((r) => r.link === undefined) ? 'unknown' : 'no';
  const titled = rows === undefined ? 'unknown' : yes(rows.some(hasTitle));
  parts.push(`a row with E's link (${o.url}): ${link}; a row with E's title "${o.title}": ${titled}`);
  parts.push(`E's run: ${describeERun(o.run, o.read.at)}`);
  return parts.join('; ');
}

/**
 * Each judge read as `+a–+b s after <startLabel>`, timed from `startAt`, with the row it judged
 * and its verdict. At most `RUNNER_ROWS_MAX` are listed: the latest ones, which are nearest the
 * deadline, with the count of earlier reads left out.
 */
function describeJudgeReads(reads: JudgeRead[], startAt: number, startLabel: string): string {
  if (!reads.length) return 'none';
  const at = (t: number) => `${t - startAt >= 0 ? '+' : '-'}${(Math.abs(t - startAt) / 1000).toFixed(1)}`;
  const shown = reads.slice(-RUNNER_ROWS_MAX);
  const skipped = reads.length - shown.length;
  const items = shown.map((r, i) => {
    const when = `${at(r.startedAt)}–${at(r.endedAt)} s after ${startLabel}`;
    let verdict: string;
    if (r.error !== undefined) verdict = `failed: ${r.error}`;
    else if (r.matched) verdict = 'matched';
    else verdict = `misses: ${r.misses.join(', ')}`;
    const row = r.row === undefined ? '' : ` "${r.row.length > 300 ? `${r.row.slice(0, 300)}…` : r.row}"`;
    return `[${skipped + i + 1}] ${when}${row} (${verdict})`;
  });
  const earlier = skipped ? `${skipped} earlier read(s) not listed … ` : '';
  return `${reads.length} read(s): ${earlier}${items.join(' ')}`;
}

// ---- The Runner back to idle after the Job ended (R9.23, R9.5) ----------------

/**
 * The Runner that ran fixture E, as the back-to-idle check looks for it: GitHub's full
 * `runner_name`, and the `claude-<n>` slot that name ends with, which the Dashboard may show in
 * its place.
 */
export interface IdleRunner {
  full: string;
  slot?: string;
}

/** The Runner a GitHub `runner_name` names, with its slot when the name ends with one. */
export function idleRunnerOf(full: string): IdleRunner {
  const slot = runnerSlot(full);
  return slot ? { full, slot } : { full };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * How `text` names the Runner: `'full'` when it holds the full name, `'slot'` when it holds the
 * slot as a token of its own (not preceded by a word character, `-` or `.`, not followed by a
 * word character or `-`, so `claude-3` never names `claude-30`), otherwise undefined.
 */
export function namesRunner(text: string, runner: IdleRunner): 'full' | 'slot' | undefined {
  if (runner.full && text.includes(runner.full)) return 'full';
  if (runner.slot && new RegExp(`(?<![\\w.-])${escapeRe(runner.slot)}(?![\\w-])`).test(text)) return 'slot';
  return undefined;
}

/** The distinct state words (idle, busy, offline) a text holds, lowercased, in order of first appearance. */
export function stateWords(text: string): string[] {
  return [...new Set((text.match(new RegExp(STATE_WORD.source, 'gi')) ?? []).map((w) => w.toLowerCase()))];
}

/** The back-to-idle verdict on one read: the row judged (-1 when none), how it named the Runner, and what missed. */
export interface IdleVerdict {
  index: number;
  matched: boolean;
  misses: string[];
  by: 'full' | 'slot' | undefined;
}

/**
 * The back-to-idle check on one read of the Runner rows. The candidates are the rows that name
 * the Runner and hold exactly one distinct state word: a wider element spanning Runners in
 * different states, or a timeline or legend with no state word or all of them, is never judged.
 * Rows naming the full name are preferred; only when none does are the rows naming the slot
 * used. The judged row is the last candidate in document order, like `judgedRunnerRow`; it
 * passes when it reads idle and holds no `#n`.
 */
export function idleRow(rows: RunnerRow[], runner: IdleRunner, n: number): IdleVerdict {
  const named = rows.map((r, i) => ({ i, by: namesRunner(r.text, runner), states: stateWords(r.text) }));
  const candidates = named.filter((x) => x.by !== undefined && x.states.length === 1);
  const full = candidates.filter((x) => x.by === 'full');
  const pick = (full.length ? full : candidates).at(-1);
  if (!pick) {
    const slot = runner.slot ? ` (or slot ${runner.slot})` : '';
    return {
      index: -1,
      matched: false,
      misses: [`no row names Runner ${runner.full}${slot} with one state word`],
      by: undefined,
    };
  }
  const misses: string[] = [];
  const state = pick.states[0] as string;
  if (state !== 'idle') misses.push(`state ${state}, not idle`);
  if (issueRef(n).test((rows[pick.i] as RunnerRow).text)) misses.push(`holds #${n}`);
  return { index: pick.i, matched: misses.length === 0, misses, by: pick.by };
}

/** One back-to-idle read: a `JudgeRead`, with how the judged row named the Runner. */
export interface IdleRead extends JudgeRead {
  by?: 'full' | 'slot';
}

/** Reads the Runner rows once with `read` and judges them with `idleRow`, recording the read's start and end. Never throws. */
export async function judgeIdleRows(
  read: () => Promise<RunnerRow[]>,
  runner: IdleRunner,
  n: number,
  now: () => number,
): Promise<IdleRead> {
  const startedAt = now();
  try {
    const rows = await read();
    const v = idleRow(rows, runner, n);
    return {
      startedAt,
      endedAt: now(),
      ...(v.index < 0 ? {} : { row: (rows[v.index] as RunnerRow).text }),
      ...(v.by ? { by: v.by } : {}),
      matched: v.matched,
      misses: v.misses,
    };
  } catch (e) {
    return { startedAt, endedAt: now(), matched: false, misses: [], error: (e as Error).message };
  }
}

/** Where the back-to-idle window starts: E's Job end, the cancel request, or a manual refresh. */
export interface IdleStart {
  at: number;
  from: 'job end' | 'cancel' | 'refresh';
}

/** The window start: E's Job end when it is known, else the cancel request. */
export function idleStart(jobEndAt: number | undefined, cancelAt: number): IdleStart {
  return jobEndAt === undefined ? { at: cancelAt, from: 'cancel' } : { at: jobEndAt, from: 'job end' };
}

/** When the run `runId`'s self-hosted job completed, in ms since the epoch; undefined when not recorded or unreadable. */
export function jobEndOf(run: ERun, runId: number): number | undefined {
  const at = Date.parse(run.runs.find((r) => r.id === runId)?.job?.completed_at ?? '');
  return Number.isFinite(at) ? at : undefined;
}

/** How a back-to-idle wait ended: `ms` from the start used to the matching read (undefined when none matched). */
export interface IdleWait {
  ms?: number;
  start: IdleStart;
  deadlineAt: number;
  waitedMs: number;
}

/**
 * Judges the Runner rows for the Runner back to idle at least once and then every `everyMs`,
 * recording every read in `reads`. The window is `windowMs` from `cancelAt` (labelled `from`,
 * the cancel by default). The first time it passes unmatched, `jobEnd` is asked once: when E's
 * Job end is known, the window is timed from it instead and the wait goes on while that is still
 * ahead. A Job end is never later than the moment it is read, so the whole wait is bounded by
 * `cancelAt + 2 × windowMs` plus one read. Without `jobEnd` the window stays fixed. The clock and
 * sleep are injected so the window can be tested without real waiting.
 */
export async function idleWithin(o: {
  read: () => Promise<RunnerRow[]>;
  runner: IdleRunner;
  n: number;
  cancelAt: number;
  from?: IdleStart['from'];
  windowMs: number;
  everyMs: number;
  reads: IdleRead[];
  jobEnd?: () => Promise<number | undefined>;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<IdleWait> {
  let start: IdleStart = { at: o.cancelAt, from: o.from ?? 'cancel' };
  let asked = o.jobEnd === undefined;
  const ended = (ms?: number): IdleWait => ({
    ...(ms === undefined ? {} : { ms }),
    start,
    deadlineAt: start.at + o.windowMs,
    waitedMs: o.now() - start.at,
  });
  for (;;) {
    const r = await judgeIdleRows(o.read, o.runner, o.n, o.now);
    o.reads.push(r);
    if (r.matched) return ended(r.endedAt - start.at);
    if (o.now() > start.at + o.windowMs) {
      if (asked) return ended();
      asked = true;
      const end = await (o.jobEnd as () => Promise<number | undefined>)();
      if (end === undefined) return ended();
      start = idleStart(end, o.cancelAt);
      if (o.now() > start.at + o.windowMs) return ended();
    }
    await o.sleep(o.everyMs);
  }
}

/** One Runner read as the back-to-idle check lists it: each row's state words, Issue refs and how it names the Runner. */
function describeIdleRows(read: RunnerRead, runner: IdleRunner, n: number): string {
  const v = read.rows ? idleRow(read.rows, runner, n) : undefined;
  return describeRows(read, {
    judgedText: read.rows && v && v.index >= 0 ? (read.rows[v.index] as RunnerRow).text : undefined,
    noRow: v && v.index < 0 ? (v.misses[0] as string) : '',
    reading: (row) => {
      const states = stateWords(row.text);
      const refs = [...new Set(row.text.match(/#\d+\b/g) ?? [])];
      return {
        stated: states.length > 0,
        note: `state ${states.join('/') || 'none'}, Issue ${refs.join(' ') || 'none'}, names the Runner: ${namesRunner(row.text, runner) ?? 'no'}`,
      };
    },
  });
}

/**
 * The observed text of a failed back-to-idle check (Live R9.23 or manual R9.5, R1.14): the
 * Runner's full name and slot and the form a read matched, the busy row the busy check matched
 * (evidence of the form the Dashboard uses), the window with its length and start (E's Job end,
 * the cancel or the refresh) and how long the check waited, each judge read with its start, end,
 * judged row and verdict, the rows of the last read with the judged one marked, E's Job end and
 * run, and for a manual view how and when it was refreshed. Rows and reads are capped at
 * `RUNNER_ROWS_MAX`.
 */
export function runnerIdleMissed(o: {
  issue: number;
  runner: IdleRunner;
  busyRow: string | undefined;
  wait: IdleWait;
  windowMs: number;
  cancelAt: number;
  reads: IdleRead[];
  last: RunnerRead;
  runId: number;
  run: ERun;
  runReadAt: number;
  refresh?: { method: ManualRefresh['method']; at: number; start: IdleStart };
  reloaded?: boolean;
}): string {
  const iso = (t: number) => new Date(t).toISOString();
  const parts: string[] = [
    o.reloaded ? `the idle row was seen but the Runner view's document was reloaded` : 'not seen idle',
  ];
  const by = o.reads.findLast((r) => r.by)?.by;
  parts.push(
    `Runner ${o.runner.full} (slot ${o.runner.slot ?? 'none'}); ${by ? `the last judged row named it by its ${by === 'full' ? 'full name' : 'slot'}` : 'no read found a row naming it with one state word'}`,
  );
  parts.push(`the busy check's row: ${o.busyRow === undefined ? 'none recorded' : `"${o.busyRow}"`}`);
  if (o.refresh)
    parts.push(
      `refreshed by ${o.refresh.method} at ${iso(o.refresh.at)}, ${seconds(o.refresh.at - o.refresh.start.at)} after the ${o.refresh.start.from} at ${iso(o.refresh.start.at)}`,
    );
  parts.push(
    `window ${seconds(o.windowMs)} from the ${o.wait.start.from} at ${iso(o.wait.start.at)}; cancel requested at ${iso(o.cancelAt)}; waited ${seconds(o.wait.waitedMs)} from the ${o.wait.start.from}`,
  );
  parts.push(`idle-check reads: ${describeJudgeReads(o.reads, o.wait.start.at, `the ${o.wait.start.from}`)}`);
  parts.push(`Runner view at the check: ${describeIdleRows(o.last, o.runner, o.issue)}`);
  const end = jobEndOf(o.run, o.runId);
  parts.push(
    `E's Job end (run ${o.runId}): ${end === undefined ? `not recorded by ${iso(o.runReadAt)}` : `job completed_at ${iso(end)}`}`,
  );
  parts.push(`E's run: ${describeERun(o.run, o.wait.deadlineAt)}`);
  return parts.join('; ');
}

// ---- Quiet sandboxes -----------------------------------------------------------

export const STAGE_LABELS = ['request', 'scope', 'shaped', 'delivered'] as const;
export const NIBFIN_LABELS = [...STAGE_LABELS, 'pause', 'pending'] as const;

export interface IssueState {
  number: number;
  title: string;
  labels: string[];
}

export interface QuietInput {
  /** Images of running containers (`podman ps`). */
  containers: { image: string; name: string }[];
  /** Open Issues per sandbox. */
  issues: { repo: string; issues: IssueState[] }[];
  /** Open pull requests of the execution sandbox. */
  pulls: number[];
  /** Queued or in-progress workflow runs of the execution sandbox. */
  runs: { id: number; name: string; status: string }[];
  /** Exact titles of this Issue's fixtures. */
  fixtures: string[];
}

/** What could start a local agent Job outside the fixtures; empty means quiet. */
export function quietProblems(input: QuietInput): string[] {
  const out: string[] = [];
  for (const c of input.containers)
    if (c.image.startsWith(NIBFIN_IMAGE)) out.push(`Nibfin container ${c.name} is running`);
  for (const { repo, issues } of input.issues) {
    for (const i of issues) {
      if (input.fixtures.includes(i.title)) continue;
      const staged = i.labels.includes('scope') || i.labels.includes('request');
      const held = i.labels.includes('pause') || i.labels.includes('pending');
      if (staged && !held)
        out.push(
          `${repo}#${i.number} is open with ${i.labels.filter((l) => l === 'scope' || l === 'request').join('+')} and neither pause nor pending`,
        );
    }
  }
  for (const p of input.pulls) out.push(`pull request #${p} is open`);
  for (const r of input.runs) out.push(`workflow run ${r.id} (${r.name}) is ${r.status}`);
  return out;
}

// ---- Fixtures ------------------------------------------------------------------

export type FixtureKey = 'A' | 'B' | 'C' | 'D' | 'F' | 'N' | 'P' | 'E';

export interface FixtureSpec {
  key: FixtureKey;
  repo: 'execution' | 'peer';
  labels: string[];
  closed?: boolean;
  blockedBy: FixtureKey[];
}

export const fixtureTitle = (key: FixtureKey) => `[e2e #298] Dashboard fixture ${key}`;

/** The fixtures `ensureFixtures` creates; E is created only by `dashboard-updates`. */
export const FIXTURES: FixtureSpec[] = [
  { key: 'A', repo: 'execution', labels: ['scope', 'pause'], blockedBy: [] },
  { key: 'C', repo: 'execution', labels: ['delivered'], closed: true, blockedBy: [] },
  { key: 'P', repo: 'peer', labels: ['scope', 'pause'], blockedBy: [] },
  { key: 'B', repo: 'execution', labels: ['scope', 'shaped', 'pause'], blockedBy: ['A', 'C', 'P'] },
  { key: 'D', repo: 'execution', labels: ['scope', 'pending'], blockedBy: [] },
  { key: 'F', repo: 'execution', labels: ['scope', 'pause'], blockedBy: ['A'] },
  { key: 'N', repo: 'execution', labels: ['pause'], blockedBy: [] },
];

export const FIXTURE_E: FixtureSpec = { key: 'E', repo: 'execution', labels: ['scope'], blockedBy: [] };

export const ALL_FIXTURE_TITLES = [...FIXTURES, FIXTURE_E].map((f) => fixtureTitle(f.key));

/** Nibfin labels that differ from the spec; other labels are ignored. Empty means it matches. */
export function labelMismatch(spec: FixtureSpec, labels: string[]): string | undefined {
  const have = labels.filter((l) => (NIBFIN_LABELS as readonly string[]).includes(l)).sort();
  const want = [...spec.labels].sort();
  return have.join(',') === want.join(',')
    ? undefined
    : `has Nibfin labels [${have.join(', ')}], expected [${want.join(', ')}]`;
}

/** Stage of an open Issue by labels only (Proposal R9.2). */
export function stageOf(labels: string[]): 'Shape' | 'Deliver' | 'Done' | undefined {
  if (labels.includes('delivered')) return 'Done';
  if (labels.includes('scope') && labels.includes('shaped')) return 'Deliver';
  if (labels.includes('scope')) return 'Shape';
  return undefined;
}

// ---- Command schema -------------------------------------------------------------

export interface SchemaInput {
  name: string;
  required: boolean;
  values: string[];
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Reads the inputs with a non-empty `param` per command from a `/api/commands`
 * response. Tolerates a top-level array or an object holding one.
 */
export function commandInputs(json: unknown): Map<string, SchemaInput[]> {
  const list = Array.isArray(json)
    ? json
    : ((Object.values((json ?? {}) as Record<string, unknown>).find((v) => Array.isArray(v)) as
        unknown[] | undefined) ?? []);
  const out = new Map<string, SchemaInput[]>();
  for (const raw of list) {
    const c = raw as Record<string, unknown>;
    const name = String(c.name ?? c.path ?? c.command ?? '').trim();
    if (!name) continue;
    const inputs: SchemaInput[] = [];
    for (const f of [...asArray(c.flags), ...asArray(c.args), ...asArray(c.arguments), ...asArray(c.positionals)]) {
      const i = f as Record<string, unknown>;
      if (typeof i.param !== 'string' || i.param === '') continue;
      const values = asArray(i.values ?? i.enum ?? i.choices ?? i.allowed).map(String);
      inputs.push({ name: String(i.name ?? i.param), required: i.required === true, values });
    }
    out.set(name.replace(/^gh\s+nibfin\s+/, ''), inputs);
  }
  return out;
}

/** One HTTP response from the Dashboard API. */
export interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/** The session value from the proof exchange's response: a JSON field or a header. */
export function sessionFrom(reply: Reply): string | undefined {
  const header = reply.headers['x-nibfin-session'];
  if (typeof header === 'string' && header) return header;
  try {
    const j = JSON.parse(reply.body) as Record<string, unknown>;
    for (const [k, v] of Object.entries(j)) if (/session|token/i.test(k) && typeof v === 'string' && v) return v;
  } catch {
    // not JSON
  }
  return undefined;
}

/**
 * The command inputs from a `GET /api/commands` reply (Proposal R9.13, R5.23). Fails on a
 * status that is not 2xx, a body that is not JSON, or a response with no commands.
 */
export function commandSchemaFrom(reply: { status: number; body: string }): Map<string, SchemaInput[]> {
  const expected = 'GET /api/commands to return the command schema';
  if (reply.status < 200 || reply.status >= 300)
    fail('R9.13 (R5.23)', expected, `HTTP ${reply.status}: ${reply.body.slice(0, 200)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch (error) {
    fail('R9.13 (R5.23)', expected, `a body that is not JSON (${(error as Error).message})`);
  }
  const schema = commandInputs(parsed);
  if (!schema.size) fail('R9.13 (R5.23)', expected, 'no commands in the response');
  return schema;
}

export const normalizeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface FormField {
  role: string;
  name: string;
  required?: boolean;
  options?: string[];
}

/** A visible required mark in a field's accessible name, such as "provider <provider> (required)". */
export const REQUIRED_MARK = /\(\s*required\s*\)/i;

export const hasRequiredMark = (name: string) => REQUIRED_MARK.test(name);

/** The name with its required mark removed, so the mark plays no part in matching names. */
export const withoutRequiredMark = (name: string) => name.replace(REQUIRED_MARK, ' ').trim();

/**
 * Differences between a dialog's fields and the command's schema inputs (Proposal R9.13).
 * A field counts as marked required when its element has `required` or `aria-required`,
 * or when its name shows a required mark such as "(required)". Fields are matched to
 * inputs by name without that mark; messages name the field as the dialog shows it.
 */
export function fieldProblems(command: string, inputs: SchemaInput[], fields: FormField[]): string[] {
  const out: string[] = [];
  const matches = (input: SchemaInput, f: FormField) => {
    const a = normalizeName(input.name);
    const b = normalizeName(withoutRequiredMark(f.name));
    return a !== '' && b !== '' && (a === b || b.includes(a) || a.includes(b));
  };
  for (const input of inputs) {
    const f = fields.find((x) => matches(input, x));
    if (!f) {
      out.push(`${command}: no field for input ${input.name}`);
      continue;
    }
    const required = hasRequiredMark(f.name) ? true : f.required;
    if (input.required && required === false) out.push(`${command}: field ${f.name} is not marked required`);
    if (!input.required && required === true)
      out.push(`${command}: field ${f.name} is marked required, the schema says optional`);
    if (input.values.length && !f.options)
      out.push(`${command}: field ${f.name} offers no choice of ${input.values.join(', ')}`);
    if (input.values.length && f.options) {
      const opts = f.options.map(normalizeName);
      for (const v of input.values)
        if (!opts.some((o) => o.includes(normalizeName(v))))
          out.push(`${command}: field ${f.name} does not offer ${v}`);
    }
  }
  for (const f of fields)
    if (!inputs.some((i) => matches(i, f))) out.push(`${command}: field ${f.name} is not in the parameter schema`);
  return out;
}

const FIELD_ROLES = ['textbox', 'combobox', 'checkbox', 'spinbutton', 'switch', 'radiogroup', 'listbox', 'searchbox'];

/**
 * Form fields from a Playwright aria snapshot (`- textbox "Repository"`), with the
 * `option` and `radio` lines nested under a field as its options. The required flag
 * is not in a snapshot; the caller reads it from the element.
 */
export function fieldsFromAriaSnapshot(snapshot: string): FormField[] {
  const out: FormField[] = [];
  let current: { field: FormField; indent: number } | undefined;
  for (const line of snapshot.split('\n')) {
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    const m = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?/.exec(line);
    if (!m) continue;
    const role = m[1] as string;
    if (current && indent > current.indent && (role === 'option' || role === 'radio') && m[2] !== undefined) {
      (current.field.options ??= []).push(m[2]);
      continue;
    }
    if (current && indent <= current.indent) current = undefined;
    if (!FIELD_ROLES.includes(role) || m[2] === undefined) continue;
    const field: FormField = { role, name: m[2] };
    out.push(field);
    current = { field, indent };
  }
  return out;
}

// ---- Buttons --------------------------------------------------------------------

/**
 * The accessible names of the `button` lines in a `Locator.ariaSnapshot()`, in order.
 * Trailing `[attr]` parts are ignored; a button line without a name reads `(unnamed)`.
 */
export function buttonNamesFromAriaSnapshot(snapshot: string): string[] {
  return buttonsFromAriaSnapshot(snapshot).map((b) => b.name);
}

/** A button read from an aria snapshot: its accessible name and whether the snapshot marks it disabled. */
export interface SnapshotButton {
  name: string;
  disabled: boolean;
}

/**
 * The `button` lines in a `Locator.ariaSnapshot()`, in order, each with its accessible name
 * (`(unnamed)` when it has none) and whether its trailing `[attr]` parts include `disabled`.
 */
export function buttonsFromAriaSnapshot(snapshot: string): SnapshotButton[] {
  const out: SnapshotButton[] = [];
  for (const line of snapshot.split('\n')) {
    const m = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?((?:\s*\[[^\]]*\])*)/.exec(line);
    if (m?.[1] !== 'button') continue;
    const attrs = [...(m[3] ?? '').matchAll(/\[([^\]=]*)/g)].map((a) => (a[1] ?? '').trim());
    out.push({ name: m[2] ?? '(unnamed)', disabled: attrs.includes('disabled') });
  }
  return out;
}

const SHOWN_MAX = 15;
const SHOWN_NAME_MAX = 40;

/**
 * The failure when no button matching `name` appears in `where`: the fixed
 * `<rule>: expected a <name> button in <where>; observed none` prefix, then the buttons
 * shown (whitespace-collapsed, each trimmed to 40 characters, at most 15), "no buttons
 * shown" for an empty list, or "the buttons shown could not be read" when `shown` is undefined.
 * With `view` (a repo-view lookup), the repository the view shows as open and whether it is
 * marked as not using Nibfin come before the buttons, so a view still on another repository
 * can be told apart from one that misreads the requested repository.
 */
export function missingButtonMessage(
  rule: string,
  name: RegExp,
  where: string,
  shown: string[] | undefined,
  view?: RepoViewState,
): string {
  const state = view ? `${repoViewState(view)}; ` : '';
  return `${rule}: expected a ${name} button in ${where}; observed none; ${state}${shownButtons(shown)}`;
}

/** What the repo view showed when one of its buttons was missing. */
export interface RepoViewState {
  /** The repository the view shows as open, as shown; undefined when none could be read. */
  open?: string;
  /** The view's phrase marking that repository as not using Nibfin, as shown. */
  notInNibfin?: string;
}

/** The repository the repo view shows as open, as a failure states it. */
function openRepoState(open: string | undefined): string {
  return open === undefined ? 'no open repository could be read' : `the view shows ${open} as the open repository`;
}

function repoViewState(view: RepoViewState): string {
  const open = openRepoState(view.open);
  const marker =
    view.notInNibfin === undefined
      ? ', with no not-using-Nibfin marker'
      : `, marked as not using Nibfin ("${view.notInNibfin}")`;
  return open + marker;
}

/**
 * The repository a collapsed repo picker names as open: `Repository` (capitalised, so the
 * "Repositories using Nibfin" heading and lowercase help text do not match), optional
 * whitespace, then `[HOST/]OWNER/REPO`. The Dashboard renders the label and the name as two
 * adjacent spans, so the page text may have no space between them. Returns the name as shown.
 */
export function openRepoFromText(text: string): string | undefined {
  return /\bRepository\s*((?:[\w.-]+\/)?[\w.-]+\/[\w.-]+)/.exec(text)?.[1];
}

/** Whether a shown repository name is `requested`, ignoring case and an optional `HOST/` prefix. */
export function sameRepo(shown: string, requested: string): boolean {
  const s = shown.toLowerCase();
  const r = requested.toLowerCase();
  if (s === r) return true;
  return s.endsWith(`/${r}`) && /^[\w.-]+\/$/.test(s.slice(0, s.length - r.length));
}

const NOT_IN_NIBFIN = /\b(not in Nibfin|does not use Nibfin|no Nibfin workflows)\b/i;

/** The first phrase in `texts` marking a repository as not using Nibfin, quoted as shown. */
export function notInNibfinMarker(texts: string[]): string | undefined {
  for (const t of texts) {
    const m = NOT_IN_NIBFIN.exec(t.replace(/\s+/g, ' '));
    if (m) return m[1];
  }
  return undefined;
}

/** Names quoted for a reason: whitespace-collapsed, each trimmed to 40 characters, at most 15, then "… and N more". */
function quotedNames(names: string[]): string {
  const trim = (s: string) => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > SHOWN_NAME_MAX ? `${t.slice(0, SHOWN_NAME_MAX - 1)}…` : t;
  };
  const listed = names
    .slice(0, SHOWN_MAX)
    .map((s) => `"${trim(s)}"`)
    .join(', ');
  const more = names.length > SHOWN_MAX ? ` … and ${names.length - SHOWN_MAX} more` : '';
  return `${listed}${more}`;
}

// ---- Pause/resume below triage (Proposal R9.19, R9.20) --------------------------

/**
 * Page wording for a view that is still loading or that reports an error. "Failed" counts only
 * as a phrase that reports a failure ("Refresh failed: CODE", "failed to read"), never as a bare
 * word, because the dependency graph's run legend (Succeeded, Failed, Skipped or cancelled,
 * Running) shows it as a label. "Reading" counts only as a section's loading label that ends in
 * an ellipsis, such as "Reading open Issues…".
 */
const STATUS_WORDING =
  /\b(?:no data yet|loading|refreshing|error|cannot|could not|unable|not found)\b|\bfailed(?=\s*:|\s+to\b)|\breading\b[^…]{0,60}?(?:…|\.\.\.)/gi;
const SNIPPET_MAX = 80;

/**
 * Up to `max` short excerpts (whitespace collapsed, about 80 characters each) of `text` around
 * wording for loading or an error, in page order, without overlapping repeats.
 */
export function statusSnippets(text: string, max = 3): string[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  let covered = -1;
  for (const m of flat.matchAll(STATUS_WORDING)) {
    if (out.length >= max) break;
    const at = m.index ?? 0;
    if (at < covered) continue;
    const start = Math.max(0, at - 20);
    const end = Math.min(flat.length, start + SNIPPET_MAX);
    out.push(flat.slice(start, end).trim());
    covered = end;
  }
  return out;
}

/**
 * The loading or error text a view shows: first the texts of its `role=status` and `role=alert`
 * elements (`roles`), then the {@link statusSnippets} of its page text, each whitespace collapsed
 * and trimmed to about 80 characters, without repeats (a snippet inside an earlier text, or
 * holding one, is left out), at most `max`. Undefined when neither could be read.
 */
export function viewStatus(roles: string[] | undefined, text: string | undefined, max = 3): string[] | undefined {
  if (roles === undefined && text === undefined) return undefined;
  const out: string[] = [];
  const clip = (t: string) => {
    const flat = t.replace(/\s+/g, ' ').trim();
    return flat.length > SNIPPET_MAX ? `${flat.slice(0, SNIPPET_MAX - 1)}…` : flat;
  };
  const key = (t: string) => t.replace(/…$/, '').toLowerCase();
  for (const t of [...(roles ?? []).map(clip), ...(text === undefined ? [] : statusSnippets(text, max))]) {
    if (out.length >= max) break;
    const k = key(t);
    if (!k || out.some((o) => key(o).includes(k) || k.includes(key(o)))) continue;
    out.push(t);
  }
  return out;
}

/**
 * What the repo view showed when the expected Issues were not found (see `readRepoShown`):
 * how many distinct Issue links of the repository it showed and the short texts of up to three
 * of them, its visible section headings, the names of the collapsed disclosures it still showed
 * and the texts of its `role=status` and `role=alert` elements; `elements` is how many list items,
 * articles or rows own an Issue link of any repository, when the read counted them.
 */
export interface RepoShown {
  links: number;
  linkTexts: string[];
  headings: string[];
  collapsed: string[];
  status: string[];
  elements?: number;
}

/** A {@link RepoShown} as a failure states it, with how many Issue groups the read opened. */
function repoShownState(repo: string, shown: RepoShown | undefined, groupsOpened: number): string {
  const opened = `opened ${groupsOpened} Issue group(s)`;
  if (shown === undefined) return `the view's Issue links, sections and disclosures could not be read; ${opened}`;
  const links = shown.links
    ? `the view shows ${shown.links} Issue link(s) of ${repo}${shown.linkTexts.length ? ` (${quotedNames(shown.linkTexts)})` : ''}`
    : `the view shows no Issue links of ${repo}`;
  const sections = shown.headings.length ? `sections: ${quotedNames(shown.headings)}` : 'no section headings';
  const collapsed = shown.collapsed.length ? `collapsed: ${quotedNames(shown.collapsed)}` : 'no collapsed disclosures';
  return `${links}; ${sections}; ${collapsed}; ${opened}`;
}

/** How the repo-view read opened an Issue's element (see `openIssue`). */
export interface RepoIssueOpening {
  /** Whether the element was drawn when `openIssue` returned. */
  drawn: boolean;
  /** Whether the element was a collapsed compact row. */
  collapsed: boolean;
  /** Whether opening that row was tried and worked. */
  opened: RowOpening;
  /** How many collapsed Issue groups were clicked open. */
  groupsOpened: number;
}

/** The outcome of the repo view's read of one Issue's element (see {@link repoIssueRead}). */
export type RepoIssueResult = { found: true; note?: string } | { found: false; expected: string; detail: string };

/**
 * Judges the repo view's read of one Issue's own element (Proposal R9.2): `found` says whether the
 * element was present after a wait of up to `waitMs` that opened collapsed Issue groups and the
 * element's collapsed row. When found, the note names what had to be opened (none when nothing was).
 * When missing, the detail names what the view showed instead (R1.14): the open repository, whether
 * the Issue's graph node is drawn and its text (`node` undefined: unreadable), how many Issue elements
 * the view holds, the groups and row opened, and the view's links, sections, collapsed disclosures and
 * status or alert texts (`shown` undefined: unreadable). When none of these reads worked, it says the
 * view could not be read, with the opening facts only.
 */
export function repoIssueRead(x: {
  repo: string;
  issue: { number: number; title: string };
  opening: RepoIssueOpening;
  found: boolean;
  waitMs: number;
  open?: string;
  node?: { drawn: boolean; text: string };
  shown?: RepoShown;
}): RepoIssueResult {
  const { opening } = x;
  const row =
    opening.opened === 'opened'
      ? 'opened its collapsed row'
      : opening.opened === 'click failed'
        ? 'its collapsed row did not open (click failed)'
        : undefined;
  if (x.found) {
    const parts = [
      ...(opening.groupsOpened ? [`opened ${opening.groupsOpened} Issue group(s)`] : []),
      ...(row ? [row] : []),
    ];
    return parts.length
      ? { found: true, note: `R9.2 repo view: #${x.issue.number} (${x.issue.title}): ${parts.join('; ')}` }
      : { found: true };
  }
  const expected = `${x.repo}#${x.issue.number} (${x.issue.title}) in the repo view`;
  const rowState = row ?? (opening.drawn ? 'its element was not a collapsed row' : 'no element to open a row in');
  const head = `not listed within ${x.waitMs / 1000} s`;
  if (x.open === undefined && x.node === undefined && x.shown === undefined)
    return {
      found: false,
      expected,
      detail: `${head}; the repo view could not be read; opened ${opening.groupsOpened} Issue group(s); ${rowState}`,
    };
  const node =
    x.node === undefined
      ? `its graph node (#${x.issue.number} or its title) could not be read`
      : x.node.drawn
        ? `its graph node is drawn: ${quote(x.node.text)}`
        : `no graph node with #${x.issue.number} or its title is drawn`;
  const elements =
    x.shown?.elements === undefined
      ? 'the number of Issue elements could not be read'
      : `the view holds ${x.shown.elements} Issue element(s)`;
  const status = x.shown === undefined
    ? undefined
    : x.shown.status.length
      ? `status: ${quotedNames(x.shown.status)}`
      : 'no status or alert text';
  const detail = [
    head,
    openRepoState(x.open),
    node,
    elements,
    repoShownState(x.repo, x.shown, opening.groupsOpened),
    rowState,
    ...(status ? [status] : []),
  ].join('; ');
  return { found: false, expected, detail };
}

/** What the below-triage check expected: the repository and its open Issues' titles. */
export interface ExpectedIssues {
  repo: string;
  titles: string[];
}

/**
 * The R9.20 failure when none of the repository's open Issues was drawn in the repo view:
 * the titles expected, the wait, the repository the view shows as open and its
 * not-using-Nibfin marker, given `seen` what the view showed instead (see {@link RepoShown})
 * and how many collapsed Issue groups were opened, and any loading or error text.
 */
export function issuesNotDrawnMessage(
  expected: ExpectedIssues,
  waitMs: number,
  view: RepoViewState,
  status: string[] | undefined,
  seen?: { shown: RepoShown | undefined; groupsOpened: number },
): string {
  const text =
    status === undefined
      ? 'the page text could not be read'
      : status.length
        ? `loading or error text: ${status.map((t) => JSON.stringify(t)).join(', ')}`
        : 'no loading or error text';
  return `R9.20: expected the repo view of ${expected.repo} to draw its open Issues (${quotedNames(expected.titles)}) with pause or resume controls; observed none drawn within ${waitMs / 1000} s; ${repoViewState(view)}; ${seen ? `${repoShownState(expected.repo, seen.shown, seen.groupsOpened)}; ` : ''}${text}`;
}

/** One drawn Issue element read for its buttons; `buttons` is undefined when they could not be read. */
export interface IssueRead {
  title: string;
  buttons: SnapshotButton[] | undefined;
}

/** A drawn Issue's buttons as a failure states them: name and disabled or enabled, at most 15. */
function buttonStates(buttons: SnapshotButton[] | undefined): string {
  if (buttons === undefined) return 'buttons could not be read';
  if (!buttons.length) return 'no buttons';
  const listed = buttons
    .slice(0, SHOWN_MAX)
    .map((b) => `${quotedNames([b.name])} (${b.disabled ? 'disabled' : 'enabled'})`)
    .join(', ');
  const more = buttons.length > SHOWN_MAX ? ` … and ${buttons.length - SHOWN_MAX} more` : '';
  return `buttons ${listed}${more}`;
}

/**
 * The R9.20 failure when Issue elements were drawn but none had a pause or resume control:
 * how many of the expected Issues were drawn, each element read with its title and its
 * buttons (name and disabled or enabled), how many drawn elements were left unread and, given
 * `rowsOpened`, how many collapsed Issue rows were opened to show their full items.
 */
export function noToggleMessage(
  expected: ExpectedIssues,
  drawn: number,
  reads: IssueRead[],
  unread: number,
  rowsOpened?: number,
): string {
  const each = reads.map((r) => `${quotedNames([r.title])}: ${buttonStates(r.buttons)}`);
  return `R9.20: expected the repo view of ${expected.repo} to draw its open Issues with pause or resume controls; observed ${drawn} of ${expected.titles.length} Issues drawn, none with a pause or resume control; ${each.join('; ')}; ${unread} drawn element(s) left unread${rowsOpened === undefined ? '' : `; opened ${rowsOpened} Issue row(s)`}`;
}

/** The buttons a scope showed, as a missing-button reason states them. */
export function shownButtons(shown: string[] | undefined): string {
  if (shown === undefined) return 'the buttons shown could not be read';
  if (!shown.length) return 'no buttons shown';
  return `buttons shown: ${quotedNames(shown)}`;
}

// ---- Login relay ----------------------------------------------------------------

/**
 * The control that starts or continues a Dashboard login (Proposal R6.16). Anchored at
 * the start of the name and ending on a word boundary, so "Close", "Cancel",
 * "Cancel login" and "Restart" never match. A start such as "Preview" leads to the
 * dialog's preview, which the {@link CONFIRM} step then confirms (Proposal R9.21).
 */
export const LOGIN_START = /^(start|log ?in|continue|next|preview|confirm)\b/i;

/**
 * A dialog's confirm control after its preview (Proposal R9.21), such as "Apply".
 * Anchored at the start of the name and ending on a word boundary.
 */
export const CONFIRM = /^(confirm|apply|run|yes|proceed)\b/i;

/** Dialog text that reports an existing login; it needs the word "already", so "not logged in" does not match. */
export const ALREADY_LOGGED_IN = /\balready\s+(logged|signed)\s+in\b|\balready\s+authenticated\b/i;

/**
 * What the login dialog's provider step did: set to claude, claude already selected so
 * nothing was clicked, no provider field, or the error setting it raised.
 */
export type ProviderStep =
  | { kind: 'set' }
  | { kind: 'already' }
  | { kind: 'absent' }
  | { kind: 'failed'; error: string };

/**
 * What the login dialog's start step did: the control it clicked, no click because the
 * dialog already showed a URL or a code field, or no start control within the wait
 * together with the buttons shown (undefined when they could not be read).
 */
export type StartStep =
  | { kind: 'clicked'; name: string }
  | { kind: 'not-needed'; why: 'url' | 'code field' }
  | { kind: 'none'; waitedMs: number; shown: string[] | undefined };

/**
 * What the login dialog's confirm step did: the {@link CONFIRM} control it clicked; no
 * click because there was no start click, the start control itself confirmed, or the
 * dialog already showed a URL or a code field; or no confirm control within the wait
 * together with the buttons shown (undefined when they could not be read).
 */
export type ConfirmStep =
  | { kind: 'clicked'; name: string }
  | { kind: 'not-needed'; why: 'no start click' | 'start confirmed' | 'url' | 'code field' }
  | { kind: 'none'; waitedMs: number; shown: string[] | undefined };

const CONFIRM_NOT_NEEDED: Record<Extract<ConfirmStep, { kind: 'not-needed' }>['why'], string> = {
  'no start click': 'no start control was clicked',
  'start confirmed': 'the start control confirmed',
  url: 'the dialog showed a URL',
  'code field': 'the dialog showed a code field',
};

const LOGGED_IN_LINE_MAX = 120;
const DIALOG_TEXT_TAIL = 300;

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * The observed part of the R6.16 failure when the login dialog relayed no https URL:
 * how long it waited, the provider, start and confirm steps' outcomes, the line reporting an
 * existing login if the text has one, the dialog's buttons and fields (undefined when
 * they could not be read) and the end of its text. It does not redact; the scenario's
 * failure handling redacts every reason.
 */
export function noRelayedUrlObserved(o: {
  provider: ProviderStep;
  start: StartStep;
  confirm: ConfirmStep;
  waitedMs: number;
  buttons: string[] | undefined;
  fields: FormField[] | undefined;
  text: string;
}): string {
  const parts = [`no https URL after ${seconds(o.waitedMs)}`];
  const p = o.provider;
  parts.push(
    `provider: ${
      p.kind === 'set'
        ? 'set to claude'
        : p.kind === 'already'
          ? 'claude already selected'
          : p.kind === 'absent'
            ? 'no provider field'
            : `could not be set: ${p.error}`
    }`,
  );
  const s = o.start;
  parts.push(
    `start: ${
      s.kind === 'clicked'
        ? `clicked "${s.name}"`
        : s.kind === 'not-needed'
          ? `not needed (the dialog showed ${s.why === 'url' ? 'a URL' : 'a code field'})`
          : `no ${LOGIN_START} control appeared within ${seconds(s.waitedMs)}; ${shownButtons(s.shown)}`
    }`,
  );
  const c = o.confirm;
  parts.push(
    `confirm: ${
      c.kind === 'clicked'
        ? `clicked "${c.name}"`
        : c.kind === 'not-needed'
          ? `not needed (${CONFIRM_NOT_NEEDED[c.why]})`
          : `no ${CONFIRM} control appeared within ${seconds(c.waitedMs)}; ${shownButtons(c.shown)}`
    }`,
  );
  const line = o.text.split('\n').find((l) => ALREADY_LOGGED_IN.test(l));
  if (line !== undefined) {
    const t = line.replace(/\s+/g, ' ').trim();
    const quoted = t.length > LOGGED_IN_LINE_MAX ? `${t.slice(0, LOGGED_IN_LINE_MAX - 1)}…` : t;
    parts.push(`the dialog reports an existing login: "${quoted}"`);
  }
  const listed = <T>(xs: T[] | undefined, show: (x: T[]) => string) =>
    xs === undefined ? 'could not be read' : xs.length ? show(xs) : 'none';
  parts.push(`dialog buttons: ${listed(o.buttons, quotedNames)}`);
  parts.push(`dialog fields: ${listed(o.fields, (fs) => fs.map((f) => `${f.role} "${f.name}"`).join(', '))}`);
  parts.push(`dialog text ends: "${o.text.replace(/\s+/g, ' ').trim().slice(-DIALOG_TEXT_TAIL)}"`);
  return parts.join('; ');
}

// ---- Live data ------------------------------------------------------------------

export const TOKEN_PATTERN = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/;
const HOST_KEY = /^(host|hostname|host_name|machine|machine_name|computer|computer_name|computername)$/i;

/** Walks every value of a JSON document. */
function walk(
  v: unknown,
  visit: (key: string, value: unknown, parentKey: string) => void,
  key = '',
  parentKey = '',
): void {
  visit(key, v, parentKey);
  if (Array.isArray(v)) v.forEach((x) => walk(x, visit, `${key}[]`, parentKey));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, visit, k, key);
}

/** Runner names and host names in one Live message (Proposal R9.11); messages are parsed JSON. */
export function liveLeaks(message: unknown, runnerNames: string[]): string[] {
  const out: string[] = [];
  const text = JSON.stringify(message);
  for (const n of runnerNames) if (n && text.includes(n)) out.push(`Runner name ${n} appears`);
  walk(message, (key, value, parentKey) => {
    const filled =
      typeof value === 'string'
        ? value.trim() !== ''
        : value !== null && value !== undefined && typeof value !== 'object';
    if (HOST_KEY.test(key) && filled) out.push(`key ${key} has a value`);
    if (/^runners?(\[\])?$/i.test(parentKey) && /^(name|runner_name|runnerName)$/.test(key) && filled)
      out.push(`a runner entry has ${key}`);
  });
  return out;
}

export function messageKind(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  const k = o.type ?? o.event ?? o.kind;
  return typeof k === 'string' ? k : undefined;
}

/**
 * Open Issue numbers per repository name in a snapshot. Repositories come only from the snapshot's `repos`
 * entries (the same source as `snapshotRepos`), and each repository's numbers come only from its entry's own
 * `issues` array: entries with no `state` or state `open` count. Objects nested in an Issue, such as
 * cross-repository `blockedBy` entries or `runs`, never bind a repository and never add numbers. When several
 * entries name the same repository, the first one wins; repositories with no entry are absent from the map.
 */
export function snapshotOpenIssues(snapshot: unknown, repos: string[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const { id, entry } of snapshotRepoEntries(snapshot)) {
    const repo = REPO_ID.exec(id)?.[1];
    if (!repo || !repos.includes(repo) || out.has(repo)) continue;
    const nums = new Set<number>();
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      for (const [key, list] of Object.entries(entry)) {
        if (!/^issues$/i.test(key) || !Array.isArray(list)) continue;
        for (const i of list) {
          const o = i as Record<string, unknown>;
          if (typeof o?.number !== 'number') continue;
          if (String(o.state ?? 'open').toLowerCase() === 'open') nums.add(o.number);
        }
      }
    }
    out.set(
      repo,
      [...nums].sort((a, b) => a - b),
    );
  }
  return out;
}

/** A repository id of the form `REPO`, `OWNER/REPO` or `HOST/OWNER/REPO`; group 1 is the repository name. */
const REPO_ID = /^(?:[\w.-]+\/)*([\w.-]+)$/;

/**
 * Each entry under a `repos` key in a snapshot, with its id: for an array, the entry's first string among
 * `repo`, `repository`, `full_name`, `nameWithOwner` and `name`; for an object keyed by repository id, the key.
 */
function snapshotRepoEntries(snapshot: unknown): { id: string; entry: unknown }[] {
  const entries: { id: string; entry: unknown }[] = [];
  walk(snapshot, (key, value) => {
    if (!/^repos$/i.test(key)) return;
    if (Array.isArray(value)) {
      for (const r of value) {
        const o = r as Record<string, unknown>;
        const id = [o?.repo, o?.repository, o?.full_name, o?.nameWithOwner, o?.name].find(
          (x) => typeof x === 'string',
        ) as string | undefined;
        if (id !== undefined) entries.push({ id, entry: r });
      }
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) entries.push({ id: k, entry: v });
    }
  });
  return entries;
}

/**
 * Repository names a snapshot covers: the last path segment of each `repos` entry id or `repos` object key,
 * for ids of the form `REPO`, `OWNER/REPO` or `HOST/OWNER/REPO`. Empty ids, ids with whitespace and ids
 * ending in `/` are ignored.
 */
export function snapshotRepos(snapshot: unknown, candidates: RegExp = REPO_ID): string[] {
  const names = new Set<string>();
  for (const { id } of snapshotRepoEntries(snapshot)) {
    const m = candidates.exec(id);
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].sort();
}

// ---- Deploy triggers ------------------------------------------------------------

/** Indentation-based read of a workflow's `on:` block: the triggers and push's branch filter. */
export function workflowTriggers(yaml: string): { events: string[]; pushBranches?: string[] } {
  const lines = yaml.replace(/\r/g, '').split('\n');
  const idx = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  if (idx < 0) return { events: [] };
  const inline = (lines[idx] as string)
    .replace(/^["']?on["']?\s*:/, '')
    .replace(/#.*$/, '')
    .trim();
  const list = (s: string) =>
    s
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((x) => x.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
  if (inline) return { events: list(inline) };
  const block: string[] = [];
  for (const l of lines.slice(idx + 1)) {
    if (l.trim() === '' || l.trim().startsWith('#')) continue;
    if (!/^\s/.test(l)) break;
    block.push(l);
  }
  const indent = (l: string) => /^\s*/.exec(l)?.[0].length ?? 0;
  const top = Math.min(...block.map(indent));
  const events: string[] = [];
  let pushBranches: string[] | undefined;
  for (let i = 0; i < block.length; i++) {
    const l = block[i] as string;
    if (indent(l) === top) {
      const m = /^\s*-?\s*["']?([\w-]+)["']?\s*:?/.exec(l);
      if (m?.[1]) events.push(m[1]);
      if (m?.[1] !== 'push') continue;
      for (let j = i + 1; j < block.length && indent(block[j] as string) > top; j++) {
        const b = block[j] as string;
        const bm = /^\s*branches\s*:\s*(.*)$/.exec(b);
        if (!bm) continue;
        if ((bm[1] ?? '').trim()) pushBranches = list((bm[1] as string).replace(/#.*$/, '').trim());
        else {
          pushBranches = [];
          for (let k = j + 1; k < block.length && /^\s*-\s+/.test(block[k] as string); k++) {
            pushBranches.push(
              (block[k] as string)
                .replace(/^\s*-\s+/, '')
                .replace(/#.*$/, '')
                .trim()
                .replace(/^["']|["']$/g, ''),
            );
          }
        }
      }
    }
  }
  return { events, pushBranches };
}

/** Problems with a deploy workflow's triggers and runs on main (Proposal R9.48). */
export function deployProblems(
  file: string,
  yaml: string,
  runs: { event: string; head_branch: string; head_sha: string }[],
): string[] {
  const out: string[] = [];
  const t = workflowTriggers(yaml);
  if (!t.events.includes('push'))
    out.push(`${file}: push is not among its triggers (${t.events.join(', ') || 'none'})`);
  else if (t.pushBranches && !t.pushBranches.includes('main'))
    out.push(`${file}: push is limited to branches ${t.pushBranches.join(', ')}, without main`);
  const onMain = runs.filter((r) => r.head_branch === 'main');
  if (!onMain.some((r) => r.event === 'push')) out.push(`${file}: no push run on main`);
  for (const sha of new Set(onMain.map((r) => r.head_sha))) {
    const events = onMain.filter((r) => r.head_sha === sha).map((r) => r.event);
    if (!events.includes('push'))
      out.push(`${file}: main commit ${sha.slice(0, 12)} has only ${[...new Set(events)].join(', ')} runs`);
  }
  return out;
}

// ---- Dates and times ------------------------------------------------------------

const MONTH = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/;
const CLOCK = /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(AM|PM)?\b/i;

/** Date and time texts on a page: texts with a clock time or an English month. */
export function dateTexts(texts: string[]): string[] {
  return texts
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t && t.length < 80 && (CLOCK.test(t) || MONTH.test(t)));
}

/** Seconds after midnight of the first clock time in a text; a clock without seconds counts as :00. */
export function clockSeconds(text: string): number | undefined {
  const m = CLOCK.exec(text);
  if (!m) return undefined;
  let h = Number(m[1]);
  const ampm = m[4]?.toUpperCase();
  if (ampm === 'PM' && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return h * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

/** Minutes after midnight of the first clock time in a text. */
export function clockMinutes(text: string): number | undefined {
  const s = clockSeconds(text);
  return s === undefined ? undefined : Math.floor(s / 60);
}

/** Seconds after midnight of every clock time in a text, in order. */
export function clockValues(text: string): number[] {
  return [...text.matchAll(new RegExp(CLOCK.source, 'gi'))].map((m) => clockSeconds(m[0]) as number);
}

/** Signed difference `to - from` in seconds, taken the short way round the 24 h clock (−12 h to +12 h). */
function clockDiff(from: number, to: number): number {
  const d = (((to - from) % 86_400) + 86_400) % 86_400;
  return d > 43_200 ? d - 86_400 : d;
}

/**
 * How far apart, in seconds, the clock values of two pages may be when each page reads its data
 * from its own Dashboard server: the servers start one after another and each reads on its own,
 * so the same time can show a second or, for texts without seconds, a minute apart.
 */
export const READ_SKEW_SECONDS = 120;

const FULL_MONTH = 'January|February|March|April|June|July|August|September|October|November|December';
const SHORT_MONTH = 'Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec';
const FULL_DAY = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const SHORT_DAY = 'Mon|Tues|Tue|Wed|Thurs|Thu|Fri|Sat|Sun';
const FORMAT_WORD = new RegExp(
  `\\b(?:(May)|(${FULL_MONTH})|(${SHORT_MONTH})|(${FULL_DAY})|(${SHORT_DAY})|(AM|PM|am|pm))\\b`,
  'g',
);

/**
 * The format of a date or time text with its values abstracted: each run of digits becomes {n},
 * an English month name {Month} (full) or {Mon} (abbreviated; May fits both and becomes {May}),
 * an English weekday {Weekday} or {Wkd}, and AM/PM {AP} or {ap} by its case. Everything else,
 * separators, order and any word in another language, stays as it is.
 */
export function dateFormat(text: string): string {
  return text
    .replace(FORMAT_WORD, (_w, may, fullM, shortM, fullD, shortD, ap: string | undefined) =>
      may
        ? '{May}'
        : fullM
          ? '{Month}'
          : shortM
            ? '{Mon}'
            : fullD
              ? '{Weekday}'
              : shortD
                ? '{Wkd}'
                : ap === (ap as string).toUpperCase()
                  ? '{AP}'
                  : '{ap}',
    )
    .replace(/\d+/g, '{n}');
}

/** True when two date texts have the same format once their values are abstracted; May matches either month style. */
export function sameDateFormat(a: string, b: string): boolean {
  const fa = dateFormat(a);
  const fb = dateFormat(b);
  if (fa === fb) return true;
  const fits = (pattern: string, other: string) =>
    new RegExp(
      `^${pattern
        .split('{May}')
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('\\{(?:May|Mon|Month)\\}')}$`,
    ).test(other);
  return (fa.includes('{May}') && fits(fa, fb)) || (fb.includes('{May}') && fits(fb, fa));
}

/**
 * Problems with date texts seen under two locales in one time zone (Proposal R9.7): the texts must
 * pair up one to one, have the same English format, and show the same clock values within
 * READ_SKEW_SECONDS, since each locale's page reads its data from its own server.
 */
export function localeProblems(a: string[], b: string[], names: [string, string] = ['first', 'second']): string[] {
  const out: string[] = [];
  if (!a.length) out.push('no date or time text on the page');
  if (a.length !== b.length) {
    const longer = a.length > b.length ? 0 : 1;
    const i = Math.min(a.length, b.length);
    out.push(
      `${a.length} texts under ${names[0]} vs ${b.length} under ${names[1]}; ` +
        `text ${i} "${(longer ? b : a)[i]}" under ${names[longer]} has no partner`,
    );
  }
  const n = Math.min(a.length, b.length);
  let formatReported = false;
  for (let i = 0; i < n; i++) {
    const x = a[i] as string;
    const y = b[i] as string;
    if (!sameDateFormat(x, y)) {
      if (!formatReported)
        out.push(`text ${i} differs in format: "${x}" under ${names[0]} vs "${y}" under ${names[1]}`);
      formatReported = true;
      continue;
    }
    const xs = clockValues(x);
    const ys = clockValues(y);
    const skew = Math.max(0, ...xs.map((s, k) => (k < ys.length ? Math.abs(clockDiff(s, ys[k] as number)) : 0)));
    if (skew > READ_SKEW_SECONDS)
      out.push(`text ${i} "${x}" vs "${y}" differs in clock value by ${skew} s, beyond ${READ_SKEW_SECONDS} s`);
  }
  for (const t of [...a, ...b]) if (/[^\u0020-\u024f\s·–—→]/.test(t)) out.push(`"${t}" is not in an English format`);
  return out;
}

/** Whether some pair of times shows a zone shift, and the pair that came closest to it. */
export interface TimeShift {
  ok: boolean;
  /** The pair whose shift is closest to the expected one; absent when no pair has a clock time on both sides. */
  closest?: { index: number; a: string; b: string; shiftSeconds: number };
}

/**
 * Whether some pair of times in `b` is `offsetMinutes` (mod 24 h) later than in `a`, within
 * `toleranceSeconds`: the two pages read their data from separate servers, so the clock values
 * may straddle a second, minute or midnight boundary.
 */
export function shiftedBy(
  a: string[],
  b: string[],
  offsetMinutes: number,
  toleranceSeconds = READ_SKEW_SECONDS,
): TimeShift {
  let closest: TimeShift['closest'];
  let best = Infinity;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = clockSeconds(a[i] as string);
    const y = clockSeconds(b[i] as string);
    if (x === undefined || y === undefined) continue;
    const off = Math.abs(clockDiff(offsetMinutes * 60, clockDiff(x, y)));
    if (off < best) {
      best = off;
      closest = { index: i, a: a[i] as string, b: b[i] as string, shiftSeconds: (((y - x) % 86_400) + 86_400) % 86_400 };
    }
  }
  return closest ? { ok: best <= toleranceSeconds, closest } : { ok: false };
}

/** True when the shown clock times bracket the job within a minute (UTC times shown in UTC). */
export function intervalMatches(
  shown: string[],
  startedAt: string,
  completedAt: string,
  toleranceMs = 60_000,
): boolean {
  const minuteOf = (iso: string) => {
    const d = new Date(iso);
    return d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  };
  const near = (shownMin: number, iso: string) => {
    const diff = Math.abs(shownMin - minuteOf(iso));
    return Math.min(diff, 1440 - diff) * 60_000 <= toleranceMs;
  };
  const mins = shown.flatMap((t) =>
    [...t.matchAll(new RegExp(CLOCK.source, 'gi'))].map((m) => clockMinutes(m[0]) as number),
  );
  return mins.some((s) => near(s, startedAt)) && mins.some((e) => near(e, completedAt));
}

/** Why fixture F cannot be the R9.20 target: F must be scope+pause without shaped and Blocked by the open, undelivered, paused A. */
export function pauseResumePreconditions(
  F: IssueState,
  A: IssueState & { id: number; state: string },
  fBlockers: { id: number }[],
): string[] {
  const out: string[] = [];
  if (!(F.labels.includes('scope') && F.labels.includes('pause') && !F.labels.includes('shaped')))
    out.push(`F has [${F.labels.join(', ')}]`);
  if (!fBlockers.some((b) => b.id === A.id)) out.push('F is not Blocked by A');
  if (A.state !== 'open' || A.labels.includes('delivered') || !A.labels.includes('pause'))
    out.push(`A is ${A.state} with [${A.labels.join(', ')}]`);
  return out;
}

/** What an Issue element showed about pause: whether it is rendered, its text and its Pause/Resume controls. */
export interface PauseView {
  present: boolean;
  text: string;
  pauseControls: number;
  resumeControls: number;
}

const PAUSE_MARKER = /\bpaused?\b/gi;

/**
 * How many pause markers (R9.2) an Issue element shows, not counting Pause control labels. The
 * element text includes its button labels, so each Pause control adds one "Pause" word that is
 * not a marker; a "Resume" label never matches.
 */
export function pauseMarkers(v: PauseView): number {
  return Math.max(0, (v.text.match(PAUSE_MARKER)?.length ?? 0) - v.pauseControls);
}

/**
 * Why an Issue element is not ready for a pause to be added and detected, or undefined when it
 * is: it must be listed, offer a Pause or Resume control (R9.19) and show no pause marker yet.
 * A `pending` Issue may offer only Resume (R9.55, R5.51), which is accepted.
 */
export function pausePreconditionProblem(v: PauseView): string | undefined {
  if (!v.present || !v.text.trim()) return 'not listed';
  if (v.pauseControls + v.resumeControls === 0) return 'no Pause or Resume control';
  if (pauseMarkers(v) > 0) return 'already shows a pause marker';
  return undefined;
}

/**
 * Whether an Issue element shows a pause that was not there before (R9.2, R9.19, R5.51): a new
 * Resume control or more pause markers than before. A Resume control the element already had
 * before does not count, and Pause control labels are not markers. A missing or empty element,
 * a Pause control that only disappeared, or other new label names never count.
 */
export function pauseAppeared(before: PauseView, after: PauseView): boolean {
  if (!after.present || !after.text.trim()) return false;
  if (after.resumeControls > before.resumeControls) return true;
  return pauseMarkers(after) > pauseMarkers(before);
}

/** A short, one-line description of a PauseView for a failure message. */
export function describePauseView(v: PauseView): string {
  if (!v.present) return 'not listed';
  const t = v.text.replace(/\s+/g, ' ').trim();
  return `${v.pauseControls} Pause and ${v.resumeControls} Resume control(s), text "${t.length > 200 ? `${t.slice(0, 200)}…` : t}"`;
}

/** One read made to diagnose a failed check: its value, or why it could not be read. */
export type Read<T> = { ok: true; value: T } | { ok: false; error: string };

/** D as `gh nibfin status --json` lists it for a view, or that it is not listed there. */
export type StatusIssueRead = { listed: false } | { listed: true; labels: string[]; pause: boolean; pending: boolean };

/**
 * What was read after a view marked Live missed D's pause within its window (R9.24): D's labels
 * on GitHub, D in `gh nibfin status --json`, D in a new server and page on the same view (a
 * fresh status read), and the Live page's update marker, whether its document was kept, and D
 * there; `before` is that view's read before the edit.
 */
export interface LiveMissReads {
  github: Read<{ labels: string[] }>;
  status: Read<StatusIssueRead>;
  fresh: Read<PauseView>;
  liveMarker: Read<'live' | 'manual'>;
  liveSameDocument: Read<boolean>;
  live: Read<PauseView>;
  before: PauseView;
}

export type LiveMissVerdict = 'unreadable' | 'github-lacks' | 'late-live' | 'read-lacks' | 'live-lost';

const readOf = <T>(r: Read<T>, show: (v: T) => string): string =>
  r.ok ? show(r.value) : `unreadable (${r.error})`;

/**
 * Which stage lost a pause added on GitHub that a Live view did not show in time (R9.24, R1.14),
 * and a text naming that verdict followed by every read it rests on. In order: GitHub's labels
 * unreadable, or without `pause` (run state, not an R9.24 verdict); the Live page showing the
 * pause on its last read (a late update, still a miss of the window); the fresh read unreadable,
 * or without the pause (gh-nibfin's read path); otherwise the fresh read has it and the Live page
 * does not (the Live server's poll, its push or the page's redraw). The status `--json` read is
 * listed as evidence only; it does not decide the verdict.
 */
export function liveMissDiagnosis(r: LiveMissReads): { verdict: LiveMissVerdict; text: string } {
  const pick = (): [LiveMissVerdict, string] => {
    if (!r.github.ok) return ['unreadable', `unreadable: GitHub labels not read (${r.github.error})`];
    if (!r.github.value.labels.includes('pause'))
      return ['github-lacks', 'GitHub had no pause yet (run state, not an R9.24 verdict)'];
    if (r.live.ok && pauseAppeared(r.before, r.live.value))
      return ['late-live', 'the Live page showed the pause only after the window (late update of the Live page)'];
    if (!r.fresh.ok) return ['unreadable', `unreadable: fresh read failed (${r.fresh.error})`];
    if (!pauseAppeared(r.before, r.fresh.value)) return ['read-lacks', "gh-nibfin's read lacks the pause"];
    return [
      'live-lost',
      "a fresh read has the pause but the Live page did not show it (the Live server's poll, its push or the page's redraw)",
    ];
  };
  const [verdict, line] = pick();
  const reads = [
    `GitHub labels: ${readOf(r.github, (v) => `[${v.labels.join(', ')}]`)}`,
    `status --json: ${readOf(r.status, (v) =>
      v.listed ? `labels [${v.labels.join(', ')}], pause ${v.pause}, pending ${v.pending}` : 'D not listed',
    )}`,
    `fresh page: ${readOf(r.fresh, describePauseView)}`,
    `Live page marker: ${readOf(r.liveMarker, String)}`,
    `Live page document: ${readOf(r.liveSameDocument, (same) => (same ? 'kept' : 'reloaded'))}`,
    `Live page last read: ${readOf(r.live, describePauseView)}`,
  ];
  return { verdict, text: `${line} — ${reads.join('; ')}` };
}

/** How long a manual view may take to show a change after each manual refresh (R9.8), and how often it is read. */
export const MANUAL_REFRESH_WAIT_MS = 60_000;
export const MANUAL_REFRESH_POLL_MS = 2_000;
/** Manual refreshes allowed: the first one and one retry with the same method. */
export const MANUAL_REFRESH_ATTEMPTS = 2;
/** The same bounds, as used for a pause made on GitHub. */
export const MANUAL_PAUSE_WAIT_MS = MANUAL_REFRESH_WAIT_MS;
export const MANUAL_PAUSE_POLL_MS = MANUAL_REFRESH_POLL_MS;
export const MANUAL_PAUSE_REFRESHES = MANUAL_REFRESH_ATTEMPTS;

/** One manual refresh: how it was done and when, in ms after the edit. */
export interface ManualRefresh {
  method: 'Refresh control' | 'fresh view';
  atMs: number;
}

/** What a manual refresh-and-read sequence observed. */
export interface ManualReadOutcome<T> {
  seen: boolean;
  refreshes: ManualRefresh[];
  /** What the last read showed. */
  last: T;
  /** From the first refresh to the last read. */
  waitedMs: number;
}

export type ManualPauseOutcome = ManualReadOutcome<PauseView>;

/**
 * Refreshes a manual view and reads it until `seen` holds for a read or `boundMs` passed since
 * that refresh; then refreshes once more, up to `attempts` refreshes in all. Each refresh's read
 * is made at least once, and `last` is `initial` until the first read. The clock and sleep are
 * injected so the sequence can be tested without real waiting.
 */
export async function afterManualRefresh<T>(o: {
  refresh: () => Promise<ManualRefresh['method']>;
  read: () => Promise<T>;
  seen: (v: T) => boolean;
  initial: T;
  since: number;
  boundMs: number;
  everyMs: number;
  attempts: number;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<ManualReadOutcome<T>> {
  const refreshes: ManualRefresh[] = [];
  let last = o.initial;
  let first: number | undefined;
  let lastRead = o.now();
  for (let i = 0; i < Math.max(1, o.attempts); i++) {
    const method = await o.refresh();
    const at = o.now();
    first ??= at;
    refreshes.push({ method, atMs: at - o.since });
    for (;;) {
      last = await o.read();
      lastRead = o.now();
      if (o.seen(last)) return { seen: true, refreshes, last, waitedMs: lastRead - first };
      if (lastRead - at >= o.boundMs) break;
      await o.sleep(o.everyMs);
    }
  }
  return { seen: false, refreshes, last, waitedMs: lastRead - (first ?? lastRead) };
}

/**
 * Refreshes a manual view and reads the Issue element until it shows a pause that was not
 * there `before` (`pauseAppeared`) or `boundMs` passed since that refresh; then refreshes
 * once more, up to `attempts` refreshes in all. Each refresh's read is made at least once.
 */
export function pauseAfterManualRefresh(o: {
  before: PauseView;
  refresh: () => Promise<ManualRefresh['method']>;
  read: () => Promise<PauseView>;
  since: number;
  boundMs: number;
  everyMs: number;
  attempts: number;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<ManualPauseOutcome> {
  const { before, ...rest } = o;
  return afterManualRefresh({
    ...rest,
    seen: (v) => pauseAppeared(before, v),
    initial: { present: false, text: '', pauseControls: 0, resumeControls: 0 },
  });
}

/** The observed text of an R9.8 failure when a manual view never showed the pause after its refreshes. */
export function manualPauseMissed(o: {
  outcome: ManualPauseOutcome;
  before: PauseView;
  boundMs: number;
  marker: string;
  header: string;
}): string {
  const { refreshes, waitedMs, last } = o.outcome;
  const how = refreshes.map((r) => `${r.method} at +${seconds(r.atMs)}`).join(', ');
  const header = quotedHeader(o.header);
  return (
    `not shown after ${refreshes.length} refresh(es): ${how} after the edit; ` +
    `waited ${seconds(waitedMs)} in total (bound ${seconds(o.boundMs)} after each refresh); ` +
    `update marker after the last read: ${o.marker}; header: ${header}; ` +
    `before the edit: ${describePauseView(o.before)}; after the last read: ${describePauseView(last)}`
  );
}

/** A view's header text for a failure message: whitespace-collapsed, quoted, trimmed to 200 characters, or "(none)". */
function quotedHeader(text: string): string {
  const h = text.replace(/\s+/g, ' ').trim();
  return h ? `"${h.length > 200 ? `${h.slice(0, 200)}…` : h}"` : '(none)';
}

/** An Issue a Dashboard view showed: its number and the text it showed for it. */
export interface ShownIssue {
  number: number;
  title: string;
}

/**
 * The observed text of a failure when a view did not list a newly created Issue (R9.24 for a
 * Live view, R9.8 for a manual one, R1.14): the view's update marker at the start and after the
 * last read, its header, the Issues it showed, any manual refreshes and how long the Issue and
 * its Job had existed. `shown` is undefined when the view's Issues could not be read.
 */
export function issueNotListed(o: {
  marker: string;
  markerAfter: string;
  header: string;
  shown: ShownIssue[] | undefined;
  refreshes?: ManualRefresh[];
  waitedMs?: number;
  boundMs?: number;
  sinceCreatedMs: number;
  sinceJobStartMs: number;
}): string {
  const issues = o.shown === undefined ? 'could not be read' : o.shown.length ? numberedNames(o.shown) : 'none';
  const parts = [
    'not listed',
    `update marker: ${o.marker} (after the last read: ${o.markerAfter})`,
    `header: ${quotedHeader(o.header)}`,
    `Issues shown: ${issues}`,
  ];
  if (o.refreshes?.length) {
    const how = o.refreshes.map((r) => `${r.method} at +${seconds(r.atMs)}`).join(', ');
    parts.push(
      `refreshes: ${how} after E was created; waited ${seconds(o.waitedMs ?? 0)} in total (bound ${seconds(o.boundMs ?? 0)} after each refresh)`,
    );
  }
  parts.push(`E created ${seconds(o.sinceCreatedMs)} ago, its Job started ${seconds(o.sinceJobStartMs)} ago`);
  return parts.join('; ');
}

/** Issues quoted for a reason as `#n "title"`, with the trimming rule of `quotedNames`. */
function numberedNames(issues: ShownIssue[]): string {
  const items = issues.slice(0, SHOWN_MAX).map((i) => `#${i.number} ${quotedNames([i.title])}`);
  const more = issues.length > SHOWN_MAX ? ` … and ${issues.length - SHOWN_MAX} more` : '';
  return `${items.join(', ')}${more}`;
}

/** The repo view's three health lights (Proposal R9.4). */
export type LightKey = 'nibfinRun' | 'image' | 'worker';

/** The state a light should show: `neutral` is neither healthy nor a problem (for example no job yet). */
export type LightState = 'good' | 'bad' | 'neutral';

/**
 * What `status --json` says a light should show: the fields read (each as `path=value`) and the
 * state derived from them; or the schema paths the light needs that the schema does not define;
 * or why the document's fields give no state.
 */
export type LightExpectation =
  | { fields: string[]; state: LightState }
  | { missing: string[] }
  | { fields: string[]; unreadable: string };

/**
 * Each light's name in failures, the `status --json` schema fields it is derived from, and the
 * wording that reads as good or bad in its text. The wording follows the Dashboard's labels:
 * Nibfin runs "The latest job succeeded", "The latest job failed", "No job in the last 24 hours",
 * "Unknown"; Image "Latest image", "Not the latest image", "Latest not read", "No local host",
 * "Unknown"; Worker connection "Connected", "Not connected", "Connecting", "Host key refused", and
 * without this host's nibfin-host "The Worker answered", "The Worker did not answer", "No Worker
 * found". Text that matches both is bad, so "Not connected" never reads as connected.
 */
export const LIGHTS: Record<LightKey, { label: string; fields: string[][]; good: RegExp; bad: RegExp }> = {
  nibfinRun: {
    label: 'Nibfin run',
    fields: [['lastJob', 'result'], ['lastJobError']],
    good: /\bsucceeded\b/i,
    bad: /\b(unknown|could not|fail(ed|ing|ure)?|error)\b/i,
  },
  image: {
    label: 'Image',
    fields: [
      ['host', 'nibfinHost', 'image'],
      ['latestImage', 'ref'],
    ],
    good: /\blatest image\b/i,
    bad: /\b(not the latest|no local host|unknown|could not|fail(ed|ing|ure)?|error)\b/i,
  },
  worker: {
    label: 'Worker connection',
    fields: [['host', 'nibfinHost', 'link', 'state']],
    good: /\bconnected\b/i,
    bad: /\b(not connected|disconnected|connecting|refused|did not answer|no worker|unknown|could not|fail(ed|ing|ure)?|error)\b/i,
  },
};

/**
 * Text a light shows while its data is still loading: the Dashboard's "Reading the last job…",
 * "Reading the host…" and "Reading the Worker…". No final label matches it; "Connecting" and
 * "Latest not read" are states of their own.
 */
export const LIGHT_LOADING = /\b(reading|comparing|loading)\b/i;

/** An `op.Error`-shaped value as text: `code: message`, the string itself, or its JSON. */
function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  const e = error as { message?: unknown; code?: unknown };
  return [e.code, e.message].filter((x) => typeof x === 'string' && x).join(': ') || JSON.stringify(error);
}

/** A field read for a failure message: `/a/b="text"`, `/a/b=true`, `/a/b=null` or `/a/b=absent`. */
function fieldRead(path: string[], value: unknown): string {
  return `/${path.join('/')}=${value === undefined ? 'absent' : JSON.stringify(value)}`;
}

/** The value at `path` in a status document, following objects only; undefined when any step is missing. */
function fieldAt(doc: unknown, path: string[]): unknown {
  return path.reduce<unknown>(
    (v, key) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>)[key] : undefined),
    doc,
  );
}

const given = (v: unknown) => v !== undefined && v !== null;

/**
 * Each R9.4 light's expected state, derived from the `status -R --json` fields that gh-nibfin's
 * `schema/status.schema.json` defines (Proposal R5.47), never from guessed key names. `hasField`
 * says whether the schema defines a path; a light whose fields the schema lacks gives `missing`
 * with those paths and nothing is guessed.
 *
 * - Nibfin run (the repository's latest finished job): result `success` is good; another result, or
 *   an error reading it, is bad; no job is neutral.
 * - Image (what this host's nibfin-host runs): no image is bad; without a latest image to compare
 *   with it is neutral; the same reference is good and another one bad.
 * - Worker connection (nibfin-host's link): `connected` is good; any other state, or none, is bad.
 */
export function expectedLights(
  hasField: (path: string[]) => boolean,
  doc: unknown,
): Record<LightKey, LightExpectation> {
  const at = (...path: string[]) => fieldAt(doc, path);
  const derive = (key: LightKey, state: () => LightState | string): LightExpectation => {
    const paths = LIGHTS[key].fields;
    const missing = paths.filter((p) => !hasField(p)).map((p) => `/${p.join('/')}`);
    if (missing.length) return { missing };
    const fields = paths.map((p) => fieldRead(p, fieldAt(doc, p)));
    const s = state();
    return s === 'good' || s === 'bad' || s === 'neutral' ? { fields, state: s } : { fields, unreadable: s };
  };
  return {
    nibfinRun: derive('nibfinRun', () => {
      if (!given(at('lastJob'))) return given(at('lastJobError')) ? 'bad' : 'neutral';
      const result = at('lastJob', 'result');
      if (typeof result !== 'string' || !result) return 'status --json gives a /lastJob without a result';
      return result === 'success' ? 'good' : 'bad';
    }),
    image: derive('image', () => {
      const { ref } = statusImage(doc);
      const latest = at('latestImage', 'ref');
      if (!ref) return 'bad';
      if (typeof latest !== 'string' || !latest) return 'neutral';
      return ref === latest ? 'good' : 'bad';
    }),
    worker: derive('worker', () => (at('host', 'nibfinHost', 'link', 'state') === 'connected' ? 'good' : 'bad')),
  };
}

/**
 * The problem when a light's text does not say the state `status --json` gives (Proposal R9.4),
 * or undefined when it agrees. `text` is the light's text read after its loading wait of
 * `waitedMs`; `schemaPath` names the schema file read. Checked in this order: a light whose
 * fields the schema lacks or whose fields give no state is not judged; text still loading is
 * never judged good or bad; a good state needs good wording and no bad wording; a bad state
 * needs bad wording; a neutral state must not read as good. Every failure names the fields read,
 * the derived state and the light text shown.
 */
export function lightProblem(
  key: LightKey,
  text: string,
  expected: LightExpectation,
  o: { schemaPath: string; waitedMs: number },
): string | undefined {
  const { label, good: goodWording, bad: badWording } = LIGHTS[key];
  if ('missing' in expected)
    return `${label}: ${o.schemaPath} defines no ${expected.missing.join(', ')}; R9.4 cannot be judged for this light`;
  const read = `read ${expected.fields.join(', ')}`;
  const says = `the light says ${quote(text, 160)}`;
  if ('unreadable' in expected) return `${label}: ${expected.unreadable}, not judged; ${read}; ${says}`;
  const derived = `${read} → ${expected.state}`;
  if (LIGHT_LOADING.test(text))
    return `${label}: still loading after ${seconds(o.waitedMs)}, not judged; ${derived}; ${says}`;
  const bad = badWording.test(text);
  const good = goodWording.test(text) && !bad;
  const agrees = expected.state === 'good' ? good : expected.state === 'bad' ? bad : !good;
  return agrees ? undefined : `${label}: ${derived}; ${says}`;
}

/**
 * `lightProblem` for a light whose data may change while the view is read: `before` and `after`
 * come from status reads on both sides of it. The light passes when it agrees with either; otherwise
 * the problem quotes both reads, or only one when they say the same.
 */
export function changingLightProblem(
  key: LightKey,
  text: string,
  { before, after }: { before: LightExpectation; after: LightExpectation },
  o: { schemaPath: string; waitedMs: number },
): string | undefined {
  const first = lightProblem(key, text, before, o);
  const second = lightProblem(key, text, after, o);
  if (first === undefined || second === undefined) return undefined;
  return first === second ? first : `status before the view: ${first}; status after it: ${second}`;
}

/** A finished job as `gh nibfin status -R <repo> --json` lists it for an Issue. */
export interface ListedJob {
  stage: string;
  result: string;
}

/**
 * The finished jobs a `status -R --json` document lists for Issue `number`. `problem` says why the
 * list may lack some: the document does not list the Issue, or the Issue's jobs could not be read.
 */
export function listedJobs(doc: unknown, number: number): { jobs: ListedJob[]; problem?: string } {
  const issues = fieldAt(doc, ['issues']);
  const issue = Array.isArray(issues) ? issues.find((i) => fieldAt(i, ['number']) === number) : undefined;
  if (!issue) {
    const error = fieldAt(doc, ['issuesError']);
    return { jobs: [], problem: `the Issue is not listed${given(error) ? ` (${errorText(error)})` : ''}` };
  }
  const jobs = fieldAt(issue, ['jobs']);
  const error = fieldAt(issue, ['jobsError']);
  return {
    jobs: (Array.isArray(jobs) ? jobs : []).flatMap((j) => {
      const [stage, result] = [fieldAt(j, ['stage']), fieldAt(j, ['result'])];
      return fieldAt(j, ['state']) === 'done' && typeof stage === 'string' && typeof result === 'string'
        ? [{ stage, result }]
        : [];
    }),
    ...(given(error) ? { problem: `its jobs could not be read in full: ${errorText(error)}` } : {}),
  };
}

/** The jobs of `jobs` without a run row of their own in `rows`: each row stands for one job and names its stage and result. */
export function runRowsMissing(jobs: ListedJob[], rows: string[]): ListedJob[] {
  const left = [...rows];
  const names = (text: string, word: string) =>
    new RegExp(`(?<![\\w-])${escapeRe(word)}(?![\\w-])`, 'i').test(text);
  return jobs.filter((j) => {
    const at = left.findIndex((row) => names(row, j.stage) && names(row, j.result));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** How a view header marks its updates (Proposal R9.8). */
export type UpdateMarker = 'live' | 'manual' | 'neither' | 'both';

/** An element that says the view updates automatically: exactly `Live`. */
export const LIVE_MARKER = /^live$/i;
/** The Dashboard's manual and live-off wording, matched exactly. */
export const MANUAL_MARKER = /^(updates on refresh|live updates off)$/i;
/** Earlier manual wording, matched anywhere in an element's text. */
export const MANUAL_WORDING = /manual|refresh manually|not live|paused updates/i;

/**
 * Sorts a header's markers (Proposal R9.8). Each item is the visible text of one element;
 * control text such as `Refresh`, tab names or freshness text is neither marker.
 */
export function classifyUpdateMarker(texts: string[]): UpdateMarker {
  let live = false;
  let manual = false;
  for (const raw of texts) {
    const t = raw.replace(/\s+/g, ' ').trim();
    if (LIVE_MARKER.test(t)) live = true;
    else if (MANUAL_MARKER.test(t) || MANUAL_WORDING.test(t)) manual = true;
  }
  return live ? (manual ? 'both' : 'live') : manual ? 'manual' : 'neither';
}

/** Page wording for a view whose first read has not finished, matched anywhere (Proposal R9.34). */
export const NO_DATA_YET = /\bno data yet\b/i;
/** Header wording while a read is in progress, matched against one element's whole text. */
export const REFRESHING = /^refreshing(…|\.\.\.)?$/i;

/**
 * A view's update marker (Proposal R9.8), or `loading` while the view visibly has not
 * finished its first read: no marker, and the page says "No data yet" or a header element
 * says only "Refreshing…". A view that shows a marker is never `loading`.
 */
export function updateMarkerState(headerTexts: string[], pageText: string): UpdateMarker | 'loading' {
  const kind = classifyUpdateMarker(headerTexts);
  if (kind !== 'neither') return kind;
  const refreshing = headerTexts.some((t) => REFRESHING.test(t.replace(/\s+/g, ' ').trim()));
  return refreshing || NO_DATA_YET.test(pageText) ? 'loading' : kind;
}

// ---- Summary tile counts (Proposal R9.1) ----------------------------------------

/**
 * Standalone counts: digit runs that are not part of a longer word, a login, an Issue
 * reference (`#12`, `repo#12`), a path or a decimal (`3.1`).
 */
const COUNT = /(?<![\p{L}\d_#./-])\d+(?![\p{L}\d_]|\.\d)/gu;
/** Most non-digit characters between a word and its count. */
const COUNT_GAP = 16;

/** True when the text shows at least one standalone count. */
export function hasCount(text: string): boolean {
  return new RegExp(COUNT.source, COUNT.flags).test(text);
}

/**
 * The standalone count nearest a whole word in a tile's text: "Open Issues 14", "14 open",
 * "Shape 3 Deliver 2" (3 for Shape, 2 for Deliver). Candidates are the nearest count after
 * and before an occurrence of the word, within 16 non-digit characters; the shorter gap
 * wins, the count after on a tie. The first occurrence with a candidate decides.
 */
export function countNear(text: string, word: RegExp): number | undefined {
  const t = text.replace(/\s+/g, ' ');
  const counts = [...t.matchAll(new RegExp(COUNT.source, COUNT.flags))].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    n: Number(m[0]),
  }));
  const gapOk = (gap: string) => gap.length <= COUNT_GAP && !/\d/.test(gap);
  for (const w of t.matchAll(new RegExp(`\\b(?:${word.source})\\b`, 'gi'))) {
    if (!w[0]) continue;
    const ws = w.index;
    const we = ws + w[0].length;
    const after = counts.find((c) => c.start >= we);
    const before = counts.findLast((c) => c.end <= ws);
    const a = after && gapOk(t.slice(we, after.start)) ? { n: after.n, gap: after.start - we } : undefined;
    const b = before && gapOk(t.slice(before.end, ws)) ? { n: before.n, gap: ws - before.end } : undefined;
    if (a && (!b || a.gap <= b.gap)) return a.n;
    if (b) return b.n;
  }
  return undefined;
}

// ---- Run statistics (Proposal R9.1, R9.2, R9.19) ----------------------------------

/**
 * The Runs summary tile's legend buckets (Proposal R9.1), each with the strip tally names
 * it sums. The tile shows skipped and cancelled runs as one count.
 */
export const RUN_BUCKETS: [string, RegExp, string[]][] = [
  ['succeeded', /succeeded/, ['success']],
  ['failed', /failed/, ['failure']],
  ['running', /running/, ['in progress']],
  ['skipped or cancelled', /skipped or cancell?ed/, ['skipped', 'cancelled']],
];

/** Dashboard text in a failure: whitespace collapsed, trimmed and cut to `max` characters. */
export const quote = (t: string, max = 200) => `"${t.replace(/\s+/g, ' ').trim().slice(0, max)}"`;

/**
 * What the harness read from one listed Issue's run strip. `issue` is `repo#number`.
 * `notRead` says why no conclusions were read; `part` says why the read covers only part of
 * the Issue's runs.
 */
export interface StripRead {
  issue: string;
  conclusions: string[];
  notRead?: string;
  part?: string;
}

// Dialog notes that say the list holds only part of the Issue's runs.
const PART_NOTE =
  /older runs may be missing|only the newest|could not be read|were not read|not read in full|cut short|incomplete|\bshowing \d+ of \d+\b|\bmore runs\b/i;
// The run count a strip control's name states, with what follows it: "(3 runs, incomplete)".
const STRIP_COUNT = /\((\d+)\s+runs?\b([^)]*)\)/i;

/**
 * Why a strip's dialog read covers only part of the Issue's runs, or `undefined` when nothing
 * says so. The signs are the strip control's name (an "incomplete" mark, or a stated run count
 * other than the `rows` read) and the dialog's notes outside its title, description and rows.
 * A name that states no count is no sign by itself.
 */
export function stripPart(name: string, rows: number, notes: string[]): string | undefined {
  const m = STRIP_COUNT.exec(name);
  if (m && /\bincomplete\b/i.test(m[2] ?? '')) return `strip control says its runs are incomplete: ${quote(name, 120)}`;
  if (m && Number(m[1]) !== rows) return `dialog listed ${rows} of the ${m[1]} runs the strip names`;
  const note = notes.find((n) => PART_NOTE.test(n));
  return note === undefined ? undefined : `dialog note: ${quote(note, 120)}`;
}

/** The Runs tile as read: its text, the count next to each bucket and the total, and its lower-bound note. */
export interface RunsTile {
  text: string;
  counts: Record<string, number | undefined>;
  lowerBound: boolean;
}

const LOWER_BOUND = /\blower bound\b|\bcut short\b|\bnot read\b/i;

export function runsTile(text: string): RunsTile {
  const counts: Record<string, number | undefined> = { runs: countNear(text, /runs?/) };
  for (const [name, word] of RUN_BUCKETS) counts[name] = countNear(text, word);
  return { text, counts, lowerBound: LOWER_BOUND.test(text) };
}

/** Two tile reads are the same when their counts and lower-bound note are; layout whitespace is ignored. */
export const sameRunsTile = (a: RunsTile, b: RunsTile) =>
  a.lowerBound === b.lowerBound && Object.keys({ ...a.counts, ...b.counts }).every((k) => a.counts[k] === b.counts[k]);

/**
 * Reads the Runs tile, the listed Issues' strips and the tile again, until both tile reads
 * agree, for at most `rounds` rounds; runs that finish while the strips are read would
 * otherwise look like a miscount. Each read is itself bounded in time. Fails R9.1 quoting the
 * last round's two tile reads when the counts kept changing.
 */
export async function settledRunStats(
  readTile: () => Promise<string>,
  readStrips: () => Promise<StripRead[]>,
  rounds = 3,
): Promise<{ reads: StripRead[]; tile: RunsTile }> {
  let before = runsTile('');
  let after = before;
  for (let round = 0; round < rounds; round++) {
    before = runsTile(await readTile());
    const reads = await readStrips();
    after = runsTile(await readTile());
    if (sameRunsTile(before, after)) return { reads, tile: after };
  }
  fail(
    'R9.1',
    "the Runs tile to hold still while the listed Issues' run strips are read",
    `its counts kept changing over ${rounds} rounds (last round, before the strips: ${quote(before.text)}; after: ${quote(after.text)}); rerun once the listed Issues' runs have finished`,
  );
}

const DETAIL_MAX = 1200;

/** Joins `items` as `; `-separated text within `max`, ending with how many were left out. */
export function listWithin(items: string[], max: number, noun: string): string {
  const out: string[] = [];
  let len = 0;
  for (const item of items) {
    const text = item.replace(/\s+/g, ' ').trim();
    if (len + text.length + 2 > max && out.length) break;
    out.push(text.slice(0, max));
    len += text.length + 2;
  }
  const more = items.length - out.length;
  return out.join('; ') + (more ? ` … (${more} more ${noun})` : '');
}

/** One Issue's strip tally in the tile's bucket names, zero buckets left out. */
function stripCounts(r: StripRead): string {
  const parts = RUN_BUCKETS.map(([name, , names]) => [name, r.conclusions.filter((c) => names.includes(c)).length] as const)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${name} ${n}`);
  const other = r.conclusions.filter((c) => !RUN_BUCKETS.some(([, , names]) => names.includes(c))).length;
  if (other) parts.push(`other ${other}`);
  return `${r.issue} ${parts.length ? parts.join(', ') : 'no runs'}`;
}

/**
 * The R9.1 run statistics: every listed Issue's strip was read, every run shows a known
 * conclusion, and each Runs tile bucket equals the strips' tally. A mismatch names each
 * Issue's counts, the Issues read in part and whether the tile called its counts a lower bound.
 */
export function checkRunStats(reads: StripRead[], tile: RunsTile): void {
  const notRead = reads.filter((r) => r.notRead !== undefined);
  check(
    !notRead.length,
    'R9.1',
    "every listed Issue's run strip read (the run statistics are compared with their tally)",
    () =>
      `not read: ${listWithin(
        notRead.map((r) => `${r.issue} (${r.notRead})`),
        DETAIL_MAX,
        'Issues',
      )}; this is a gap in the harness's evidence, so the Runs tile was not compared; check that these Issue elements and their run strips render and can be opened (R9.19)`,
  );
  const tally = new Map<string, number>();
  for (const r of reads) for (const c of r.conclusions) tally.set(c, (tally.get(c) ?? 0) + 1);
  const unknown = [...tally.keys()].filter((c) => c.startsWith('unknown:'));
  check(!unknown.length, 'R9.1', 'each listed run to show its conclusion', unknown.join(' | '));
  const part = reads.filter((r) => r.part !== undefined);
  for (const [name, , names] of RUN_BUCKETS) {
    const want = names.reduce((n, c) => n + (tally.get(c) ?? 0), 0);
    const got = tile.counts[name];
    if (want || got !== undefined)
      check(
        (got ?? 0) === want,
        'R9.1',
        `the run statistics to show ${want} ${name} (from the listed Issues' run strips)`,
        () => {
          const detail = [
            `strips: ${listWithin(reads.map(stripCounts), DETAIL_MAX, 'Issues')}`,
            `read in part: ${part.length ? listWithin(part.map((r) => `${r.issue} (${r.part})`), DETAIL_MAX, 'Issues') : 'none'}`,
            `the tile ${tile.lowerBound ? 'says' : 'does not say'} its counts are a lower bound`,
            part.length
              ? `this is a gap in the harness's evidence for the Issues read in part, not a Dashboard miscount`
              : "next: compare the named Issues' run lists on GitHub with the tile, to decide whether gh-nibfin or R9.1/R9.2 needs a change",
          ];
          return `${got} (tile: ${quote(tile.text)}); ${detail.join('; ')}`;
        },
      );
  }
}

// ---- Pending resolution states (Proposal R9.52–R9.56, R9.1) ----------------------

/** The Dashboard's three states of an Issue with `pending` (R9.52): 自動排除中, 等你選擇, 需要你處理. */
export type ResolutionState = 'auto' | 'choose' | 'handle';

/**
 * The state a resolution record gives (R4.49, R9.52): no record yet is 自動排除中, options
 * are 等你選擇, next steps are 需要你處理, and a record with neither gives no state.
 */
export function stateOfRecord(r: ResolutionRecord | undefined): ResolutionState | undefined {
  if (!r) return 'auto';
  if (r.options.length > 0) return 'choose';
  if (r.nextSteps) return 'handle';
  return undefined;
}

/** Terms that each name exactly one state. No rule fixes the wording, so they are loose. */
export const STATE_TERMS: Record<ResolutionState, RegExp> = {
  auto: /自動排除中|\brepairing\b|\bauto[\s-]?repair\w*|\bresolving automatically\b|\bauto[\s-]?resolv\w*/i,
  choose: /等你選擇|\bchoose\b|\byour choice\b|\bwaiting for your decision\b/i,
  handle: /需要你處理|\bneeds your action\b|\baction needed\b|\bact\b/i,
};

/** The single state an element's text names, or undefined when it names none or more than one. */
export function shownState(text: string): ResolutionState | undefined {
  const named = (Object.keys(STATE_TERMS) as ResolutionState[]).filter((s) => STATE_TERMS[s].test(text));
  return named.length === 1 ? named[0] : undefined;
}

/** One read of an Issue's element: whether it was drawn and readable, its text and the texts of its links. */
export interface ElementRead {
  /** False when the element is not drawn or could not be read. */
  present: boolean;
  text: string;
  /** The visible texts of the `a` elements inside the element. */
  linkTexts: string[];
}

/** What an element shows of its resolution: the R9.52 state and the separate R9.2 `pending` marker. */
export interface ShownResolution {
  /** The single state named, or undefined when none or several are. */
  state: ResolutionState | undefined;
  /** Whether any state term is shown, so several terms are not read as none. */
  anyState: boolean;
  /** Whether the word `pending` is shown outside the element's links. */
  pendingMarker: boolean;
  /** The text judged: the element's text without its link texts, whitespace collapsed. */
  judged: string;
}

const PENDING_WORD = /\bpending\b/i;

/**
 * The resolution state and `pending` marker an element shows. Each link text is removed from
 * the element's text once before judging, so a link's wording (such as "pending comment of
 * #7", a link to the record) never reads as a state or as the marker.
 */
export function shownResolution(r: ElementRead): ShownResolution {
  let judged = r.text;
  for (const l of r.linkTexts) if (l.trim()) judged = judged.replace(l, ' ');
  judged = judged.replace(/\s+/g, ' ').trim();
  return {
    state: shownState(judged),
    anyState: Object.values(STATE_TERMS).some((t) => t.test(judged)),
    pendingMarker: PENDING_WORD.test(judged),
    judged,
  };
}

/**
 * Whether an element shows its `pending` removed (R9.54): it is drawn and shows neither a
 * state of R9.52 nor the `pending` marker of R9.2. A missing or empty element never does.
 */
export function resolutionCleared(r: ElementRead): boolean {
  if (!r.present || !r.text.trim()) return false;
  const s = shownResolution(r);
  return !s.anyState && !s.pendingMarker;
}

const STATE_LABEL: Record<ResolutionState, string> = { auto: '自動排除中', choose: '等你選擇', handle: '需要你處理' };

/** What a read shows of the resolution, for messages: the state, the marker, or that the element is missing. */
export function resolutionShown(r: ElementRead): string {
  if (!r.present) return 'no element drawn';
  if (!r.text.trim()) return 'an empty element';
  const s = shownResolution(r);
  const parts: string[] = [];
  if (s.state) parts.push(`state ${STATE_LABEL[s.state]}`);
  else if (s.anyState) parts.push('several state terms');
  if (s.pendingMarker) parts.push('the pending marker');
  return parts.length ? parts.join(' and ') : 'no state and no pending marker';
}

/** A read with what it shows and a quote of the text judged. */
const readText = (r: ElementRead) =>
  `${resolutionShown(r)}${r.present ? `: ${quote(shownResolution(r).judged, 200)}` : ''}`;

/** The labels read from GitHub after the window, with its jobs when `pending` is still there; or why they could not be read. */
export type GithubRead = { labels: string[]; jobs?: string } | { unreadable: string };
/** The element read on a fresh page of the same Dashboard server, with its time; or why it could not be read. */
export type ServerRead = (ElementRead & { at: number }) | { unreadable: string };
/** One more read of the original page after the window, with its update marker and time. */
export interface LateRead {
  marker: string;
  read: ElementRead;
  at: number;
}

const isoAt = (t: number) => new Date(t).toISOString();

/**
 * Where a `pending` removal the page did not show within its window was lost (R1.14): one
 * verdict line, then the reads it rests on. GitHub is judged first, then the server's data (a
 * fresh page that draws no element for the fixture is unreadable, not a pending shown),
 * and only when both have the change is the original page named. When the original page's
 * extra read shows the change, `late` is added; the window has still failed.
 */
export function postDecisionVerdict(x: { github: GithubRead; server: ServerRead; late: LateRead }): string {
  const { github, server, late } = x;
  let verdict: string;
  if ('unreadable' in github) verdict = `unreadable: GitHub read failed: ${github.unreadable}`;
  else if (github.labels.includes('pending')) verdict = 'GitHub still had pending';
  else if ('unreadable' in server) verdict = `unreadable: ${server.unreadable}`;
  else if (!server.present) verdict = 'unreadable: the fresh page drew no element for the fixture';
  else if (!resolutionCleared(server)) verdict = 'server data still shows pending';
  else verdict = 'server data cleared it but the original page did not redraw';
  const reads = [
    'unreadable' in github
      ? `GitHub labels unreadable: ${github.unreadable}`
      : `GitHub labels after the window: ${github.labels.length ? github.labels.join(', ') : 'none'}${github.jobs === undefined ? '' : `; jobs: ${github.jobs}`}`,
    'unreadable' in server
      ? `server data unreadable: ${server.unreadable}`
      : `server data (a fresh page on the same Dashboard at ${isoAt(server.at)}): ${readText(server)}`,
    `original page (${late.marker}) at ${isoAt(late.at)}: ${readText(late.read)}`,
  ];
  if (resolutionCleared(late.read))
    reads.push(`late: the original page showed the change only at ${isoAt(late.at)}, after the 90 s window`);
  return [`verdict: ${verdict}`, ...reads].join('; ');
}

/** How opening a collapsed Issue row went: not tried (none was collapsed), opened, or the click failed. */
export type RowOpening = 'not tried' | 'opened' | 'click failed';

/**
 * The R9.53 message for a 「排除」 control that is missing from an Issue's element: whether the
 * element was drawn and was a collapsed row, how opening it went, the buttons shown afterwards
 * and the resolution state the element shows.
 */
export function repairControlMissing(x: {
  where: string;
  drawn: boolean;
  collapsed: boolean;
  opened: RowOpening;
  buttons: string[] | undefined;
  state: string;
}): string {
  const el = !x.drawn ? 'the element was not drawn' : x.collapsed ? 'the element was a collapsed row' : 'the element was not a collapsed row';
  return [
    `expected a 「排除」 button in ${x.where}; observed none`,
    el,
    `opening it: ${x.opened}`,
    shownButtons(x.buttons),
    `state shown: ${x.state}`,
  ].join('; ');
}

export interface LabelEvent {
  event: string;
  created_at: string;
  label?: { name: string };
}

/** The time of the most recent `labeled pending` event while the Issue has `pending`, else undefined. */
export function latestPending(labels: string[], events: LabelEvent[]): number | undefined {
  return labels.includes('pending') ? labelAddedAt(events, 'pending') : undefined;
}

/** How far before the label Nibfin may write its pending comment (nibfin-core#777 writes the comment first). */
export const PENDING_SKEW_MS = 60_000;
/** How far behind GitHub the Dashboard may be: R9.24 polls at most every 60 s, plus a margin. */
export const LAG_MS = 90_000;

const lastWrite = (c: Comment) => Math.max(time(c.created_at), time(c.updated_at));

/**
 * Whether the Issue's latest `pending` is Nibfin's: a `pending` comment written or updated
 * no earlier than `PENDING_SKEW_MS` before the most recent `labeled pending` event. A
 * harness-added `pending` (fixture D) has no such comment.
 */
export function nibfinPending(labels: string[], events: LabelEvent[], comments: Comment[]): boolean {
  const at = latestPending(labels, events);
  if (at === undefined) return false;
  return comments.some((c) => PENDING_MARKER.test(markerOf(c.body) ?? '') && lastWrite(c) >= at - PENDING_SKEW_MS);
}

/**
 * Why an Issue may not show 自動排除中 when read at `readAt`, or undefined when it may: it
 * has `pause`, its latest `pending` is not Nibfin's, or a record written after that
 * `pending` is older than the Dashboard's lag. Records from before it are ignored.
 */
export function autoProblem(
  issue: { labels: string[] },
  events: LabelEvent[],
  comments: Comment[],
  readAt: number,
): string | undefined {
  if (issue.labels.includes('pause')) return 'it has pause';
  const at = latestPending(issue.labels, events);
  if (at === undefined) return `it has no pending label with a labeled event (labels [${issue.labels.join(', ')}])`;
  const since = new Date(at).toISOString();
  if (!nibfinPending(issue.labels, events, comments))
    return `no Nibfin pending comment was written for its pending added at ${since}`;
  const r = resolutionRecord(comments, at);
  if (r && r.at <= readAt - LAG_MS)
    return `its resolution record ${r.url} (written ${new Date(r.at).toISOString()}) is more than ${LAG_MS / 1000} s older than the read at ${new Date(readAt).toISOString()}`;
  return undefined;
}

/** Whether an Issue may show 自動排除中 when read at `readAt` (see `autoProblem`). */
export function autoEligible(
  issue: { labels: string[] },
  events: LabelEvent[],
  comments: Comment[],
  readAt: number,
): boolean {
  return autoProblem(issue, events, comments, readAt) === undefined;
}

/** R9.1's expected needs-intervention Issues: the held ones minus those shown as 自動排除中 and eligible (R9.52). */
export function needsExpected<T extends { html_url: string }>(held: T[], autoShownEligible: T[]): T[] {
  const out = new Set(autoShownEligible.map((i) => i.html_url));
  return held.filter((i) => !out.has(i.html_url));
}

/** Text for loose comparison: no markdown emphasis or code marks, whitespace collapsed, lower case. */
export const normalText = (t: string) => t.replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Whether `text` shows `cause`: its first 20 characters (the Dashboard may shorten the rest). */
export function causeShown(text: string, cause: string): boolean {
  const c = normalText(cause);
  if (!c) return false;
  return normalText(text).includes(c.slice(0, Math.min(20, c.length)));
}

/** The loose next-steps heading list of `scenarios/lib/resolution.ts`. */
const NEXT_STEPS_HEADING = /後續建議|下一步|建議步驟|後續步驟|next[\s-]*steps?|follow[\s-]*up|advice/i;
const plainLine = (line: string) =>
  line
    .replace(/^[\s>#*_-]+/, '')
    .replace(/\*\*|__/g, '')
    .replace(/^\d+\s*[.)、:：]\s*/, '')
    .trim();

/** Whether a line is a heading, and its text: a markdown heading, a wholly bold line, or a label ending in a colon. */
function headingText(line: string): string | undefined {
  const t = line.trim();
  if (/^#{1,6}\s/.test(t) || /^\*\*[^*]+\*\*[:：]?$/.test(t))
    return plainLine(t)
      .replace(/[:：]$/, '')
      .trim();
  const m = /^([^:：]{1,30}?)\s*[:：]\s*$/.exec(plainLine(t));
  return m ? (m[1] ?? '').trim() : undefined;
}

/** The plain lines under a record's next-steps heading (R4.46), numbering and list marks removed. */
export function nextStepLines(body: string): string[] {
  const out: string[] = [];
  let inNext = false;
  for (const line of body.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    if (!line.trim() || /^\s*(```|~~~)/.test(line)) continue;
    const h = headingText(line);
    if (h !== undefined) {
      inNext = NEXT_STEPS_HEADING.test(h);
      continue;
    }
    const field = /^([^:：]{1,30}?)\s*[:：]\s*(.+)$/.exec(plainLine(line));
    if (!inNext && field && NEXT_STEPS_HEADING.test(field[1] ?? '')) {
      out.push((field[2] ?? '').trim());
      continue;
    }
    if (inNext) {
      const t = plainLine(line);
      if (t) out.push(t);
    }
  }
  return out;
}

/** An option's text without its recommendation mark, for matching what the dialog shows. */
export const optionLabel = (text: string) =>
  text
    .replace(/[（(【[]\s*(建議|推薦|recommended|recommendation)\s*[)）】\]]/gi, '')
    .replace(/\s*[-—–:：]?\s*(建議|推薦|recommended)\s*$/i, '')
    .trim();

/**
 * The option number a dialog choice names: a leading number ("2", "Option 2", "選項 2"),
 * else the option whose label's first 20 characters the choice shows; undefined otherwise.
 */
export function optionOfChoice(name: string, options: { n: number; text: string }[]): number | undefined {
  const lead = /^\s*(?:option|選項)?\s*(\d+)\b/i.exec(name);
  if (lead && options.some((o) => o.n === Number(lead[1]))) return Number(lead[1]);
  return options.find((o) => causeShown(name, optionLabel(o.text)))?.n;
}

/** The option number a decision comment names: `option=N` in its marker, else a text that is only a number. */
export function decisionOption(body: string): number | undefined {
  const marked = /<!--\s*nibfin:[^>]*\boption\s*[=:]\s*(\d+)/i.exec(body);
  if (marked) return Number(marked[1]);
  const text = body.replace(/<!--[\s\S]*?-->/g, '').trim();
  const only = /^(?:option|選項)?\s*(\d+)$/i.exec(text);
  return only ? Number(only[1]) : undefined;
}

// ---- The 等你選擇 dialog (Proposal R9.54, R4.51) -----------------------------------

/**
 * The name of a dialog choice that lets the person reply in their own words instead of
 * picking an option (R4.51). No rule fixes the wording, so it is loose.
 */
export const OWN_WORDS =
  /自己的話|自行輸入|自訂|其他|\bown words\b|\bin your (own )?words\b|\bother\b|\bcustom\b|free[- ]?text|\bwrite (a|your own) (reply|answer)\b/i;

const CONTROL_ROLES = ['button', 'textbox', 'searchbox', 'radio', 'option', 'checkbox', 'combobox', 'switch'];

/**
 * Every control line of a `Locator.ariaSnapshot()`, in order, as `role "name"`, or
 * `role (unnamed)` when the control has no name. Failure messages name a dialog's controls with it.
 */
export function controlsFromAriaSnapshot(snapshot: string): string[] {
  const out: string[] = [];
  for (const line of snapshot.split('\n')) {
    const m = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?/.exec(line);
    if (!m || !CONTROL_ROLES.includes(m[1] as string)) continue;
    out.push(m[2] === undefined ? `${m[1]} (unnamed)` : `${m[1]} "${m[2]}"`);
  }
  return out;
}

/** The index of the single choice that is the own-words entry (named as `OWN_WORDS`, matching no option), else undefined. */
export function ownWordsIndex(choices: { name: string }[], r: Pick<ResolutionRecord, 'options'>): number | undefined {
  const found = choices
    .map((ch, i) => ({ ch, i }))
    .filter(({ ch }) => OWN_WORDS.test(ch.name) && optionOfChoice(ch.name, r.options) === undefined);
  return found.length === 1 ? found[0]?.i : undefined;
}

/** What the 等你選擇 dialog shows, as `chooseDialogProblems` judges it. */
export interface ChooseView {
  /** The dialog's text. */
  text: string;
  /** Each radio (or option, when there is no radio) with its accessible name and whether it is selected. */
  choices: { name: string; checked: boolean }[];
  /** How many text fields the dialog shows. */
  textboxes: number;
  /** The dialog's controls, from `controlsFromAriaSnapshot`. */
  controls: string[];
}

const quoteText = (t: string, max = 300) => `"${t.replace(/\s+/g, ' ').trim().slice(0, max)}"`;

/**
 * R9.54's checks on the 等你選擇 dialog of Issue `n`: it lists the record's options (one
 * extra choice is allowed when it is the own-words entry), shows each option, preselects
 * only the recommended one, and offers a way to reply in the person's own words (a text
 * field or an own-words choice). One entry per check, passing or not.
 */
export function chooseDialogProblems(
  view: ChooseView,
  r: Pick<ResolutionRecord, 'options' | 'recommended' | 'url' | 'body'>,
  n: number,
): { rule: 'R9.54'; ok: boolean; message: string }[] {
  const out: { rule: 'R9.54'; ok: boolean; message: string }[] = [];
  const add = (ok: boolean, message: string) => out.push({ rule: 'R9.54', ok, message });
  const dlg = quoteText(view.text);
  const own = ownWordsIndex(view.choices, r);
  const count = view.choices.length;
  add(
    count === r.options.length || (count === r.options.length + 1 && own !== undefined),
    `the 「排除」 dialog of #${n} lists ${count} choices, not the record's ${r.options.length}; dialog: ${dlg}`,
  );
  for (const o of r.options)
    add(
      causeShown(view.text, optionLabel(o.text)),
      `the 「排除」 dialog of #${n} does not show option ${o.n} "${briefRecord(o.text, 80)}"; dialog: ${dlg}`,
    );
  const checked = view.choices
    .map((ch, i) => ({ ch, i }))
    .filter(({ ch }) => ch.checked)
    .map(({ ch, i }) => optionOfChoice(ch.name, r.options) ?? -(i + 1));
  if (r.recommended === undefined)
    add(false, `the record ${r.url} of #${n} marks no option as recommended: ${briefRecord(r.body)}`);
  else
    add(
      checked.length === 1 && checked[0] === r.recommended,
      `the 「排除」 dialog of #${n} preselects ${checked.length ? checked.map((x) => (x > 0 ? `option ${x}` : `choice ${-x} (no option matched)`)).join(', ') : 'nothing'}, not the recommended option ${r.recommended}`,
    );
  add(
    view.textboxes > 0 || own !== undefined,
    `the 「排除」 dialog of #${n} offers no way to reply in your own words (R4.51); controls: ${view.controls.join(', ') || 'none'}; dialog: ${dlg}`,
  );
  return out;
}

/**
 * Whether a comment body holds an own-words reply verbatim (R9.54, R4.51): with Nibfin's
 * hidden markers removed, CRLF read as LF and outer whitespace trimmed, it equals the
 * trimmed reply. Any other added or changed text does not match.
 */
export function ownWordsComment(body: string, reply: string): boolean {
  const text = body
    .replace(/<!--\s*nibfin:[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  return text === reply.replace(/\r\n/g, '\n').trim();
}

/**
 * The latest `pending` comment by last write and the upper-snake cause codes it holds, such as
 * `STAGE_HOST_MEMORY_LOW` (Proposal R4.3, R1.14); undefined when there is no `pending` comment.
 */
export function pendingCause(comments: Comment[]): { url: string; codes: string[] } | undefined {
  const latest = comments
    .filter((c) => PENDING_MARKER.test(markerOf(c.body) ?? ''))
    .sort((a, b) => lastWrite(a) - lastWrite(b) || a.id - b.id)
    .at(-1);
  return latest && { url: latest.html_url, codes: causeCodes(latest.body ?? '') };
}

/**
 * Why R9.54 was not exercised on a product-decision fixture whose finished record has no
 * options: the fixture stopped for some other cause, named from its latest `pending` comment
 * together with the record's class and URL (R1.14).
 */
export function decisionStopNotExercised(
  f: { name: string; n: number },
  r: ResolutionRecord,
  comments: Comment[],
): string {
  const p = pendingCause(comments);
  const cause = !p
    ? 'no pending comment'
    : p.codes.length
      ? `pending cause ${briefRecord(p.codes.join(', '), 120)} (${p.url})`
      : `no cause code in its latest pending comment (${p.url})`;
  const cls = RESOLUTION_CLASSES.find((x) => x.id === r.class)?.name ?? 'no class';
  return `the ${f.name} fixture #${f.n} stopped with ${cause}, and its finished record ${r.url} is classed ${cls} with no options${r.nextSteps ? ' (it gives next steps)' : ''}, so the 等你選擇 dialog was not run`;
}

/** A fixture's Issue element was not found in the view `where` describes (its update marker and refreshes). */
export function elementMissing(f: { name: string; n: number; title: string }, where: string): string {
  return `the ${f.name} fixture #${f.n}'s element "${briefRecord(f.title, 120)}" was not found in the ${where}`;
}

/** The image this host's nibfin-host runs, as `gh nibfin status -R <repo> --json` reports it. */
export interface StatusImage {
  /** The image reference; absent when nibfin-host names none. */
  ref?: string;
  /** The text of the error that kept nibfin-host from being read. */
  error?: string;
}

/**
 * Reads `host.nibfinHost.image` of a `status -R --json` document, with the host's error. It never
 * walks the rest of the document, so `latestImage.ref` (the newest released image) cannot stand in
 * for the image that runs.
 */
export function statusImage(status: unknown): StatusImage {
  const ref = fieldAt(status, ['host', 'nibfinHost', 'image']);
  const error = [
    ['host', 'nibfinHost', 'error'],
    ['nibfin', 'hostError'],
  ]
    .map((path) => fieldAt(status, path))
    .find(given);
  return {
    ...(typeof ref === 'string' && ref ? { ref } : {}),
    ...(given(error) ? { error: errorText(error) } : {}),
  };
}

/** The first 12 hex characters after `sha256:` in an image reference or digest, as the views show them. */
export function digestHex12(refOrDigest: string): string | undefined {
  const m = /sha256:([0-9a-f]{12})/i.exec(refOrDigest);
  return m?.[1]?.toLowerCase();
}

const IMAGE_TEXT = /[\w.\-/:]*@?sha256:[0-9a-f]{7,64}/gi;

/**
 * Names the image text a view shows: every image reference or digest found, or, when there is
 * none, the text that starts at the first "image" word (such as "Image Reading the host…" or
 * "Image Unknown"), so a failure says what the view showed instead.
 */
export function shownImageText(pageText: string): string {
  const found = [...new Set(pageText.match(IMAGE_TEXT) ?? [])];
  if (found.length) return listWithin(found, 300, 'image texts');
  const at = pageText.search(/\bimage\b/i);
  return at < 0 ? 'no image or digest text found' : `no image or digest text found, near ${quote(pageText.slice(at), 120)}`;
}

/** How a status image reads in a failure: its reference, or that there is none with the host's error. */
export function describeStatusImage(s: StatusImage): string {
  if (s.ref) return s.ref;
  return `no image${s.error ? ` (error ${quote(s.error, 200)})` : ''}`;
}

/**
 * Every problem with the repo view's image (Proposal R9.15) judged against the image
 * `status --json` reports and the digest provisioning recorded. The display problem and the
 * agreement problem are both evaluated, so neither hides the other. The view is expected to
 * show the status image; the provisioning digest is used only when status names no digest.
 */
export function repoImageProblems(o: { shown: string; status: StatusImage; provisioned: string }): string[] {
  const problems: string[] = [];
  const statusHex = o.status.ref ? digestHex12(o.status.ref) : undefined;
  const provisionedHex = o.provisioned ? digestHex12(o.provisioned) : undefined;
  const provisioned = o.provisioned || 'no image digest (the provisioning fact is missing)';
  const status = describeStatusImage(o.status);
  const expected = statusHex ?? provisionedHex;
  if (!expected)
    problems.push(
      `no image to look for in the repo view: status --json reports ${status}; provisioning recorded ${provisioned}`,
    );
  else if (!o.shown.toLowerCase().includes(expected))
    problems.push(
      `the repo view shows ${shownImageText(o.shown)}; status --json reports ${status}; provisioning recorded ${provisioned}`,
    );
  if (!statusHex || statusHex !== provisionedHex)
    problems.push(`status --json reports ${status} for this host's nibfin-host, provisioning recorded ${provisioned}`);
  return problems;
}

/** An Issue as the R9.3 graph check knows it: its number and its title. */
export interface GraphIssue {
  number: number;
  title: string;
}

/**
 * Whether the accessible name `name` names exactly the edge between the two Issues of `pair`
 * (Proposal R9.3 asks that each edge can be told apart and fixes no wording, order or direction).
 * Each fixture's full title is looked for first, case-insensitively and not followed by a word
 * character (so "fixture A" is not found in "fixture AB"), longest title first; a found title is
 * replaced by a space so the numbers inside it ("#298" in "[e2e #298] …") are not counted again.
 * In what is left, each `#<digits>` and each bare whole number is an Issue reference: a fixture's
 * number names that fixture, any other number names an unknown Issue. The name matches only when
 * it names both Issues of the pair, in either order, and nothing else; connector words are ignored.
 */
export function edgeNamesPair(name: string, pair: [GraphIssue, GraphIssue], fixtures: GraphIssue[]): boolean {
  const named = new Set<number>();
  let rest = name;
  for (const fx of [...fixtures].sort((a, b) => b.title.length - a.title.length)) {
    if (!fx.title) continue;
    const re = new RegExp(`${fx.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`, 'gi');
    const next = rest.replace(re, ' ');
    if (next !== rest) named.add(fx.number);
    rest = next;
  }
  for (const m of rest.matchAll(/#(\d+)(?!\d)|\b(\d+)\b/g)) {
    const n = Number(m[1] ?? m[2]);
    if (!fixtures.some((fx) => fx.number === n)) return false;
    named.add(n);
  }
  const [x, y] = pair;
  return x.number !== y.number && named.size === 2 && named.has(x.number) && named.has(y.number);
}

/** How many edge-like element names an R9.3 failure lists before it counts the rest. */
export const EDGE_NAMES_MAX = 20;

/**
 * What an R9.3 failure says it saw in the graph: how many edge-like elements there were and up to
 * `EDGE_NAMES_MAX` of their accessible names, each quoted and cut to 60 characters, or that there
 * were none. When the page could not be read (`error` set), it says so with the read's error, cut
 * to 200 characters, since nothing about the graph was observed then.
 */
export function edgeLikeDetail(names: string[], error?: string): string {
  if (error !== undefined) return `the graph could not be read: ${quote(error || '(no message)', 200)}`;
  if (!names.length) return 'no edge-like elements in the graph';
  const shown = names.slice(0, EDGE_NAMES_MAX).map((n) => quote(n, 60));
  const more = names.length - shown.length;
  const noun = names.length === 1 ? 'element' : 'elements';
  return `${names.length} edge-like ${noun}; names: ${shown.join(', ')}${more ? ` …(${more} more)` : ''}`;
}

/** A point in viewport CSS pixels, as the R9.3 geometry read measures it. */
export interface GraphPoint {
  x: number;
  y: number;
}

/** A node's box in viewport CSS pixels: `x`/`y` are its left and top edges. */
export interface GraphBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One drawn `path`, `line` or `polyline` of the graph, reduced to its two ends in viewport pixels. */
export interface GraphSegment {
  tag: string;
  from: GraphPoint;
  to: GraphPoint;
}

/**
 * How far, in CSS pixels, a drawn edge's end may lie outside a node's box and still count as
 * reaching that node. An edge often stops short of the card border to leave room for its
 * arrowhead marker, or for a small gap the layout keeps between line and card; 12 px covers a
 * usual arrowhead and gap while staying well below the spacing between two laid-out nodes.
 */
export const EDGE_END_TOLERANCE_PX = 12;

/** Whether point `p` lies inside `box` or no more than `tol` pixels from its border. */
export function endTouches(p: GraphPoint, box: GraphBox, tol = EDGE_END_TOLERANCE_PX): boolean {
  const dx = Math.max(box.x - p.x, 0, p.x - (box.x + box.width));
  const dy = Math.max(box.y - p.y, 0, p.y - (box.y + box.height));
  return Math.hypot(dx, dy) <= tol;
}

/** The fixture numbers whose node boxes the point touches (see `endTouches`). */
function touched(p: GraphPoint, boxes: Map<number, GraphBox>, tol: number): Set<number> {
  return new Set([...boxes].filter(([, box]) => endTouches(p, box, tol)).map(([n]) => n));
}

/**
 * Whether a drawn segment joins the node boxes of the two Issues numbered in `pair`, so that the
 * edge between them can be told apart by its drawing (Proposal R9.3 fixes no name or markup for
 * an edge, nor a direction). It does only when both boxes are known, one end touches one pair
 * box and the other end the other one, in either order, no box is touched by both ends (a
 * segment drawn inside one node, such as a stage track, joins nothing), and the boxes touched by
 * either end are exactly the pair's (a segment that also reaches a third node is not this edge).
 */
export function segmentJoins(
  seg: GraphSegment,
  pair: [number, number],
  boxes: Map<number, GraphBox>,
  tol = EDGE_END_TOLERANCE_PX,
): boolean {
  const [x, y] = pair;
  if (x === y || !boxes.has(x) || !boxes.has(y)) return false;
  const from = touched(seg.from, boxes, tol);
  const to = touched(seg.to, boxes, tol);
  if ([...from].some((n) => to.has(n))) return false;
  const all = new Set([...from, ...to]);
  if (all.size !== 2 || !all.has(x) || !all.has(y)) return false;
  return (from.has(x) && to.has(y)) || (from.has(y) && to.has(x));
}

/** How many segments that miss a node box an R9.3 failure lists before it counts the rest. */
export const EDGE_ENDS_MAX = 10;

const px = (v: number) => String(Math.round(v));
const pointText = (p: GraphPoint) => `(${px(p.x)},${px(p.y)})`;

/** A node box with a short account of how the graph read chose it, for a failure (Proposal R1.14). */
export interface NodeBox extends GraphBox {
  how: string;
}

/** One pair box as a failure writes it: its geometry and how it was chosen, or why it is missing. */
function boxText(b: GraphBox | NodeBox | undefined, missing: string | undefined): string {
  if (!b) return missing ? `no node box (${missing})` : 'no node box';
  const geometry = `${px(b.x)},${px(b.y)} ${px(b.width)}×${px(b.height)}`;
  return 'how' in b && b.how ? `${geometry} (${b.how})` : geometry;
}

/**
 * The geometry half of an R9.3 failure (Proposal R1.14): the two node boxes of the pair, in the
 * pair's order and rounded to whole pixels as `x,y w×h`, each followed in parentheses by how it
 * was chosen when the box carries that (`NodeBox.how`); a node that was not found is "no node box",
 * followed by its reason from `missing` when one is given. Then how many segments were read, and up
 * to `EDGE_ENDS_MAX` segments whose ends touch neither pair box or only one of them, as
 * `<tag> (x1,y1)→(x2,y2)`, then how many more there were. A segment that touches both pair boxes
 * but does not count (it also reaches another node, or one box at both ends) is not listed, since
 * its ends do reach the two nodes.
 */
export function edgeEndsDetail(
  pairBoxes: [GraphBox | NodeBox | undefined, GraphBox | NodeBox | undefined],
  segments: GraphSegment[],
  tol = EDGE_END_TOLERANCE_PX,
  missingWhy: [string | undefined, string | undefined] = [undefined, undefined],
): string {
  const boxes = `node boxes ${boxText(pairBoxes[0], missingWhy[0])} and ${boxText(pairBoxes[1], missingWhy[1])}`;
  if (!segments.length) return `${boxes}; no segments read`;
  const reaches = (s: GraphSegment, b: GraphBox | undefined) => !!b && (endTouches(s.from, b, tol) || endTouches(s.to, b, tol));
  const missing = segments.filter((s) => !(reaches(s, pairBoxes[0]) && reaches(s, pairBoxes[1])));
  const read = `${segments.length} ${segments.length === 1 ? 'segment' : 'segments'} read`;
  if (!missing.length) return `${boxes}; ${read}; none misses a node box`;
  const shown = missing.slice(0, EDGE_ENDS_MAX).map((s) => `${s.tag} ${pointText(s.from)}→${pointText(s.to)}`);
  const more = missing.length - shown.length;
  return `${boxes}; ${read}; ends missing a node box (±${tol} px): ${shown.join(', ')}${more ? ` …(${more} more)` : ''}`;
}

/**
 * One element the R9.3 marker read found in, or attached to, a dependent's node box (Proposal R9.3:
 * closed blockers collapse into a small marker on their dependent that can be expanded).
 */
export interface MarkerItem {
  /** The explicit `role`, else the implicit role of its tag (`button`, `link`, …), else `<tag>`. */
  role: string;
  /** Its accessible name: `aria-label`, `aria-labelledby`, `title` or an SVG `<title>`; for a control, its content when it has none. */
  name: string;
  /** The text it draws: a control's whole drawn text, another element's own drawn text nodes. */
  text: string;
  /** Whether it is a control: a `button` or `summary`, an element with `aria-expanded` or `aria-haspopup`, or `[role=button|switch|tab|menuitem]`, and never a link or inside one. */
  control: boolean;
  /** Whether it is an `a[href]` or lies inside one; such an item is never clicked. */
  link?: boolean;
  /** Whether it lies inside the node's element or is drawn attached to its box. */
  place: 'inside' | 'attached';
  /** The item's centre in viewport pixels, where it is hovered when it has no safe point. */
  centre: [number, number];
  /** A viewport point that hits the item (or a descendant) and no link, so a click there acts on the item alone; absent when there is none. */
  at?: [number, number];
  /** Why it counts as attached, for a failure. */
  why?: string;
}

/** One place the closed blocker's number or title appears on the page, and how it is shown. */
export interface CSighting {
  /** How it is shown: `drawn text <tag> w×h`, `hidden text <tag> w×h`, `tooltip`, or `accessible name of <tag>`. */
  how: string;
  /** Where: `inside B's node`, `attached to B`, `in #N's node` or `elsewhere`. */
  where: string;
}

/** One read of a dependent's node for its collapsed closed-blocker marker (see `markerRead` in views.ts). */
export interface MarkerRead {
  /** The dependent's node box from the graph read, with how it was chosen. */
  box?: NodeBox;
  /** Why the dependent has no node element: the graph read's reason, or that its box matched no element. */
  boxMissing?: string;
  /** The items inside the node, then those attached to it, in document order. */
  items: MarkerItem[];
  /** The node's drawn text. */
  text: string;
  /** Where the closed blocker appears on the page. */
  c: CSighting[];
  /** The read joined, so a later read can tell whether any of it changed. */
  sig: string;
  /** Set when the page could not be read at all: the read's own error. */
  error?: string;
}

/**
 * Wording that marks closed or hidden blockers in a marker's accessible name or drawn text, such as
 * "1 closed", "closed blocker", "hidden", "collapsed", "+1" or "2 more" (Proposal R9.3 fixes no
 * wording, so no one exact string is required).
 */
export const MARKER_NAME = /closed|hidden|collapsed|blocker|\+\s*\d+|\d+\s*more/i;

/** What expanding a chosen marker does: click a control at its safe point, or hover anything else. */
export interface ChosenMarker {
  item: MarkerItem;
  act: 'click' | 'hover';
}

/**
 * Chooses the collapsed closed-blocker marker among a dependent's items: the first whose name or
 * drawn text matches `MARKER_NAME`, looking at controls inside the node, then controls attached to
 * it, then other elements inside, then other elements attached. A control with a safe point is
 * clicked; anything else (a non-control, a control whose every point lands in a link, or a link)
 * is only hovered, so expanding a marker never follows a link off the Dashboard.
 */
export function chooseClosedMarker(items: MarkerItem[]): ChosenMarker | undefined {
  const marks = (i: MarkerItem) => MARKER_NAME.test(i.name) || MARKER_NAME.test(i.text);
  const control = (i: MarkerItem) => i.control && !i.link;
  const order: ((i: MarkerItem) => boolean)[] = [
    (i) => control(i) && i.place === 'inside',
    (i) => control(i) && i.place === 'attached',
    (i) => !control(i) && i.place === 'inside',
    (i) => !control(i) && i.place === 'attached',
  ];
  for (const step of order) {
    const item = items.find((i) => step(i) && marks(i));
    if (item) return { item, act: control(item) && item.at ? 'click' : 'hover' };
  }
  return undefined;
}

/** A fixture as a marker failure names it: its key, number and repository (`owner/name`). */
export interface MarkerEnd {
  key: string;
  number: number;
  repo: string;
}

/** How many items and C sightings an R9.3 marker failure lists before it counts the rest. */
export const MARKER_ITEMS_MAX = 20;
/** How much of the dependent's drawn text an R9.3 marker failure quotes. */
export const MARKER_TEXT_MAX = 300;

/** A marker item as a failure names it: `role "name"`, its drawn text when that differs, and why it is attached. */
export function markerItemText(i: MarkerItem): string {
  const name = i.name || i.text;
  const text = i.text && i.text !== name ? ` showing ${quote(i.text, 60)}` : '';
  return `${i.role} ${quote(name, 60)}${text}${i.why ? ` (${i.why})` : ''}`;
}

const capped = (parts: string[], max = MARKER_ITEMS_MAX) => {
  const more = parts.length - max;
  return parts.slice(0, max).join(', ') + (more > 0 ? ` …(${more} more)` : '');
};

/**
 * What the repo view's R9.3 marker check expects and reports when no collapsed closed-blocker
 * marker is found on the dependent `b` for its closed blocker `c` (Proposal R1.14: a failure names
 * its own cause). A failed read reports only its error. A dependent without a node reports why.
 * Otherwise the failure names the node's box and how it was chosen, the controls inside it and
 * the items attached to it, its drawn text, and every place C's number or title appears and how,
 * or that it appears nowhere, so a wrong node, a marker drawn another way and a missing marker can
 * be told apart.
 */
export function closedMarkerFailure(read: MarkerRead, b: MarkerEnd, c: MarkerEnd, viewed: string): { expected: string; detail: string } {
  const ref = (e: MarkerEnd) => (sameRepo(e.repo, viewed) ? `#${e.number}` : `${e.repo}#${e.number}`);
  const expected = `a collapsed closed-blocker marker on ${b.key} (${ref(b)}) that lists ${c.key} (${ref(c)})`;
  if (read.error !== undefined) return { expected, detail: edgeLikeDetail([], read.error) };
  if (!read.box) return { expected, detail: `${b.key}: no node (${read.boxMissing ?? 'no reason read'})` };
  const inside = read.items.filter((i) => i.place === 'inside' && i.control);
  const attached = read.items.filter((i) => i.place === 'attached');
  const seen = read.c.map((s) => `${s.how} ${s.where}`);
  const detail = [
    `${b.key}'s node ${boxText(read.box, undefined)}`,
    `controls inside: ${inside.length ? capped(inside.map(markerItemText)) : 'none'}`,
    `attached: ${attached.length ? capped(attached.map(markerItemText)) : 'none'}`,
    `text: ${read.text ? quote(read.text, MARKER_TEXT_MAX) : 'none'}`,
    `${c.key} (${ref(c)}): ${seen.length ? capped(seen) : 'nowhere on the page'}`,
  ].join('; ');
  return { expected, detail };
}
