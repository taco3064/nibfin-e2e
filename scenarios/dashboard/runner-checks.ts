// Pure checks of the Station view (Proposal R9.1, R9.5, R9.17, R9.18, R9.23): what it shows against
// what `gh nibfin status --json`, nibfin-host's logs and Podman's events say. No network, no browser.
import { redact as redactTokens } from '../lib/check.ts';
import type { Check } from '../lib/check.ts';
import { LIGHT_STAGES } from '../lib/containers.ts';
import type { JobContainer } from '../lib/containers.ts';
import { errorLine, hostText, judgeHostSource, parseHostStatus, settingsWorker, workerRecords } from '../lib/host-status.ts';
import type { HostStatus, SettingsRead, StatusError } from '../lib/host-status.ts';
import { describeJob } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import { countNear, LIGHTS, quote, redact, seconds } from './checks.ts';

// ---- Rows of the Station view and of the Live page -------------------------------

export const ROW_TIME = /\b\d{1,2}:\d{2}\b|\b\d+\s?(s|m|min)\b/;
export const issueRef = (n: number) => new RegExp(`#${n}\\b`);
/** The elements a row of a list may be. */
export const RUNNER_ROW = 'li, [role="row"], [role="listitem"], article';

/**
 * One element that may be a row of a list, as read: its whitespace-collapsed text and its
 * `aria-current` step text ('' when it has none). `within` is the index of the nearest other row
 * around it, when there is one. `link` is present only when the read was given an Issue URL: whether
 * the row holds a link to that Issue.
 */
export interface RunnerRow {
  text: string;
  stage: string;
  within?: number;
  link?: boolean;
}

export type SlotState = 'idle' | 'busy' | 'offline';
const STATE_WORD = /\b(idle|busy|offline)\b/gi;
const SHAPE_STAGE = /\bshape\b/i;
const STAGE_WORD = /\b(request|scope|shape|deliver|accept|review|merge|closure)\w*/i;

/** The distinct state words (idle, busy, offline) a text holds, lowercased, in order of first appearance. */
export function stateWords(text: string): SlotState[] {
  return [...new Set((text.match(STATE_WORD) ?? []).map((w) => w.toLowerCase() as SlotState))];
}

/** A standalone commit sha: 7–40 hex characters with a digit and a letter a–f, not joined to other word characters or `-`. */
const COMMIT_REF = /(?<![\w-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w-])/i;

/**
 * Whether a row's text is a row of the Worker's queued and running jobs rather than a local Runner
 * slot (Proposal R5.43, R9.17). A job row names its work (an Issue `#n` or a commit) first and then
 * its stage, host and waiting reason, so a host's idle/busy/offline word comes after the work. A
 * local slot row puts its state word before its work, and an Issue title, which follows the work,
 * cannot move either "first". The test uses no job-state or waiting-reason words, which a title may hold.
 */
export function jobListRow(text: string): boolean {
  const at = (re: RegExp) => {
    const i = text.search(re);
    return i < 0 ? Infinity : i;
  };
  const work = Math.min(at(/#\d+/), at(COMMIT_REF));
  const state = at(STATE_WORD);
  return work !== Infinity && state !== Infinity && work < state;
}

type StatedRow = RunnerRow & { state: SlotState; at: number };

/**
 * The rows with exactly one distinct state word and no row with a state word inside them, job-list
 * rows included. A wider element around several slots, a legend, the timeline's lanes and the guide's
 * steps are none. `at` is the row's index in `rows`.
 */
export function statedRows(rows: RunnerRow[]): StatedRow[] {
  const stated = rows.map((r) => stateWords(r.text));
  const around = new Set<number>();
  rows.forEach((r, i) => {
    if (!stated[i]?.length) return;
    for (let at = r.within; at !== undefined; at = rows[at]?.within) around.add(at);
  });
  return rows.flatMap((r, i) => {
    const [state, ...more] = stated[i] as SlotState[];
    return state === undefined || more.length || around.has(i) ? [] : [{ ...r, state, at: i }];
  });
}

/** The rows that each stand for one local Runner slot: the stated rows that are not Worker job-list rows. */
export const slotRows = (rows: RunnerRow[]): StatedRow[] => statedRows(rows).filter((r) => !jobListRow(r.text));

/** What one judge of a read found: the text of the row it judged, if any, and what missed. */
export interface RowsVerdict {
  row?: string;
  misses: string[];
}

/** One read of the rows: when it started and ended, what it judged, or the error it threw, which counts as not seen. */
export interface JudgeRead extends RowsVerdict {
  startedAt: number;
  endedAt: number;
  error?: string;
}

const matched = (r: JudgeRead) => r.error === undefined && !r.misses.length;

/** Reads once and judges the read. Never throws. */
export async function judgeRows<T = RunnerRow[]>(
  read: () => Promise<T>,
  judge: (read: T) => RowsVerdict,
  now: () => number,
): Promise<JudgeRead> {
  const startedAt = now();
  try {
    const verdict = judge(await read());
    return { startedAt, endedAt: now(), ...verdict };
  } catch (e) {
    return { startedAt, endedAt: now(), misses: [], error: (e as Error).message };
  }
}

/**
 * Judges a read at least once and until `deadline` passed, `everyMs` apart, each time on a fresh
 * read that is recorded in `reads`. Returns when the read that matched ended, undefined when none
 * did. The clock and sleep are injected so the window can be tested without real waiting.
 */
export async function rowsWithin<T = RunnerRow[]>(o: {
  read: () => Promise<T>;
  judge: (read: T) => RowsVerdict;
  deadline: number;
  everyMs: number;
  reads: JudgeRead[];
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<number | undefined> {
  for (;;) {
    const r = await judgeRows(o.read, o.judge, o.now);
    o.reads.push(r);
    if (matched(r)) return r.endedAt;
    if (o.now() > o.deadline) return undefined;
    await o.sleep(o.everyMs);
  }
}

// ---- What the Station view shows now (R9.5, R9.23) -----------------------------------

/** The part of the Station view that changes while a job runs: the Concurrent jobs card and the Running jobs items. */
export interface StationRead {
  /** The text of the "Concurrent jobs" region; undefined when the view draws none. */
  count?: string;
  /** The items of the "Running jobs" list. */
  running: RunnerRow[];
}

const COUNT_TEXT = /(\d+)\s+busy of\s+(\d+)/i;

/** The busy and total counts a Concurrent jobs card states, if it states them. */
export function shownCount(count: string | undefined): { busy: number; total: number } | undefined {
  const m = count === undefined ? null : COUNT_TEXT.exec(count);
  return m ? { busy: Number(m[1]), total: Number(m[2]) } : undefined;
}

/** The Running jobs item that names `#n`, if one is shown. */
export const runningItem = (read: StationRead, n: number) => read.running.find((r) => issueRef(n).test(r.text));

/**
 * Whether the Station view shows the station busy with `#n`: at least one busy job in the count, and
 * one Running jobs item with the Issue, its Shape stage and a time (Proposal R9.5, R9.23).
 */
export function stationBusy(read: StationRead, n: number): RowsVerdict {
  const misses: string[] = [];
  const shown = shownCount(read.count);
  if (!shown) misses.push(read.count === undefined ? 'no Concurrent jobs card is shown' : `the Concurrent jobs card has no count: ${quote(read.count)}`);
  else if (shown.busy < 1) misses.push(`the count shows ${shown.busy} busy of ${shown.total}`);
  const item = runningItem(read, n);
  if (!item) return { misses: [...misses, `no Running jobs item names #${n}`] };
  const stage = item.stage || STAGE_WORD.exec(item.text)?.[0];
  if (!SHAPE_STAGE.test(item.stage || item.text)) misses.push(`stage not Shape (read: ${stage ? `"${stage}"` : 'none'})`);
  if (!ROW_TIME.test(item.text)) misses.push('no time');
  return { row: item.text, misses };
}

/** Whether the Station view shows `0 busy of <total>` and no Running jobs item for `#n` (Proposal R9.23). */
export function stationIdle(read: StationRead, n: number, total: number): RowsVerdict {
  const misses: string[] = [];
  const shown = shownCount(read.count);
  if (!shown) misses.push(read.count === undefined ? 'no Concurrent jobs card is shown' : `the Concurrent jobs card has no count: ${quote(read.count)}`);
  else if (shown.busy !== 0 || shown.total !== total) misses.push(`the count shows ${shown.busy} busy of ${shown.total}, expected 0 busy of ${total}`);
  const named = runningItem(read, n);
  if (named) misses.push(`a Running jobs item holds #${n}`);
  return { ...(named ? { row: named.text } : {}), misses };
}

// ---- The Station view against status (R9.5, R9.17) -------------------------------

/** One provider's login as status lists it (`host.providers[]`). */
export interface ProviderLogin {
  provider: string;
  loggedIn: boolean;
  error?: StatusError;
}

/** The memory budget status gives (`host.memory.budget`, Proposal R6.2): which memory limits the station, in KB. */
export interface MemoryBudget {
  kind: 'slice' | 'dedicated' | 'machine' | 'none';
  limitKB: number;
  usedKB: number;
  /** The name of the slice, for kind `slice`. */
  slice?: string;
  error?: StatusError;
}

/** `host.memory` of status. It is absent when the host's memory was not read. */
export interface StationMemory {
  budget?: MemoryBudget;
  totalKB?: number;
  availableKB?: number;
  error?: StatusError;
}

/** The parts of one `gh nibfin status --json` the Station view is judged by. */
export interface StationStatus {
  status: HostStatus;
  providers: ProviderLogin[];
  /** The names status gives the machine or host that runs Podman (`host.host`). */
  host: string[];
  memory?: StationMemory;
  /** When this status was read (ms), the end of the 24 hours the chart covers. */
  at: number;
}

const BUDGET_KINDS: readonly string[] = ['slice', 'dedicated', 'machine', 'none'];

const isError = (v: unknown): v is StatusError =>
  typeof v === 'object' && v !== null && typeof (v as StatusError).code === 'string' && typeof (v as StatusError).message === 'string';

function memoryOf(raw: unknown): StationMemory | undefined {
  if (raw === undefined || raw === null) return undefined;
  const at = 'host.memory';
  const bad = (field: string, want: string) => new Error(`gh nibfin status --json: ${at}.${field} is missing or not ${want}`);
  const m = raw as Record<string, unknown>;
  const num = (v: unknown, field: string) => {
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw bad(field, 'a number');
    return v;
  };
  const error = (v: unknown, field: string) => {
    if (v === undefined) return undefined;
    if (!isError(v)) throw bad(field, 'an error with code and message');
    return v;
  };
  let budget: MemoryBudget | undefined;
  if (m.budget !== undefined && m.budget !== null) {
    const b = m.budget as Record<string, unknown>;
    const failed = error(b.error, 'budget.error');
    if (typeof b.kind !== 'string' || !BUDGET_KINDS.includes(b.kind)) throw bad('budget.kind', 'slice, dedicated, machine or none');
    const limitKB = num(b.limitKB, 'budget.limitKB');
    const usedKB = num(b.usedKB, 'budget.usedKB');
    if (!failed && (limitKB === undefined || usedKB === undefined)) throw bad('budget', 'a budget with limitKB and usedKB');
    if (b.slice !== undefined && typeof b.slice !== 'string') throw bad('budget.slice', 'a string');
    budget = {
      kind: b.kind as MemoryBudget['kind'],
      limitKB: limitKB ?? 0,
      usedKB: usedKB ?? 0,
      ...(b.slice === undefined ? {} : { slice: b.slice }),
      ...(failed ? { error: failed } : {}),
    };
  }
  return {
    ...(budget ? { budget } : {}),
    totalKB: num(m.totalKB, 'totalKB'),
    availableKB: num(m.availableKB, 'availableKB'),
    error: error(m.error, 'error'),
  };
}

/**
 * Reads a parsed `gh nibfin status --json`; a provider without a login state or a malformed memory
 * budget throws, so neither is ever taken for logged out or for no budget. `at` is when it was read.
 */
export function stationStatusOf(doc: unknown, at: number = Date.now()): StationStatus {
  const { host } = doc as {
    host: { providers?: ProviderLogin[] | null; host?: { describe?: string; machine?: string }; memory?: unknown };
  };
  const providers = (host.providers ?? []).map((p) => {
    if (typeof p.provider !== 'string' || typeof p.loggedIn !== 'boolean')
      throw new Error(`gh nibfin status --json: host.providers holds ${JSON.stringify(p)}, not a provider with its login state`);
    return p;
  });
  const memory = memoryOf(host.memory);
  return {
    status: parseHostStatus(JSON.stringify(doc)),
    providers,
    host: [host.host?.machine, host.host?.describe].filter((x): x is string => x !== undefined && x !== ''),
    ...(memory ? { memory } : {}),
    at,
  };
}

/**
 * Whether the Dashboard counts the station as online: nibfin-host's service is active, activating
 * or reloading, and its link to the Worker is connected. It mirrors the Dashboard's own rule (the
 * `hostOnline` of gh-nibfin's `dashboard/src/lib/nibfin.ts`), which decides the `Offline` tag of the
 * Concurrent jobs card and the `· offline` of the summary tile. It is looser than `downProblem`,
 * which counts activating and reloading as down because it asks whether jobs can run now.
 */
export function stationOnline(status: HostStatus): boolean {
  const h = status.nibfinHost;
  return ['active', 'activating', 'reloading'].includes(h?.service ?? '') && h?.link?.state === 'connected';
}

/** The stages that never take one of the station's concurrent jobs (Proposal R5.94). */
const UNCOUNTED_STAGES: readonly string[] = ['route', 'finish', 'verify'];

/** The running jobs that take one of the station's concurrent jobs, as the Running jobs list shows them. */
export const runningJobs = (status: HostStatus) =>
  (status.nibfinHost?.jobs ?? []).filter((j) => j.state === 'running' && !UNCOUNTED_STAGES.includes(j.stage));

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The most agent jobs of this station running at once in the 24 hours before `at` (Proposal R9.5,
 * R4.58): the first Worker's finished records of host `nibfinHost.name`, plus the station's running
 * jobs from their start until `at`; `route`, `finish` and `verify` stages are left out. A job that
 * ends at the moment another starts does not overlap it. Throws as `workerRecords` does when the
 * records cannot be read.
 */
export function peakOf(status: HostStatus, at: number): number {
  const w = status.workers[0];
  const name = status.nibfinHost?.name;
  const spans: [number, number][] = [];
  const add = (start: string, end: number) => {
    const from = Math.max(Date.parse(start), at - DAY_MS);
    const to = Math.min(end, at);
    if (Number.isFinite(from) && to > from) spans.push([from, to]);
  };
  if (w)
    for (const r of workerRecords(status, w))
      if (name !== undefined && r.host === name && !UNCOUNTED_STAGES.includes(r.stage)) add(r.startedAt, Date.parse(r.endedAt));
  for (const j of runningJobs(status)) add(j.startedAt, at);
  const edges = spans.flatMap(([from, to]) => [
    [from, 1],
    [to, -1],
  ] as [number, number][]);
  // At one instant the ends come before the starts.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let peak = 0;
  for (const [, d] of edges) peak = Math.max(peak, (now += d));
  return peak;
}

/** The memory meter as read: its attributes and the text it and its parent show. */
export interface MeterRead {
  label: string;
  valueNow: string | null;
  valueText: string | null;
  /** The meter's own visible text and its parent's, which hold the "<used> GiB used of <limit> GiB · <kind>" line. */
  text: string;
}

/**
 * One read of the Station view: its whole text, the text of each provider's section by provider, the
 * Concurrent jobs and Last 24 hours regions (undefined when absent), the Running jobs items and the
 * memory meter (undefined when there is none).
 */
export interface StationViewRead extends StationRead {
  text: string;
  sections: Record<string, string | undefined>;
  chart?: string;
  meter?: MeterRead;
}

/** KB as the Dashboard shows memory: GiB. */
export const gib = (kb: number) => kb / (1024 * 1024);

/** Whether a shown GiB number is `kb` at the one decimal the Dashboard shows. */
const sameGib = (shown: number, kb: number) => Math.abs(shown - gib(kb)) <= 0.051;

/** The part of `text` that starts at each mention of `name`, at most `max` characters. */
const after = (text: string, name: string, max: number) => {
  const out: string[] = [];
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + name.length))
    out.push(text.slice(i + name.length, i + name.length + max));
  return out;
};

const LOGGED_IN = /\b(logged|signed) in\b/i;
const NOT_LOGGED_IN = /\bnot (logged|signed) in\b|\b(logged|signed) out\b/i;

/** One thing the Station view must show, and why one status read does not agree with it. */
type ViewCheck = { rule: 'R9.5' | 'R9.17'; problem: (v: StationViewRead, s: StationStatus) => string | undefined };

const hostAndWorker: ViewCheck = {
  rule: 'R9.17',
  problem: ({ text }, { status, host }) => {
    const out: string[] = [];
    if (!(host.length ? host.some((h) => text.includes(h)) : /podman/i.test(text)))
      out.push(`the podman machine or host is not shown (${host.join(', ') || 'podman'})`);
    const h = status.nibfinHost;
    if (!h?.name) out.push(`status names no nibfin-host: ${hostText(status)}`);
    else {
      const { good, bad } = LIGHTS.worker;
      const near = after(text, h.name, 120);
      const connected = h.link?.state === 'connected';
      if (!near.length) out.push(`nibfin-host ${h.name} is not shown`);
      else if (!near.some((t) => (good.test(t) && !bad.test(t)) === connected))
        out.push(`nibfin-host ${h.name} with link ${h.link?.state ?? 'none'} is followed by ${near.map((t) => quote(t, 120)).join(', ')}`);
    }
    if (!status.workers.length) out.push(`status lists no Worker${status.error ? ` (${errorLine(status.error)})` : ''}`);
    const urls = status.workers.map((w) => w.url.replace(/\/$/, ''));
    for (const w of status.workers) {
      const url = w.url.replace(/\/$/, '');
      const parts = after(text, url, 400).map((t) => {
        const ends = urls.map((u) => t.indexOf(u)).filter((i) => i >= 0);
        return t.slice(0, Math.min(t.length, ...ends));
      });
      const e = w.queueError;
      const queued = parts.map((t) => countNear(t, /queued/i));
      if (!parts.length) out.push(`the Worker ${url} is not shown`);
      else if (w.queue) {
        if (!queued.includes(w.queue.queued))
          out.push(`the Worker ${url} shows ${queued.map((q) => q ?? 'no count').join(', ')} next to queued, status has ${w.queue.queued}`);
      } else if (!e) out.push(`the queue of the Worker ${url} could not be judged: status reports none and no error`);
      else if (!parts.some((t) => t.includes(e.code)))
        out.push(`the Worker ${url} does not say why its queue is unread (${errorLine(e)})`);
    }
    return out.length ? out.join('; ') : undefined;
  },
};

const logins: ViewCheck = {
  rule: 'R9.17',
  problem: (v, { providers }) => {
    if (!providers.length) return 'status lists no provider login';
    const out = providers.flatMap((p) => {
      const t = v.sections[p.provider];
      if (t === undefined) return [`no section of ${p.provider} is shown`];
      if (p.error) return t.includes(p.error.code) ? [] : [`${p.provider} does not show ${errorLine(p.error)}: ${quote(t)}`];
      const shown = NOT_LOGGED_IN.test(t) ? false : LOGGED_IN.test(t) ? true : undefined;
      return shown === p.loggedIn
        ? []
        : [`${p.provider} is ${p.loggedIn ? 'logged in' : 'not logged in'} in status and shows ${quote(t)}`];
    });
    return out.length ? out.join('; ') : undefined;
  },
};

/** What the Concurrent jobs card and its count must say for one status read (Proposal R9.5, R5.79). */
const count: ViewCheck = {
  rule: 'R9.5',
  problem: (v, { status }) => {
    const h = status.nibfinHost;
    if (!h?.installed || !h.shared) return `status could not give the station's concurrent jobs: ${hostText(status)}`;
    const { total, busy } = h.shared;
    if (total === 0 && !h.jobs.some((j) => j.state === 'running')) {
      return v.count === undefined ? undefined : `the view shows a Concurrent jobs card (${quote(v.count)}) for a station of 0 concurrent jobs`;
    }
    if (v.count === undefined) return `no Concurrent jobs card is shown, status has ${busy} busy of ${total}`;
    const out: string[] = [];
    const shown = shownCount(v.count);
    if (!shown) out.push(`the Concurrent jobs card does not say "<busy> busy of <total>": ${quote(v.count)}`);
    else if (shown.busy !== busy || shown.total !== total)
      out.push(`the Concurrent jobs card shows ${shown.busy} busy of ${shown.total}, status has ${busy} busy of ${total}`);
    if (h.jobsAuto !== undefined && !(h.jobsAuto ? /\bautomatic\b/i : /\bfixed\b/i).test(v.count))
      out.push(`the card does not say ${h.jobsAuto ? 'Automatic' : 'Fixed'}: ${quote(v.count)}`);
    const offline = /\boffline\b/i.test(v.count);
    if (offline === stationOnline(status))
      out.push(
        `the card ${offline ? 'shows' : 'does not show'} Offline, status has service ${h.service ?? 'unknown'} and link ${h.link?.state ?? 'none'}, so the station is ${stationOnline(status) ? 'online' : 'offline'}`,
      );
    return out.length ? out.join('; ') : undefined;
  },
};

/** Every running job of the station, and no other, is an item of the Running jobs list with its Issue, stage and a time. */
const running: ViewCheck = {
  rule: 'R9.5',
  problem: (v, { status }) => {
    if (!status.nibfinHost?.installed) return `status could not give the running jobs: ${hostText(status)}`;
    const left = [...v.running];
    const out: string[] = [];
    for (const j of runningJobs(status)) {
      const at = left.findIndex(
        (r) =>
          (j.issue === undefined ? r.text.includes(j.repo) : issueRef(j.issue).test(r.text)) &&
          new RegExp(`\\b${j.stage}\\b`, 'i').test(r.stage || r.text) &&
          ROW_TIME.test(r.text),
      );
      if (at < 0) out.push(`no Running jobs item shows ${j.stage} of ${j.repo}${j.issue === undefined ? '' : `#${j.issue}`} with its stage and a time`);
      else left.splice(at, 1);
    }
    for (const r of left) out.push(`a Running jobs item is no running job of status: ${quote(r.text)}`);
    return out.length ? out.join('; ') : undefined;
  },
};

const GIB_LINE = /([\d.]+)\s*GiB\s+used\s+of\s+([\d.]+)\s*GiB/i;

/** The kind of memory limit as the meter's text names it. */
function kindProblem(b: MemoryBudget, text: string): string | undefined {
  const named: Record<MemoryBudget['kind'], RegExp> = {
    slice: b.slice ? new RegExp(b.slice.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : /slice/i,
    dedicated: /dedicated/i,
    machine: /podman machine/i,
    none: /not limited/i,
  };
  return named[b.kind].test(text) ? undefined : `the meter does not name the budget kind ${b.kind}${b.slice ? ` (${b.slice})` : ''}`;
}

/** The memory budget gauge: label, limit, kind and level, or the error that replaces it (Proposal R6.2, R9.5, R9.34). */
const memory: ViewCheck = {
  rule: 'R9.5',
  problem: (v, { memory: m }) => {
    if (!m) return undefined;
    const failed = m.budget?.error ?? m.error;
    if (failed) {
      if (v.meter) return `status reports ${errorLine(failed)} for the memory, and the view shows a meter: ${quote(`${v.meter.label} ${v.meter.text}`)}`;
      return v.text.includes(failed.code) ? undefined : `the view does not show why the memory is unread (${errorLine(failed)})`;
    }
    const b = m.budget;
    if (!v.meter) return `no memory meter is shown, status has ${b ? `a ${b.kind} budget of ${gib(b.limitKB).toFixed(1)} GiB` : `a host memory of ${m.totalKB === undefined ? 'unknown size' : `${gib(m.totalKB).toFixed(1)} GiB`}`}`;
    const out: string[] = [];
    const label = v.meter.label.trim();
    if (!(b ? /^memory budget$/i : /^host memory$/i).test(label)) out.push(`the meter is labelled "${label}", expected "${b ? 'Memory budget' : 'Host memory'}"`);
    const t = [v.meter.valueText, v.meter.text].filter(Boolean).join(' ');
    const line = GIB_LINE.exec(t);
    const limitKB = b ? b.limitKB : m.totalKB;
    if (!line) out.push(`the meter does not say "<used> GiB used of <limit> GiB": ${quote(t)}`);
    else if (limitKB !== undefined && !sameGib(Number(line[2]), limitKB))
      out.push(`the meter limit is ${line[2]} GiB, status has ${gib(limitKB).toFixed(1)} GiB`);
    if (b) {
      const kind = kindProblem(b, t);
      if (kind) out.push(`${kind}: ${quote(t)}`);
    }
    const now = v.meter.valueNow;
    if (now === null ? b !== undefined && b.kind !== 'none' : !/^\d+$/.test(now) || Number(now) > 100)
      out.push(`aria-valuenow of the meter is ${now === null ? 'missing' : `"${now}"`}, not a whole number from 0 to 100`);
    return out.length ? out.join('; ') : undefined;
  },
};

const PEAK = /\bpeak\s+(\d+)\s+jobs?\s+at once\b/i;
const NO_JOB = /\bno job of this station\b/i;

/** The peak a Last 24 hours card states ("Peak N job(s) at once", or 0 for "No job of this station"); undefined when it states none. */
export function shownPeak(chart: string | undefined): number | undefined {
  if (chart === undefined) return undefined;
  const m = PEAK.exec(chart);
  return m ? Number(m[1]) : NO_JOB.test(chart) ? 0 : undefined;
}

/** The Last 24 hours card: the peak of concurrent jobs from the Worker's records, or why they are unread (Proposal R4.58, R9.5). */
const chart: ViewCheck = {
  rule: 'R9.5',
  problem: (v, s) => {
    if (v.chart === undefined) return 'no Last 24 hours card is shown';
    const w = s.status.workers[0];
    let want: number;
    try {
      want = peakOf(s.status, s.at);
    } catch (error) {
      const code = w?.statusError?.code;
      const said = code ? v.chart.includes(code) : /not available/i.test(v.chart);
      return said ? undefined : `the Last 24 hours card does not say why the records are missing (${(error as Error).message}): ${quote(v.chart)}`;
    }
    const shown = shownPeak(v.chart);
    if (shown === undefined) return `the Last 24 hours card shows neither a peak nor "No job of this station": ${quote(v.chart)}`;
    return shown === want ? undefined : `the Last 24 hours card shows a peak of ${shown} job(s), the Worker's records and the running jobs give ${want}`;
  },
};

/**
 * Every way the Station view disagrees with status, as `<rule>: <what>`. The host may change while the
 * view is read, so each thing is judged against every read in `reads` and passes when it agrees with
 * one of them; otherwise the problem quotes each read's, once when they say the same.
 */
export function runnerViewProblems(v: StationViewRead, reads: StationStatus[]): string[] {
  return [count, running, memory, chart, hostAndWorker, logins].flatMap(({ rule, problem }) => {
    const found = reads.map((s) => problem(v, s));
    return found.includes(undefined) ? [] : [`${rule}: ${[...new Set(found)].join(' | and against the later status: ')}`];
  });
}

// ---- The Worker the view shows (R5.90) ---------------------------------------------

/**
 * Judges that the Station view and the status reads around it show the Worker in nibfin-host's settings
 * (Proposal R5.90).
 */
export function judgeViewWorker(
  c: Check,
  o: { text: string; reads: StationStatus[]; settings: SettingsRead; owner: string },
): void {
  const command = 'gh nibfin status --json beside the Station view';
  // The reads before and after the view usually have the same problem, which is then said once.
  const before = c.problems.length;
  for (const r of o.reads) judgeHostSource(c, command, r.status, o.settings, o.owner);
  c.problems.push(...new Set(c.problems.splice(before)));
  const set = settingsWorker(o.settings);
  // Only the URLs are quoted: the rest of the view can name private repositories.
  const urls = [...new Set(o.text.match(/https:\/\/[\w.-]+\.workers\.dev/g) ?? [])];
  if ('url' in set)
    c.that(
      o.text.includes(set.url.replace(/\/$/, '')),
      'R5.90',
      `the Station view does not show ${set.url}, the worker in nibfin-host's settings.json; the Worker URLs it shows: ${urls.join(', ') || 'none'}`,
    );
}

// ---- The guide without a station (R9.18) ------------------------------------------

export const GUIDE = ['setup', 'station add', 'init'] as const;
type GuideCommand = (typeof GUIDE)[number];

/** The command a guide step is about: the first one its text names. */
function guideCommand(step: string): GuideCommand | undefined {
  const m = /\b(set ?up|station add|add (?:\S+ )?stations?|init)\b/i.exec(step)?.[1]?.toLowerCase();
  if (m === undefined) return undefined;
  if (m === 'init') return 'init';
  return m.startsWith('set') ? 'setup' : 'station add';
}

/**
 * The commands of the setup guide in the order of its steps, from the lists a view shows (each as its
 * items' texts): the list that names the most of them is the guide, so a mention elsewhere on the page
 * does not count. Undefined when no list names two of them.
 */
export function guideSteps(lists: string[][]): GuideCommand[] | undefined {
  const named = lists.map((items) => items.flatMap((t) => guideCommand(t) ?? []));
  const best = named.sort((a, b) => new Set(b).size - new Set(a).size)[0];
  return best && new Set(best).size >= 2 ? best : undefined;
}

export const guideText = (steps: GuideCommand[] | undefined) => (steps ? steps.join(' → ') : 'no list of guide steps');

/** Whether the steps are `setup`, `station add` and `init`, each once and in this order. */
export const guideInOrder = (steps: GuideCommand[] | undefined) => guideText(steps) === guideText([...GUIDE]);

// ---- A job's local log (R9.5) -----------------------------------------------------

/** A log as compared: without terminal control sequences and other control characters, with whitespace collapsed. */
export function plainLog(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex -- terminal sequences are control characters
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, '')
      // eslint-disable-next-line no-control-regex -- the same for single ones; whitespace is collapsed below
      .replace(/[\x00-\x08\x0e-\x1f\x7f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** How many lines of a host log the Dashboard's log is compared with. */
const LOG_LINES = 10;

/** The first whole lines of a host log, as compared; '' when it has none yet. The last line may still be written. */
export function firstLogLines(hostLog: string): string {
  return hostLog
    .slice(0, hostLog.lastIndexOf('\n') + 1)
    .split('\n')
    .map(plainLog)
    .filter(Boolean)
    .slice(0, LOG_LINES)
    .join(' ');
}

/**
 * Why the open log dialog does not show the job's host log, whose first lines are `expected`, or
 * undefined when it does. Both texts hold agent output, so `secrets` (the run's secret values) and
 * token patterns are removed from them before they are cut, which leaves no part of a token.
 */
export function logProblem(expected: string, dialog: string, secrets: string[]): string | undefined {
  const shown = plainLog(dialog);
  if (shown.includes(expected)) return undefined;
  const safe = (text: string) => quote(redactTokens(redact(text, secrets)));
  return `the dialog shows ${safe(shown)}, not the first lines of the host log: ${safe(expected)}`;
}

// ---- Fixture E's job --------------------------------------------------------------

/** The containers of Issue `n` whose stage runs an agent, and so takes a slot, that started, oldest first. */
export function agentContainers(history: JobContainer[], n: number): (JobContainer & { startedAt: number })[] {
  return history
    .filter((c): c is JobContainer & { startedAt: number } => c.startedAt !== undefined)
    .filter((c) => c.issue === n && !LIGHT_STAGES.includes(c.stage ?? ''))
    .sort((a, b) => a.startedAt - b.startedAt);
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A Job container as failures name it. */
export function describeContainer(c: JobContainer): string {
  const started = c.startedAt === undefined ? 'started at an unknown time' : `started ${iso(c.startedAt)}`;
  const ended = c.endedAt === undefined ? '' : `, ended ${iso(c.endedAt)} with exit code ${c.exitCode ?? 'unknown'}`;
  return `${c.stage ?? 'no stage'} container ${c.container.slice(0, 12)} of ${c.repo ?? 'no repository'}${c.issue === undefined ? '' : `#${c.issue}`} (job ${c.job ?? 'unknown'}), ${started}${ended}`;
}

export const describeContainers = (cs: JobContainer[]) => cs.map(describeContainer).join(' | ') || 'none';

/**
 * That fixture E's job ended before the checks that need it busy were done, so they say nothing about
 * the product; undefined while it had not ended by then.
 */
export function endedEarly(c: JobContainer, checkedAt: number): string | undefined {
  if (c.endedAt === undefined || c.endedAt > checkedAt) return undefined;
  return `harness: fixture E's job ended at ${iso(c.endedAt)}, before the checks of a busy station were done at ${iso(checkedAt)}; nothing is asserted about the product (${describeContainer(c)})`;
}

/** What the jobs of fixture E's Issue were at one read, or the error that stopped the read. */
export interface EJobs {
  issue: number;
  jobs: IssueJob[];
  error?: string;
}

export function describeEJobs(e: EJobs): string {
  if (e.error !== undefined) return `the jobs of #${e.issue} could not be read: ${e.error}`;
  return e.jobs.map(describeJob).join(' | ') || `nibfin-host and the Worker know no job of #${e.issue}`;
}

/** The observed text when no agent-stage container of E started in the wait (Proposal R9.23, R1.14). */
export function jobStartMissing(o: { issue: number; waitedMs: number; containers: JobContainer[]; jobs: EJobs }): string {
  return [
    `no container of #${o.issue} with an agent stage started in ${seconds(o.waitedMs)}`,
    `Job containers of the execution repository since E was created: ${describeContainers(o.containers)}`,
    `E's jobs: ${describeEJobs(o.jobs)}`,
  ].join('; ');
}

// ---- Failure texts ----------------------------------------------------------------

/**
 * One read of the Station view for a failure: when, the text of its Concurrent jobs card, the items of
 * its Running jobs list (undefined when unreadable) and, without an item, a text excerpt.
 */
export interface RunnerRead {
  at: number;
  count?: string;
  rows: RunnerRow[] | undefined;
  error?: string;
  excerpt?: string;
}

/** The most rows and reads a failure lists. */
export const RUNNER_ROWS_MAX = 12;
const EXCERPT_MAX = 2000;

/**
 * The part of the Station view's text a failure quotes: from the first to 300 characters past the last
 * mention of `#n` or of a busy count, else its start; at most 2000 characters.
 */
export function runnerExcerpt(text: string, n: number): string {
  const t = text.replace(/\s+/g, ' ');
  const hits = [...t.matchAll(new RegExp(`#${n}\\b|\\bbusy of\\b`, 'gi'))].map((m) => m.index);
  const [first, last] = [hits[0], hits.at(-1)];
  if (first === undefined || last === undefined) return `(no #${n} or busy count in the view) ${t.slice(0, EXCERPT_MAX)}`;
  return t.slice(first, Math.min(last + 300, first + EXCERPT_MAX));
}

const shorten = (t: string) => (t.length > 300 ? `${t.slice(0, 300)}…` : t);

/**
 * One read of the Station view as a failure lists it: why it could not be read, its count, that it had
 * no Running jobs item, or each distinct item text once with the notes `note` gives it.
 */
function describeRows(read: RunnerRead, note: (row: RunnerRow) => string): string {
  if (read.rows === undefined) return `could not be read (${read.error ?? 'unknown error'})`;
  const excerpt = read.excerpt === undefined ? '' : `; view text: "${read.excerpt}"`;
  const count = read.count === undefined ? 'no Concurrent jobs card' : `Concurrent jobs "${shorten(read.count)}"`;
  if (!read.rows.length) return `${count}; no item in the Running jobs list${excerpt}`;
  // Nested elements may repeat their parent's text: each text is listed once.
  const unique = read.rows.filter((r, i, all) => all.findIndex((x) => x.text === r.text && x.link === r.link) === i);
  const items = unique.slice(0, RUNNER_ROWS_MAX).map((r, i) => `[${i + 1}] "${shorten(r.text)}" (${note(r)})`);
  const more = unique.length > RUNNER_ROWS_MAX ? ` … and ${unique.length - RUNNER_ROWS_MAX} more` : '';
  return `${count}; ${unique.length} distinct Running jobs item(s): ${items.join(' ')}${more}${excerpt}`;
}

const rowNote = (r: RunnerRow) =>
  `Issue ${[...new Set(r.text.match(/#\d+\b/g) ?? [])].join(' ') || 'none'}, time ${ROW_TIME.exec(r.text)?.[0] ?? 'none'}`;

/** Each read as `+a–+b s after <event>` with the row it judged and its verdict; the latest ones, with the count of the rest. */
export function describeJudgeReads(reads: JudgeRead[], from: number, event: string): string {
  if (!reads.length) return 'none';
  const at = (t: number) => `${t >= from ? '+' : '-'}${(Math.abs(t - from) / 1000).toFixed(1)}`;
  const shown = reads.slice(-RUNNER_ROWS_MAX);
  const skipped = reads.length - shown.length;
  const items = shown.map((r, i) => {
    const verdict = r.error !== undefined ? `failed: ${r.error}` : matched(r) ? 'matched' : `misses: ${r.misses.join(', ')}`;
    const row = r.row === undefined ? '' : ` "${shorten(r.row)}"`;
    return `[${skipped + i + 1}] ${at(r.startedAt)}–${at(r.endedAt)} s after ${event}${row} (${verdict})`;
  });
  return `${reads.length} read(s): ${skipped ? `${skipped} earlier read(s) not listed … ` : ''}${items.join(' ')}`;
}

/**
 * The observed text when the Station view did not show a change of E's container in time (Proposal
 * R9.23, R1.14): the container, every judge read timed from the event, the view as it was read last,
 * E's jobs and nibfin-host as status reports them.
 */
export function runnerPushMissed(o: {
  issue: number;
  container: JobContainer;
  /** The event the window starts at, and when Podman recorded it. */
  event: 'the container start' | 'the container end';
  eventAt: number;
  windowMs: number;
  reads: JudgeRead[];
  last: RunnerRead;
  jobs: EJobs;
  host: string;
  /** The rows matched, but the document was loaded again. */
  reloaded?: boolean;
}): string {
  return [
    o.reloaded ? "the count and items were seen but the Station view's document was reloaded" : `not shown within ${seconds(o.windowMs)}`,
    describeContainer(o.container),
    `reads: ${describeJudgeReads(o.reads, o.eventAt, o.event)}`,
    `Station view at ${iso(o.last.at)}: ${describeRows(o.last, rowNote)}`,
    `E's jobs: ${describeEJobs(o.jobs)}`,
    `status: ${o.host}`,
  ].join('; ');
}

/**
 * The observed text when fixture E's Issue element did not appear in the Station view while the station
 * was busy with it (Proposal R9.2, R1.14): how long the check waited, each distinct row with whether
 * it holds E's link, E's title and `#n`, and E's jobs.
 */
export function runnerIssueMissing(o: {
  issue: number;
  title: string;
  url: string;
  read: RunnerRead;
  waitedMs: number;
  boundMs: number;
  jobs: EJobs;
}): string {
  // Collapsed and case-insensitive, as the Issue selector engine compares titles.
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const yes = (b: boolean | undefined) => (b === undefined ? 'unknown' : b ? 'yes' : 'no');
  const note = (r: RunnerRow) =>
    `E's link: ${yes(r.link)}, E's title: ${yes(norm(r.text).includes(norm(o.title)))}, #${o.issue}: ${yes(issueRef(o.issue).test(r.text))}`;
  return [
    `no element with a link to ${o.url} and the title "${o.title}" was found within ${seconds(o.waitedMs)} (bound ${seconds(o.boundMs)})`,
    `Station view at ${iso(o.read.at)}: ${describeRows(o.read, note)}`,
    `E's jobs: ${describeEJobs(o.jobs)}`,
  ].join('; ');
}

// ---- The summary tile of the person view (R9.1) --------------------------------------

const TILE_COUNT = /(\d+)\s+concurrent jobs?\b[^\d]*?(\d+)\s+busy\b/i;
const TILE_NONE = /\bno station on this machine\b/i;
const TILE_GIB = /([\d.]+)\s*GiB\s+of\s+([\d.]+)\s*GiB/i;

/** Why the Station tile does not agree with one status read, or undefined when it does (Proposal R9.1, R6.2). */
function tileProblem(tile: string, { status, memory: m }: StationStatus): string | undefined {
  const h = status.nibfinHost;
  if (h?.installed === null) return `status could not give the station: ${hostText(status)}`;
  if (!h || h.installed === false || (h.shared && h.shared.total === 0))
    return TILE_NONE.test(tile) ? undefined : `the tile shows ${quote(tile)}, status has no station: ${hostText(status)}`;
  if (!h.shared) return `status could not give the station's concurrent jobs: ${hostText(status)}`;
  const out: string[] = [];
  const m2 = TILE_COUNT.exec(tile);
  if (!m2) out.push('the tile does not say "<total> concurrent jobs · <busy> busy"');
  else if (Number(m2[1]) !== h.shared.total || Number(m2[2]) !== h.shared.busy)
    out.push(`the tile shows ${m2[1]} concurrent jobs and ${m2[2]} busy, status has ${h.shared.total} and ${h.shared.busy}`);
  const offline = /\boffline\b/i.test(tile);
  if (offline === stationOnline(status))
    out.push(`the tile ${offline ? 'shows' : 'does not show'} offline, status has service ${h.service ?? 'unknown'} and link ${h.link?.state ?? 'none'}`);
  const failed = m?.budget?.error ?? m?.error;
  if (failed) {
    if (!tile.includes(failed.code)) out.push(`the tile does not show the memory error ${errorLine(failed)}`);
  } else if (m?.budget) {
    const line = TILE_GIB.exec(tile);
    if (!line) out.push('the tile does not say "<used> GiB of <limit> GiB" for the memory budget');
    else if (!sameGib(Number(line[2]), m.budget.limitKB))
      out.push(`the tile memory limit is ${line[2]} GiB, status has ${gib(m.budget.limitKB).toFixed(1)} GiB`);
  }
  return out.length ? out.join('; ') : undefined;
}

/**
 * Every way the person view's Station tile disagrees with status (Proposal R9.1): its concurrent jobs,
 * its busy count, `· offline` when the Dashboard counts the station offline, and the limit of the R6.2
 * memory budget. Judged against every read in `reads` like the view: one that agrees is enough.
 */
export function stationTileProblems(tile: string, reads: StationStatus[]): string[] {
  const found = reads.map((s) => tileProblem(tile, s));
  return found.includes(undefined) ? [] : [`R9.1: ${[...new Set(found)].join(' | and against the later status: ')}`];
}
