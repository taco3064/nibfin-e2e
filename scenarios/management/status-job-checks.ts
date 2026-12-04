// What status-jobs judges of one queued or running job in `gh nibfin status`, as pure functions over
// what was printed (Proposal R5.43). A job is identified by Repository, Issue and stage, because one
// Issue can have two listed jobs: `pause` added while its Shape runs wakes it, and that `route` job
// is listed as queued behind the Shape job.
import { STAGES } from '../lib/analysis.ts';
import type { Check } from '../lib/check.ts';
import { errorLine, parseHostStatus, sameUrl, workerAt, workerRecords } from '../lib/host-status.ts';
import type { WorkerRecord } from '../lib/host-status.ts';
import type { Read } from './status-view-checks.ts';

export const JSON_COMMAND = 'gh nibfin status --json';
export const TEXT_COMMAND = 'gh nibfin status';

/** The job a situation expects `status` to list. */
export interface WantedJob {
  repo: string;
  issue: number;
  stage: string;
}

const named = (j: WantedJob) => `the ${j.stage} job of ${j.repo}#${j.issue}`;
const lower = (s: string) => s.toLowerCase();
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// --- JSON ------------------------------------------------------------------------------------

/**
 * How the Worker's list of queued and running jobs is found in a `nibfin.workers[]` entry. Neither
 * the Proposal nor gh-nibfin's schema names the list or the waiting reason, so they are found by
 * content: the list is an array other than the entry's other lists whose items have `repo` and
 * `stage`; an item names its subject with `issue` (or `sha` for a job of a commit) and its host with
 * `host`; its waiting reason is a value in a field whose name says wait or reason.
 */
const LIST = {
  otherLists: ['hosts', 'records', 'repos'],
  reasonField: /wait|reason/i,
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One item of the Worker's job list. */
export interface ListedJob {
  repo: string;
  /** Absent for a job of a commit. */
  issue?: number;
  stage: string;
  host?: string;
  /** The item's waiting reason as `field value`, when it has a non-empty one. */
  reason?: string;
  /** The item as printed. */
  raw: Json;
}

/** What one `status --json` shows of nibfin-host's Worker. */
export interface WorkerJobs {
  /** The items of the job list; empty also when the entry has no such list (`listed` tells). */
  jobs: ListedJob[];
  listed: boolean;
  hosts: { name: string; online: boolean }[];
  /** The finished jobs the Worker keeps. */
  records: WorkerRecord[];
}

const filled = (v: unknown): boolean =>
  typeof v === 'string' ? v.trim() !== '' : isObject(v) || Array.isArray(v) ? Object.keys(v).length > 0 : false;

function listedJob(item: Json): ListedJob {
  const reason = Object.entries(item).find(([k, v]) => LIST.reasonField.test(k) && filled(v));
  return {
    repo: item.repo as string,
    ...(typeof item.issue === 'number' ? { issue: item.issue } : {}),
    stage: item.stage as string,
    ...(typeof item.host === 'string' && item.host !== '' ? { host: item.host } : {}),
    ...(reason ? { reason: `${reason[0]} ${JSON.stringify(reason[1])}` } : {}),
    raw: item,
  };
}

/**
 * Reads the Worker of `workerUrl` (the one in nibfin-host's settings) from `status --json`. It
 * throws when the output is not that, or when status did not read this Worker through nibfin-host.
 */
export function readWorkerJobs(stdout: string, workerUrl: string): WorkerJobs {
  const status = parseHostStatus(stdout);
  const worker = workerAt(status, workerUrl);
  const why = [status.hostError, status.error].filter((e) => e !== undefined).map(errorLine);
  if (!worker)
    throw new Error(
      `nibfin.workers does not list ${workerUrl}, the Worker in nibfin-host's settings${why.length ? ` (${why.join(', ')})` : ''}`,
    );
  // Throws when the Worker could not be read with the host key (Proposal R5.90).
  const records = workerRecords(status, worker);
  const raw = (JSON.parse(stdout) as { nibfin: { workers: Json[] } }).nibfin.workers.find((w) => sameUrl(String(w.url), workerUrl)) as Json;
  const lists = Object.entries(raw)
    .filter(([key, v]) => !LIST.otherLists.includes(key) && Array.isArray(v))
    .map(([, v]) => (v as unknown[]).filter((x): x is Json => isObject(x) && typeof x.repo === 'string' && typeof x.stage === 'string'))
    .filter((items) => items.length > 0);
  return { jobs: lists.flat().map(listedJob), listed: lists.length > 0, hosts: worker.hosts ?? [], records };
}

const ofIssue = (j: ListedJob, want: WantedJob) => lower(j.repo) === lower(want.repo) && j.issue === want.issue;

/** The listed entries of the expected job, never of another job of its Issue. */
export const entriesOf = (read: WorkerJobs, want: WantedJob): ListedJob[] =>
  read.jobs.filter((j) => ofIssue(j, want) && j.stage === want.stage);

// --- Text ------------------------------------------------------------------------------------

/** What the text reader has to know to tell the facts of a job from the rest of a line. */
export interface TextNames {
  /** The titles of the fixture Issues, which are removed first: they could hold any word. */
  titles: string[];
  repos: string[];
  host: string;
}

/** The text that belongs to the expected job, and the less indented lines that enclose it. */
export interface TextPart {
  lines: string[];
  headings: string[];
}

export interface TextJobs {
  /** The parts of the expected job whose lines or headings name its Repository. */
  parts: TextPart[];
  /** The stages of the job lines shown for the fixture Issue. */
  stages: string[];
}

const URL_TEXT = /https?:\/\/\S+/g;
const REPO_TOKEN = /(?<![\p{L}\p{N}_./-])[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+/gu;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIMES = [
  /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /(?<![\p{L}\p{N}])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/gu,
  /(?<![\p{L}\p{N}])(?:\d+(?:\.\d+)?\s?(?:ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])(?![\p{L}]))+(?:\s+ago\b)?/giu,
];
/**
 * An Issue's labels as a line may list them: in brackets, after `labels:`, or as the bare pair of a
 * held Issue. `scope` is also a stage name, so a label list would otherwise make the Issue's line a job
 * line; its words give no waiting reason either.
 */
const LABELS = [
  /[[(](?:[^[\]()]*,)?\s*(?:scope|pause)\s*(?:,[^[\]()]*)?[\])]/gi,
  /(?<![\p{L}\p{N}_-])labels?\s*:\s*[\p{L}\p{N}_-]+(?:\s*,\s*[\p{L}\p{N}_-]+)*/giu,
  /(?<![\p{L}\p{N}_-])(?:scope\s*,\s*pause|pause\s*,\s*scope)(?![\p{L}\p{N}_-])/giu,
];
/**
 * A line that only gives a waiting reason, such as `waiting: …` or `waits for …`. A stage or Issue it
 * names is part of the reason, so the line is no job line of its own.
 */
const REASON_LINE = /^\W*(?:wait(?:ing)?(?:\s+reason)?\s*:|reason\s*:|waits\b|waiting\s+(?:for|on)\b)/i;

const word = (w: string, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{N}_-])${literal(w)}(?![\\p{L}\\p{N}_-])`, flags);
const stageWords = () => new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${STAGES.join('|')})(?![\\p{L}\\p{N}_-])`, 'giu');
const repoName = (repo: string, flags = 'iu') =>
  new RegExp(`(?<![\\p{L}\\p{N}_.-])${literal(repo)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, flags);

/** The line with Repository names, host names, links, times and label lists blanked out, every other character in its place. */
function masked(line: string, names: TextNames): string {
  const blank = (s: string) => ' '.repeat(s.length);
  let out = line;
  for (const p of [URL_TEXT, REPO_TOKEN, UUID, word(names.host, 'giu'), ...TIMES, ...LABELS]) out = out.replace(p, blank);
  return out;
}

interface Line {
  text: string;
  masked: string;
  indent: number;
  /** The first stage word of a job line: the stage of the job it shows. */
  stage?: string;
  /** Whether the line lies below a job line, so that all it says belongs to that job. */
  below: boolean;
}

/**
 * The lines of the text output. A line indented below a job line is part of that job whatever it
 * says, so a stage it names, as in the reason of a `route` job that waits behind the Shape job,
 * makes it no job line of its own.
 */
function linesOf(text: string, names: TextNames): Line[] {
  /** The indent of the job line that encloses the lines being read. */
  let job: number | undefined;
  return text.split(/\r?\n/).map((raw) => {
    let line = raw;
    for (const title of names.titles) line = line.split(title).join('');
    const m = masked(line, names);
    const indent = raw.length - raw.trimStart().length;
    if (raw.trim() && job !== undefined && indent <= job) job = undefined;
    const below = job !== undefined;
    const stage = below || REASON_LINE.test(line) ? undefined : stageWords().exec(m)?.[0].toLowerCase();
    if (stage) job = indent;
    return { text: line, masked: m, indent, below, ...(stage ? { stage } : {}) };
  });
}

/** The index after the last of the more deeply indented lines below `at`. */
function endOf(lines: Line[], at: number): number {
  const indent = (lines[at] as Line).indent;
  let end = at + 1;
  while (end < lines.length && (!(lines[end] as Line).text.trim() || (lines[end] as Line).indent > indent)) end++;
  return end;
}

/** The less indented lines that enclose the line at `at`, outermost first. */
function headingsOf(lines: Line[], at: number): string[] {
  const out: string[] = [];
  let indent = (lines[at] as Line).indent;
  for (let i = at - 1; i >= 0 && indent > 0; i--) {
    const l = lines[i] as Line;
    if (!l.text.trim() || l.indent >= indent) continue;
    out.unshift(l.text);
    indent = l.indent;
  }
  return out;
}

/** The job line's text, only up to a later stage word that is not its own stage. */
function ownText(l: Line): string {
  for (const m of l.masked.matchAll(stageWords())) if (m[0].toLowerCase() !== l.stage) return l.text.slice(0, m.index);
  return l.text;
}

/**
 * Finds the expected job in the text output. An Issue block is a line that names the Issue number
 * with the more deeply indented lines below it. When the block has one job line, of the expected
 * stage, the whole block is the job's part, which allows one fact per line; when it has several,
 * the part is the line of the expected stage with the lines below it.
 */
export function readTextJobs(text: string, want: WantedJob, names: TextNames): TextJobs {
  const lines = linesOf(text, names);
  const number = new RegExp(`(?<![\\p{L}\\p{N}_.:-])${want.issue}(?![\\p{L}\\p{N}_]|[.:-]\\p{N})`, 'u');
  const hasRepo = (xs: string[]) => xs.some((x) => repoName(want.repo).test(x));
  const parts: TextPart[] = [];
  const stages = new Set<string>();
  for (let top = 0; top < lines.length; top++) {
    const first = lines[top] as Line;
    // A line below a job line, or one that only gives a reason, starts no Issue block.
    if (first.below || REASON_LINE.test(first.text) || !number.test(first.masked)) continue;
    const end = endOf(lines, top);
    const block = lines.slice(top, end);
    const jobs = block.flatMap((l, i) => (l.stage ? [{ l, at: top + i }] : []));
    if (hasRepo([...headingsOf(lines, top), ...block.map((l) => l.text)])) for (const j of jobs) stages.add(j.l.stage as string);
    for (const { l, at } of jobs.filter((j) => j.l.stage === want.stage)) {
      const [from, to] = jobs.length === 1 ? [top, end] : [at, endOf(lines, at)];
      const part = {
        lines: lines.slice(from, to).map((x, i) => (from + i === at ? ownText(l) : x.text)).filter((x) => x.trim()),
        headings: headingsOf(lines, from),
      };
      if (hasRepo([...part.headings, ...part.lines])) parts.push(part);
    }
    top = end - 1;
  }
  return { parts, stages: [...stages] };
}

/** Words that say nothing of why a job waits: the job's state and the labels of its facts. */
const NOT_A_REASON = new Set(
  [
    'queued', 'running', 'online', 'offline',
    'job', 'jobs', 'stage', 'host', 'hosts', 'on', 'since', 'state', 'status', 'issue', 'issues', 'repo', 'repository',
    'repositories', 'commit', 'id', 'provider', 'started', 'at', 'reason', 'utc', 'ago', 'nibfin', 'no', 'none', 'yet',
  ],
);
/** Words that, alone after a word starting with `wait`, still give no reason. */
const NOT_AFTER_WAIT = new Set(['since', 'at', 'started', 'utc', 'ago', 'reason', 'no', 'none', 'yet']);
const PROVIDERS = ['scripted', 'claude', 'codex'];

const wordsOf = (s: string) => (s.match(/[\p{L}\p{N}_]+/gu) ?? []).map(lower).filter((w) => /\p{L}.*\p{L}|\p{L}[\p{N}_]/u.test(w));

/** Whether the job's own lines say why it waits, in any wording: the Proposal fixes none. */
export function hasTextReason(part: TextPart, want: WantedJob, names: TextNames): boolean {
  const known = [
    URL_TEXT,
    ...[want.repo, ...names.repos].map((r) => repoName(r, 'giu')),
    UUID,
    word(names.host, 'giu'),
    ...PROVIDERS.map((p) => word(p, 'giu')),
    ...TIMES,
    ...LABELS,
    word(want.stage, 'giu'),
  ];
  return part.lines.some((line) => {
    const rest = wordsOf(known.reduce((s, p) => s.replace(p, ' '), line));
    if (rest.some((w) => !NOT_A_REASON.has(w) && !w.startsWith('wait'))) return true;
    // `waiting on <host>` or `waits for the` before a stage name that was cut off.
    const at = rest.findIndex((w) => w.startsWith('wait'));
    return at >= 0 && rest.slice(at + 1).some((w) => !NOT_AFTER_WAIT.has(w) && !w.startsWith('wait'));
  });
}

// --- Judges ----------------------------------------------------------------------------------

/** What was read of one situation: the JSON view's Worker and the text output, or why not. */
export interface Seen {
  json: Read<WorkerJobs>;
  text: Read<string>;
}

interface Expected {
  /** The situation as reasons name it. */
  when: string;
  /** The host the job must be shown on, or null when it must have none yet, which only the JSON is judged on. */
  host: string | null;
  waits: boolean;
}

const expectedText = (want: WantedJob, e: Expected) =>
  [
    `${named(want)} with its Repository, Issue and stage`,
    e.host === null ? 'no host' : `the host ${e.host}`,
    ...(e.waits ? ['a waiting reason'] : []),
  ].join(', ');

/** A read that failed, with the original error. */
export function judgeReadErrors(c: Check, when: string, seen: Seen): void {
  for (const [command, read] of [[JSON_COMMAND, seen.json], [TEXT_COMMAND, seen.text]] as const)
    if ('error' in read) c.fail('R5.43', `${when}: ${command}: ${read.error}`);
}

function judgeJson(c: Check, read: WorkerJobs, want: WantedJob, e: Expected): void {
  const at = `${e.when}: ${JSON_COMMAND}: expected ${expectedText(want, e)}`;
  const entries = entriesOf(read, want);
  const good = (j: ListedJob) => (e.host === null ? j.host === undefined : j.host === e.host) && (!e.waits || j.reason !== undefined);
  if (entries.some(good)) return;
  const [first] = entries;
  if (first) {
    c.fail('R5.43', `${at}; its entry in the Worker's job list is ${JSON.stringify(first.raw)}`);
    return;
  }
  const stages = read.jobs.filter((j) => ofIssue(j, want)).map((j) => j.stage);
  c.fail(
    'R5.43',
    `${at}; it is not listed: ${read.listed ? `the Worker's job list has ${stages.length ? `only the stage(s) ${stages.join(', ')}` : 'no job'} of ${want.repo}#${want.issue}` : "the Worker's entry in nibfin.workers has no list of jobs"}`,
  );
}

function judgeText(c: Check, text: string, want: WantedJob, e: Expected, names: TextNames): void {
  const { parts, stages } = readTextJobs(text, want, names);
  const facts = parts.map((p) => ({
    part: p,
    host: e.host === null || [...p.headings, ...p.lines].some((l) => word(e.host as string).test(l)),
    reason: !e.waits || hasTextReason(p, want, names),
  }));
  if (facts.some((f) => f.host && f.reason)) return;
  const at = `${e.when}: ${TEXT_COMMAND}: the text output was expected to show ${expectedText(want, e)}`;
  const [first] = facts;
  if (!first) {
    c.fail('R5.43', `${at}; it has no lines of that job${stages.length ? `, only job lines of the stage(s) ${stages.join(', ')} for ${want.repo}#${want.issue}` : ''}`);
    return;
  }
  const missing = [...(first.host ? [] : [`the host ${String(e.host)}`]), ...(first.reason ? [] : ['a waiting reason'])];
  const quoted = (xs: string[]) => xs.map((x) => JSON.stringify(x.trim())).join(' / ');
  c.fail(
    'R5.43',
    `${at}; the job's lines lack ${missing.join(' and ')}: ${quoted(first.part.lines)}${first.part.headings.length ? ` under ${quoted(first.part.headings)}` : ''}`,
  );
}

function judge(c: Check, seen: Seen, want: WantedJob, e: Expected, names: TextNames): void {
  judgeReadErrors(c, e.when, seen);
  if ('value' in seen.json) judgeJson(c, seen.json.value, want, e);
  if ('value' in seen.text) judgeText(c, seen.text.value, want, e, names);
}

export const RUNNING = 'a job running on this host';
export const QUEUED = 'a job queued because no slot is free';
export const OFFLINE = 'a job left on the stopped nibfin-host';

/** A job that runs on this host: listed with its Repository, Issue, stage and the host. */
export function judgeRunning(c: Check, seen: Seen, want: WantedJob, names: TextNames): void {
  judge(c, seen, want, { when: RUNNING, host: names.host, waits: false }, names);
}

/** A job that waits for a free slot: listed with its Repository, Issue, stage and why it waits, on no host. */
export function judgeQueued(c: Check, seen: Seen, want: WantedJob, names: TextNames): void {
  judge(c, seen, want, { when: QUEUED, host: null, waits: true }, names);
}

/** A job left on a host that went offline: still listed, with that host and why it waits, and the host shown offline. */
export function judgeOffline(c: Check, seen: Seen, want: WantedJob, names: TextNames): void {
  judge(c, seen, want, { when: OFFLINE, host: names.host, waits: true }, names);
  if (!('value' in seen.json)) return;
  const me = seen.json.value.hosts.find((h) => h.name === names.host);
  c.that(
    me?.online === false,
    'R5.43',
    `${OFFLINE}: ${JSON_COMMAND}: nibfin.workers[].hosts shows ${names.host} ${me ? 'online' : 'not at all'}, expected offline`,
  );
}
