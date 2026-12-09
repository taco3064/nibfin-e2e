// Pure checks of the Runner view (Proposal R9.4, R9.5, R9.17, R9.18, R9.23): what it shows against
// what `gh nibfin status --json`, nibfin-host's logs and Podman's events say. No network, no browser.
import { redact as redactTokens } from '../lib/check.ts';
import type { Check } from '../lib/check.ts';
import { LIGHT_STAGES } from '../lib/containers.ts';
import type { JobContainer } from '../lib/containers.ts';
import { downProblem, errorLine, hostText, parseHostStatus, slotTotal, workerRecords } from '../lib/host-status.ts';
import type { HostStatus, StatusError } from '../lib/host-status.ts';
import { describeJob } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import { detectCloudflareLogin } from '../lib/worker-gist.ts';
import type { WorkerRecord } from '../lib/worker-gist.ts';
import { judgeHostSource, settingsWorker } from '../lib/worker-source.ts';
import type { SettingsRead } from '../lib/worker-source.ts';
import { checkWorkerOfGist } from '../management/runner-add-setup.ts';
import { clockValues, countNear, intervalMatches, LIGHTS, quote, redact, seconds } from './checks.ts';

// ---- Runner rows ---------------------------------------------------------------

export const ROW_TIME = /\b\d{1,2}:\d{2}\b|\b\d+\s?(s|m|min)\b/;
export const issueRef = (n: number) => new RegExp(`#${n}\\b`);
/** The elements a Runner row may be. */
export const RUNNER_ROW = 'li, [role="row"], [role="listitem"], article';

/**
 * One element that may be a Runner row, as read: its whitespace-collapsed text and its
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

/** The distinct texts of the stated rows that were left out of the slots as Worker job-list rows. */
export const jobListRows = (rows: RunnerRow[]): string[] => [
  ...new Set(statedRows(rows).filter((r) => jobListRow(r.text)).map((r) => r.text)),
];

/** What one judge of the slot rows found: the text of the row it judged, if any, and what missed. */
export interface RowsVerdict {
  row?: string;
  misses: string[];
}

/** The slot row of the Runner that is busy with `#n`, if one is shown. */
export const busySlot = (rows: RunnerRow[], n: number) =>
  slotRows(rows).find((r) => issueRef(n).test(r.text) && r.state === 'busy');

/** Whether one slot row shows a Runner busy with `#n`, its Shape stage and a time (Proposal R9.5, R9.23). */
export function busyRow(rows: RunnerRow[], n: number): RowsVerdict {
  const row = busySlot(rows, n);
  if (!row) return { misses: [`no Runner row has both #${n} and busy`] };
  const stage = row.stage || STAGE_WORD.exec(row.text)?.[0];
  const misses: string[] = [];
  if (!SHAPE_STAGE.test(row.stage || row.text)) misses.push(`stage not Shape (read: ${stage ? `"${stage}"` : 'none'})`);
  if (!ROW_TIME.test(row.text)) misses.push('no time');
  return { row: row.text, misses };
}

/** Whether every one of the `total` slots has a row, each reads idle and none names `#n` (Proposal R9.23). */
export function idleRows(rows: RunnerRow[], n: number, total: number): RowsVerdict {
  const slots = slotRows(rows);
  const misses: string[] = [];
  if (slots.length !== total) misses.push(`${slots.length} Runner row(s) with one state for ${total} slot(s)`);
  for (const r of slots) if (r.state !== 'idle') misses.push(`a row is ${r.state}: ${quote(r.text)}`);
  const named = rows.find((r) => issueRef(n).test(r.text) && stateWords(r.text).length > 0);
  if (named) misses.push(`a row holds #${n}`);
  return { ...(named ? { row: named.text } : {}), misses };
}

/** One read of the rows: when it started and ended, what it judged, or the error it threw, which counts as not seen. */
export interface JudgeRead extends RowsVerdict {
  startedAt: number;
  endedAt: number;
  error?: string;
}

const matched = (r: JudgeRead) => r.error === undefined && !r.misses.length;

/** Reads the rows once and judges them. Never throws. */
export async function judgeRows(
  read: () => Promise<RunnerRow[]>,
  judge: (rows: RunnerRow[]) => RowsVerdict,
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
 * Judges the rows at least once and until `deadline` passed, `everyMs` apart, each time on a fresh
 * read that is recorded in `reads`. Returns when the read that matched ended, undefined when none
 * did. The clock and sleep are injected so the window can be tested without real waiting.
 */
export async function rowsWithin(o: {
  read: () => Promise<RunnerRow[]>;
  judge: (rows: RunnerRow[]) => RowsVerdict;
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

// ---- The Runner view against status (R9.5, R9.17) --------------------------------

/** One provider's login as status lists it (`host.providers[]`). */
export interface ProviderLogin {
  provider: string;
  loggedIn: boolean;
  error?: StatusError;
}

/** The parts of one `gh nibfin status --json` the Runner view is judged by. */
export interface RunnerStatus {
  status: HostStatus;
  providers: ProviderLogin[];
  /** The names status gives the machine or host that runs Podman (`host.host`). */
  host: string[];
}

/** Reads a parsed `gh nibfin status --json`; a provider without a login state throws, so it is never taken for logged out. */
export function runnerStatusOf(doc: unknown): RunnerStatus {
  const { host } = doc as {
    host: { providers?: ProviderLogin[] | null; host?: { describe?: string; machine?: string } };
  };
  const providers = (host.providers ?? []).map((p) => {
    if (typeof p.provider !== 'string' || typeof p.loggedIn !== 'boolean')
      throw new Error(`gh nibfin status --json: host.providers holds ${JSON.stringify(p)}, not a provider with its login state`);
    return p;
  });
  return {
    status: parseHostStatus(JSON.stringify(doc)),
    providers,
    host: [host.host?.machine, host.host?.describe].filter((x): x is string => x !== undefined && x !== ''),
  };
}

/** One read of the Runner view: its whole text, its rows, and the text of each provider's section by provider. */
export interface RunnerViewRead {
  text: string;
  rows: RunnerRow[];
  sections: Record<string, string | undefined>;
}

/** How many slots status says are in each state; every slot is offline while nibfin-host does not serve them. */
function slotStates(status: HostStatus): Record<SlotState, number> {
  const total = slotTotal(status);
  if (downProblem(status) !== undefined) return { idle: 0, busy: 0, offline: total };
  let busy = 0;
  for (const s of status.nibfinHost?.slots ?? []) {
    const jobs = (status.nibfinHost?.jobs ?? []).filter(
      (j) => j.provider === s.provider && j.state === 'running' && !LIGHT_STAGES.includes(j.stage),
    );
    busy += Math.min(s.total, Math.max(s.busy, jobs.length));
  }
  return { idle: total - busy, busy, offline: 0 };
}

const stateText = (c: Record<SlotState, number>) => `${c.idle} idle, ${c.busy} busy, ${c.offline} offline`;

/** The part of `text` that starts at each mention of `name`, at most `max` characters. */
const after = (text: string, name: string, max: number) => {
  const out: string[] = [];
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + name.length))
    out.push(text.slice(i + name.length, i + name.length + max));
  return out;
};

const LOGGED_IN = /\b(logged|signed) in\b/i;
const NOT_LOGGED_IN = /\bnot (logged|signed) in\b|\b(logged|signed) out\b/i;

/** One thing the Runner view must show, and why one status read does not agree with it. */
type ViewCheck = { rule: 'R9.5' | 'R9.17'; problem: (v: RunnerViewRead, s: RunnerStatus) => string | undefined };

const slots: ViewCheck = {
  rule: 'R9.5',
  problem: (v, { status }) => {
    const h = status.nibfinHost;
    if (!h?.installed) return `status could not give the slots: ${hostText(status)}`;
    const shown: Record<SlotState, number> = { idle: 0, busy: 0, offline: 0 };
    for (const r of slotRows(v.rows)) shown[r.state]++;
    const want = slotStates(status);
    if (stateText(shown) === stateText(want)) return undefined;
    const left = jobListRows(v.rows);
    const named = left.length
      ? `; left out as Worker job-list rows: ${left.slice(0, 3).map((t) => quote(t, 120)).join(', ')}${left.length > 3 ? ` … and ${left.length - 3} more` : ''}`
      : '';
    return `the Runner rows show ${stateText(shown)}, status has ${slotTotal(status)} slot(s): ${stateText(want)}${named}`;
  },
};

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

const timeline: ViewCheck = {
  rule: 'R9.5',
  problem: ({ text }, { status }) => {
    if (!/24\s*h|24 hours|last day/i.test(text)) return 'no 24-hour timeline area is shown';
    const name = status.nibfinHost?.worker;
    const w = status.workers.find((x) => x.url === name) ?? status.workers[0];
    if (!w) return undefined;
    try {
      workerRecords(status, w);
      return undefined;
    } catch (error) {
      const why = w.statusError;
      const said = why ? text.includes(why.code) : /not available|could not be read|not read/i.test(text);
      return said ? undefined : `the view does not say why the records are missing: ${(error as Error).message}`;
    }
  },
};

/**
 * Every way the Runner view disagrees with status, as `<rule>: <what>`. The host may change while the
 * view is read, so each thing is judged against every read in `reads` and passes when it agrees with
 * one of them; otherwise the problem quotes each read's, once when they say the same.
 */
export function runnerViewProblems(v: RunnerViewRead, reads: RunnerStatus[]): string[] {
  return [slots, hostAndWorker, logins, timeline].flatMap(({ rule, problem }) => {
    const found = reads.map((s) => problem(v, s));
    return found.includes(undefined) ? [] : [`${rule}: ${[...new Set(found)].join(' | and against the later status: ')}`];
  });
}

// ---- The Worker without a Cloudflare login (R5.89, R5.90) -------------------------

/**
 * Judges that the Runner view and the status reads around it show the Worker in nibfin-host's settings
 * (Proposal R5.90), and that this is the Worker the owner's gist names (R5.89).
 */
export function judgeViewWorker(
  c: Check,
  o: { text: string; reads: RunnerStatus[]; settings: SettingsRead; gist: { record: WorkerRecord } | { error: string } },
): void {
  const command = 'gh nibfin status --json beside the Runner view';
  // The reads before and after the view usually have the same problem, which is then said once.
  const before = c.problems.length;
  for (const r of o.reads) judgeHostSource(c, command, r.status, o.settings);
  c.problems.push(...new Set(c.problems.splice(before)));
  const set = settingsWorker(o.settings);
  // Only the URLs are quoted: the rest of the view can name private repositories.
  const urls = [...new Set(o.text.match(/https:\/\/[\w.-]+\.workers\.dev/g) ?? [])];
  if ('url' in set)
    c.that(
      o.text.includes(set.url.replace(/\/$/, '')),
      'R5.90',
      `the Runner view does not show ${set.url}, the worker in nibfin-host's settings.json; the Worker URLs it shows: ${urls.join(', ') || 'none'}`,
    );
  checkWorkerOfGist(c, {
    command: 'gh nibfin dashboard',
    worker: 'url' in set ? set.url : undefined,
    source: "the worker in nibfin-host's settings.json",
    gist: o.gist,
  });
}

/**
 * Judges that a Dashboard started without a Cloudflare credential began no Cloudflare login (Proposal
 * R5.90): `output` is what its process printed, `pieces` and `rows` what the Runner view shows. The
 * pieces of busy slots and of Worker job-list rows that show an Issue are left out, because an Issue title may mention a login.
 */
export function judgeDashboardLogin(c: Check, o: { output: string; pieces: string[]; rows: RunnerRow[] }): void {
  const busy = statedRows(o.rows).filter((r) => /#\d/.test(r.text));
  const own = o.pieces.filter((p) => !/#\d/.test(p) && !busy.some((r) => r.text.includes(p)));
  for (const [where, text] of [['the output of gh nibfin dashboard', o.output], ['the Runner view', own.join('\n')]] as const) {
    const login = detectCloudflareLogin(text);
    if (login) c.fail('R5.90', `${where} shows a Cloudflare login in the line "${login.line}"; the Dashboard must read the Worker without one`);
  }
}

// ---- The guide without a Runner (R9.18) -------------------------------------------

export const GUIDE = ['setup', 'runner add', 'init'] as const;
type GuideCommand = (typeof GUIDE)[number];

/** The command a guide step is about: the first one its text names. */
function guideCommand(step: string): GuideCommand | undefined {
  const m = /\b(set ?up|runner add|add (?:\S+ )?runners?|init)\b/i.exec(step)?.[1]?.toLowerCase();
  if (m === undefined) return undefined;
  if (m === 'init') return 'init';
  return m.startsWith('set') ? 'setup' : 'runner add';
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

/** Whether the steps are `setup`, `runner add` and `init`, each once and in this order. */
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

// ---- The 24-hour timeline (R9.5) --------------------------------------------------

/**
 * The bar that shows a finished job: one label of the timeline that names `#issue` and its stage, and
 * whose two clock times (in UTC, as the page is opened) are the job's start and end within a minute.
 */
export function timelineBar(labels: string[], job: IssueJob): string | undefined {
  const { startedAt, endedAt } = job;
  if (startedAt === undefined || endedAt === undefined) return undefined;
  return labels.find((label) => {
    if (!issueRef(job.issue).test(label) || !new RegExp(`\\b${job.stage}\\b`, 'i').test(label)) return false;
    return clockValues(label).length >= 2 && intervalMatches([label], startedAt, endedAt);
  });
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
  return `harness: fixture E's job ended at ${iso(c.endedAt)}, before the checks of a busy Runner were done at ${iso(checkedAt)}; nothing is asserted about the product (${describeContainer(c)})`;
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

/** One read of the Runner view: when, the rows found (undefined when unreadable) and, without a slot row, a text excerpt. */
export interface RunnerRead {
  at: number;
  rows: RunnerRow[] | undefined;
  error?: string;
  excerpt?: string;
}

/** The most rows and reads a failure lists. */
export const RUNNER_ROWS_MAX = 12;
const EXCERPT_MAX = 2000;

/**
 * The part of the Runner view's text a failure quotes: from the first to 300 characters past the last
 * mention of `#n` or a state word, else its start; at most 2000 characters.
 */
export function runnerExcerpt(text: string, n: number): string {
  const t = text.replace(/\s+/g, ' ');
  const hits = [...t.matchAll(new RegExp(`#${n}\\b|${STATE_WORD.source}`, 'gi'))].map((m) => m.index);
  const [first, last] = [hits[0], hits.at(-1)];
  if (first === undefined || last === undefined) return `(no #${n} or state word in the view) ${t.slice(0, EXCERPT_MAX)}`;
  return t.slice(first, Math.min(last + 300, first + EXCERPT_MAX));
}

const shorten = (t: string) => (t.length > 300 ? `${t.slice(0, 300)}…` : t);

/**
 * One read of the Runner view as a failure lists it: why it could not be read, that it had no row, or
 * each distinct row text once with the notes `note` gives it, rows with a state word first.
 */
function describeRows(read: RunnerRead, note: (row: RunnerRow) => string): string {
  if (read.rows === undefined) return `could not be read (${read.error ?? 'unknown error'})`;
  const excerpt = read.excerpt === undefined ? '' : `; view text: "${read.excerpt}"`;
  if (!read.rows.length) return `no Runner row (0 elements matched ${RUNNER_ROW})${excerpt}`;
  // Nested elements may repeat their parent's text: each text is listed once.
  const unique = read.rows.filter((r, i, all) => all.findIndex((x) => x.text === r.text && x.link === r.link) === i);
  const stated = (r: RunnerRow) => stateWords(r.text).length > 0;
  const ordered = [...unique.filter(stated), ...unique.filter((r) => !stated(r))];
  const items = ordered.slice(0, RUNNER_ROWS_MAX).map((r, i) => `[${i + 1}] "${shorten(r.text)}" (${note(r)})`);
  const more = ordered.length > RUNNER_ROWS_MAX ? ` … and ${ordered.length - RUNNER_ROWS_MAX} more` : '';
  return `${slotRows(read.rows).length} row(s) of one slot among ${unique.length} distinct row(s): ${items.join(' ')}${more}${excerpt}`;
}

const rowNote = (r: RunnerRow) =>
  `state ${stateWords(r.text).join('/') || 'none'}, Issue ${[...new Set(r.text.match(/#\d+\b/g) ?? [])].join(' ') || 'none'}, time ${ROW_TIME.exec(r.text)?.[0] ?? 'none'}`;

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
 * The observed text when the Runner view did not show a change of E's container in time (Proposal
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
    o.reloaded ? "the rows were seen but the Runner view's document was reloaded" : `not shown within ${seconds(o.windowMs)}`,
    describeContainer(o.container),
    `reads: ${describeJudgeReads(o.reads, o.eventAt, o.event)}`,
    `Runner view at ${iso(o.last.at)}: ${describeRows(o.last, rowNote)}`,
    `E's jobs: ${describeEJobs(o.jobs)}`,
    `status: ${o.host}`,
  ].join('; ');
}

/**
 * The observed text when fixture E's Issue element did not appear in the Runner view while a Runner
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
    `Runner view at ${iso(o.read.at)}: ${describeRows(o.read, note)}`,
    `E's jobs: ${describeEJobs(o.jobs)}`,
  ].join('; ');
}
