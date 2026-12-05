// What status-jobs judges of one queued or running job in `gh nibfin status`, as pure functions over
// what was printed (Proposal R5.43). A job is identified by Repository, Issue and stage, because one
// Issue can have two listed jobs: `pause` added while its Shape runs wakes it, and that `route` job
// is listed as queued behind the Shape job.
import { STAGES } from '../lib/analysis.ts';
import { redact } from '../lib/check.ts';
import type { Check } from '../lib/check.ts';
import { errorLine, parseHostStatus, sameUrl, workerAt, workerRecords } from '../lib/host-status.ts';
import type { WorkerRecord, WorkerStatus } from '../lib/host-status.ts';
import { placeCommit } from '../lib/image.ts';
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
 * gh-nibfin prints the Worker's queued and running jobs as `nibfin.workers[].jobs`: the field is
 * absent when the list was not read, as from an earlier Worker, and empty when there is nothing to
 * list. The Proposal names no field for the waiting reason, so within an item it is found by content:
 * a value in a field whose name says wait or reason. An item names its subject with `issue` (or `sha`
 * for a job of a commit) and its host with `host`.
 */
const REASON_FIELD = /wait|reason/i;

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

/** The Worker's counts of queued and running jobs as status prints them, or why it prints none. */
export type QueueCounts = { queued: number; running: number } | { error: string };

/** What one `status --json` shows of nibfin-host's Worker. */
export interface WorkerJobs {
  /** The items of the job list; empty also when the entry has no such list (`list` tells). */
  jobs: ListedJob[];
  /** Whether the entry has no job list, an empty one, or one with items. */
  list: 'absent' | 'empty' | 'items';
  /** The JSON type of a `jobs` value that is not a list; `list` is then `absent`. */
  notList?: string;
  /** Why status left entries out of the list. */
  jobsError?: string;
  queue: QueueCounts;
  hosts: { name: string; online: boolean }[];
  /** The finished jobs the Worker keeps. */
  records: WorkerRecord[];
}

const filled = (v: unknown): boolean =>
  typeof v === 'string' ? v.trim() !== '' : isObject(v) || Array.isArray(v) ? Object.keys(v).length > 0 : false;

function listedJob(item: Json): ListedJob {
  const reason = Object.entries(item).find(([k, v]) => REASON_FIELD.test(k) && filled(v));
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
  const value = raw.jobs ?? undefined;
  const items = Array.isArray(value) ? (value as unknown[]) : undefined;
  const jobs = (items ?? []).filter((x): x is Json => isObject(x) && typeof x.repo === 'string' && typeof x.stage === 'string');
  const jobsError = errorText(raw.jobsError);
  return {
    jobs: jobs.map(listedJob),
    list: items === undefined ? 'absent' : items.length ? 'items' : 'empty',
    ...(value !== undefined && items === undefined ? { notList: typeof value } : {}),
    ...(jobsError === undefined ? {} : { jobsError }),
    queue: queueOf(worker),
    hosts: worker.hosts ?? [],
    records,
  };
}

/** A `jobsError` value as text: `<code>: <message>`, or as printed when it has another form. */
function errorText(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (isObject(v) && typeof v.code === 'string' && typeof v.message === 'string') return errorLine({ code: v.code, message: v.message });
  return redact(JSON.stringify(v));
}

function queueOf(w: WorkerStatus): QueueCounts {
  if (w.queueError) return { error: errorLine(w.queueError) };
  return w.queue ? { queued: w.queue.queued, running: w.queue.running } : { error: 'status prints no queue and no queueError' };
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
  /** The parts of the expected job, in the Issue blocks of its Repository. */
  parts: TextPart[];
  /** The stages of the job lines shown for the fixture Issue. */
  stages: string[];
}

const URL_TEXT = /https?:\/\/\S+/g;
const REPO_TOKEN = /(?<![\p{L}\p{N}_./-])[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+/gu;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/**
 * The words that label or approximate a time, such as the `for` of `for 5m` or the `less than` of
 * `less than a minute`; they go with it.
 */
const LEAD = String.raw`(?:(?<![\p{L}\p{N}_-])(?:for|about|around|over|under|almost|nearly|approximately|roughly|just|more\s+than|less\s+than|at\s+least|the\s+(?:last|past))\s+|[~<>≈]\s*)*`;
const CLOCK = String.raw`(?<![\p{L}\p{N}])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?`;
const UNIT = String.raw`(?:ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)`;
/** A length of time with its count in digits (`5m`) or in words (`an hour`, `half a minute`, `a few seconds`). */
const SPAN = String.raw`(?:\d+(?:\.\d+)?\s?(?:${UNIT}|[smhd])|(?<![\p{L}\p{N}_-])(?:half\s+)?(?:an?\s+(?:few\s+|couple\s+of\s+)?|few\s+)${UNIT})(?![\p{L}])(?:\s+and\s+a\s+half(?![\p{L}]))?`;
const TIMES = [
  /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  new RegExp(`${LEAD}${CLOCK}`, 'giu'),
  new RegExp(String.raw`${LEAD}(?<![\p{L}\p{N}])${SPAN}(?:(?:\s*,)?(?:\s*and(?![\p{L}]))?\s*${SPAN})*(?:\s+ago\b)?`, 'giu'),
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

/** The line with every match of `patterns` blanked out, every other character in its place. */
const blanked = (line: string, patterns: RegExp[]) => patterns.reduce((s, p) => s.replace(p, (m) => ' '.repeat(m.length)), line);

/** The line with Repository names, host names, links, times and label lists blanked out. */
const masked = (line: string, names: TextNames) => blanked(line, [URL_TEXT, REPO_TOKEN, UUID, word(names.host, 'giu'), ...TIMES, ...LABELS]);

/** A Repository as a line names it, also one whose name was hidden from the output. */
const NAMED_REPO = /(?<![\p{L}\p{N}_./<-])(?:<owner>|[\p{N}_.-]*\p{L}[\p{L}\p{N}_.-]*)\/[\p{N}_.-]*\p{L}[\p{L}\p{N}_.-]*/gu;
const WHOLE_NUMBER = /(?<![\p{L}\p{N}_.:-])\d+(?![\p{L}\p{N}_]|[.:-]\p{N})/gu;
/** What stands before a number that is written as an Issue's. */
const ISSUE_MARK = /(?:#|(?<![\p{L}\p{N}_-])issue\s*[:#]?)\s*$/iu;

interface RepoRef {
  name: string;
  start: number;
  /** Where the number written with this Repository starts, as in `owner/name#12`. */
  number?: number;
}

/** The Repositories and whole numbers a line names. */
function refsOf(line: Line) {
  const numbers = [...line.masked.matchAll(WHOLE_NUMBER)].map((m) => ({
    value: Number(m[0]),
    at: m.index,
    marked: ISSUE_MARK.test(line.masked.slice(0, m.index)),
  }));
  const repos: RepoRef[] = [...line.named.matchAll(NAMED_REPO)].map((m) => {
    const end = m.index + m[0].length;
    const number = numbers.find((n) => n.at >= end && /^(?:\s*[#:]\s*|\s+)$/.test(line.named.slice(end, n.at)));
    return { name: m[0].replace(/\.+$/, ''), start: m.index, ...(number ? { number: number.at } : {}) };
  });
  return { numbers, repos };
}

/**
 * The Issue a line is about: the first number written as an Issue's, or else the first number. A
 * later one, as in a waiting reason that names the Issue ahead of it, is not the line's own.
 */
function subjectOf(line: Line) {
  const { numbers, repos } = refsOf(line);
  return numbers.find((n) => n.marked || repos.some((r) => r.number === n.at)) ?? numbers[0];
}

/**
 * Whether the line names an Issue as such, so that the lines below it are about that Issue: a number
 * written as an Issue's, or one that follows a Repository and ends the line, unlike a count of its jobs.
 */
function namesIssue(line: Line): boolean {
  if (REASON_LINE.test(line.text)) return false;
  const { numbers, repos } = refsOf(line);
  return numbers.some((n) => n.marked || (repos.some((r) => r.number === n.at) && !/[\p{L}\p{N}]/u.test(line.masked.slice(n.at + String(n.value).length))));
}

/**
 * The Repository of the Issue block that starts with `top`: the one written with the top line's
 * Issue number or ahead of it, else the one of the nearest heading, else one named later on the top
 * line or on a line below it that gives no reason. A Repository written with another number never counts.
 */
function repoOf(block: Line[], headings: Line[]): string | undefined {
  const [top, ...rest] = block as [Line, ...Line[]];
  const at = subjectOf(top)?.at ?? 0;
  const own = refsOf(top).repos;
  const free = own.filter((r) => r.number === undefined);
  return (
    own.find((r) => r.number === at) ??
    free.find((r) => r.start < at) ??
    [...headings].reverse().flatMap((h) => refsOf(h).repos.slice(0, 1))[0] ??
    free[0] ??
    rest.filter((l) => !REASON_LINE.test(l.text)).flatMap((l) => refsOf(l).repos.filter((r) => r.number === undefined))[0]
  )?.name;
}

interface Line {
  text: string;
  masked: string;
  /** As `masked`, but with the Repository names left in. */
  named: string;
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
    const kept = blanked(line, [URL_TEXT, UUID, word(names.host, 'giu'), ...TIMES, ...LABELS]);
    return { text: line, masked: m, named: kept, indent, below, ...(stage ? { stage } : {}) };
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
function headingsOf(lines: Line[], at: number): Line[] {
  const out: Line[] = [];
  let indent = (lines[at] as Line).indent;
  for (let i = at - 1; i >= 0 && indent > 0; i--) {
    const l = lines[i] as Line;
    if (!l.text.trim() || l.indent >= indent) continue;
    out.unshift(l);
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
 * Finds the expected job in the text output. An Issue block is a line that is about the Issue, with
 * the more deeply indented lines below it. A line that only names the Issue after its own, or lies
 * under another Issue's line, starts none. When the block has one job line, of the expected stage,
 * the whole block is the job's part, which allows one fact per line; when it has several, the part
 * is the line of the expected stage with the lines below it.
 */
export function readTextJobs(text: string, want: WantedJob, names: TextNames): TextJobs {
  const lines = linesOf(text, names);
  const texts = (xs: Line[]) => xs.map((x) => x.text);
  const parts: TextPart[] = [];
  const stages = new Set<string>();
  for (let top = 0; top < lines.length; top++) {
    const first = lines[top] as Line;
    // A line below a job line, or one that only gives a reason, starts no Issue block.
    if (first.below || REASON_LINE.test(first.text) || subjectOf(first)?.value !== want.issue) continue;
    const headings = headingsOf(lines, top);
    if (headings.some(namesIssue)) continue;
    const end = endOf(lines, top);
    const block = lines.slice(top, end);
    if (lower(repoOf(block, headings) ?? '') === lower(want.repo)) {
      const jobs = block.flatMap((l, i) => (l.stage ? [{ l, at: top + i }] : []));
      for (const j of jobs) stages.add(j.l.stage as string);
      for (const { l, at } of jobs.filter((j) => j.l.stage === want.stage)) {
        const [from, to] = jobs.length === 1 ? [top, end] : [at, endOf(lines, at)];
        parts.push({
          lines: lines.slice(from, to).map((x, i) => (from + i === at ? ownText(l) : x.text)).filter((x) => x.trim()),
          headings: texts(headingsOf(lines, from)),
        });
      }
    }
    top = end - 1;
  }
  return { parts, stages: [...stages] };
}

/** Words that only refine another one: an article, a pointer, a link or an adverb of the present. */
const FILLERS = ['an', 'the', 'this', 'and', 'currently', 'now', 'still', 'already'];
/** Words that say nothing of why a job waits: the job's state, the labels of its facts and fillers. */
const NOT_A_REASON = new Set(
  [
    'queued', 'running', 'online', 'offline',
    'job', 'jobs', 'stage', 'host', 'hosts', 'on', 'since', 'state', 'status', 'issue', 'issues', 'repo', 'repository',
    'repositories', 'commit', 'id', 'provider', 'started', 'at', 'reason', 'utc', 'ago', 'nibfin', 'no', 'none', 'yet',
    ...FILLERS,
  ],
);
/**
 * Words that, alone after a word starting with `wait`, still give no reason. `on` and `host` are not
 * among them: `waiting on <host>` and `waiting: host offline` say why.
 */
const NOT_AFTER_WAIT = new Set([
  'queued', 'running', 'job', 'jobs', 'stage', 'state', 'status', 'issue', 'issues', 'repo', 'repository', 'repositories',
  'commit', 'id', 'provider', 'since', 'at', 'started', 'utc', 'ago', 'reason', 'no', 'none', 'yet',
  ...FILLERS,
]);
const PROVIDERS = ['scripted', 'claude', 'codex'];
/** What stands where a known fact was taken out of a line. */
const FACT = '|';
const START = String.raw`(?<![\p{L}\p{N}_-])`;
const END = String.raw`(?![\p{L}\p{N}_-])`;
const ADVERB = '(?:currently|now|still|already|also)';
/**
 * Words that only join the facts of a job, as in `the shape job of owner/name#12 has been queued`.
 * The same words elsewhere can be part of a reason, as in `waits for <host>` or `its host is offline`,
 * so they are taken out only between these neighbours.
 */
const JOINS = [
  // A preposition, with its article, before a fact or the label of one. The `for` or `on` right after a
  // word starting with `wait` stays: it says what the job waits for.
  new RegExp(
    String.raw`${START}(?<!wait\p{L}*(?:\s+${ADVERB})*[\s:,]+(?=(?:for|on)${END}))(?:of|for|in|on|at|from|to|by|with|under|within|inside)(?:\s+(?:the|an?|its|this)${END})?(?=\s+(?:\||#?\s*\d|(?:job|issue|stage|state|status|host|repo|repository|commit|provider)${END}))`,
    'giu',
  ),
  // `is`, `was` or `has been` before the state of the job or a fact, said of the job: after a fact, the
  // word `job`, `issue`, `stage` or `state`, or at the start of a clause. After `host` it stays, as it
  // then says something of the host.
  new RegExp(
    String.raw`(?<=(?:^|[,;:(–—]|(?:\||\d|${START}(?:job|issue|stage|state|status|and))[\s)\]]*\s)\s*(?:${ADVERB}\s+)*)${START}(?:is|was|(?:has|had)(?:\s+${ADVERB})*\s+been)(?=\s+(?:${ADVERB}\s+)*(?:(?:the|an?)\s+)?(?:\||(?:queued|running|waiting|online|offline|on|job|stage|state)${END}))`,
    'giu',
  ),
];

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
    // A mark stays where a fact was, so that the `for` of `waiting for <host> 5m` is not read as the
    // label of the time.
    const facts = known.reduce((s, p) => s.replace(p, ` ${FACT} `), line);
    const rest = wordsOf(blanked(facts, JOINS));
    if (rest.some((w) => !NOT_A_REASON.has(w) && !w.startsWith('wait'))) return true;
    // `waiting on <host>` or `waits for the` before a stage name that was cut off.
    const at = rest.findIndex((w) => w.startsWith('wait'));
    return at >= 0 && rest.slice(at + 1).some((w) => !NOT_AFTER_WAIT.has(w) && !w.startsWith('wait'));
  });
}

// --- A Worker without a job list -------------------------------------------------------------

/** What was read to explain a Worker entry that has no job list; a failed read is its error. */
export interface UnlistedFacts {
  /** The commit the Worker's `/live` names, or null when it names none. */
  build: { commit: string | null } | { error: string };
  /** The latest image, the nibfin-core commit tagged with it and the main commits read to find it. */
  image: { digest: string; newSha: string; commits: string[] } | { digest?: string; error: string };
  queue: QueueCounts;
}

/**
 * Places the build of a Worker that lists no jobs against the latest image's commit, and names the
 * facts. Only a Worker shown to be behind explains the missing list as run state (Proposal R5.93);
 * a current one, or one that cannot be placed, does not.
 */
export function placeUnlisted({ build, image, queue }: UnlistedFacts): { behind: boolean; text: string } {
  const worker =
    'error' in build
      ? `the Worker's commit could not be read: ${build.error}`
      : `the Worker's /live names ${build.commit === null ? 'no commit' : `the commit ${build.commit}`}`;
  const latest =
    'error' in image
      ? `the commit of the latest image${image.digest ? ` ${image.digest}` : ''} could not be found: ${image.error}`
      : `the latest image ${image.digest} is of the commit ${image.newSha}`;
  const place = 'error' in build || 'error' in image ? undefined : placeCommit(build.commit, image.newSha, image.commits);
  let stands = 'unmatched: the two commits could not both be read';
  if (place) stands = place.at === 'unmatched' ? `unmatched: ${place.reason}` : place.at;
  const counts =
    'error' in queue
      ? `the Worker's queue counts in ${JSON_COMMAND} could not be read: ${queue.error}`
      : `${JSON_COMMAND} shows ${queue.queued} queued and ${queue.running} running on the Worker`;
  return { behind: place?.at === 'behind', text: `${worker}; ${latest}; the Worker's place: ${stands}; ${counts}` };
}

// --- Judges ----------------------------------------------------------------------------------

/** What was read of one situation: the JSON view's Worker and the text output, or why not. */
export interface Seen {
  json: Read<WorkerJobs>;
  text: Read<string>;
  /** The facts about a Worker whose entry in the JSON view has no job list. */
  unlisted?: string;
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

/** Why the expected job is not in the Worker's job list. */
function notListed(read: WorkerJobs, want: WantedJob, unlisted: string | undefined): string {
  const stages = read.jobs.filter((j) => ofIssue(j, want)).map((j) => j.stage);
  const why =
    read.list === 'absent'
      ? `the Worker's entry in nibfin.workers ${read.notList ? `has a \`jobs\` field that is no list but a ${read.notList}` : 'has no `jobs` field'}`
      : `the Worker's job list has ${stages.length ? `only the stage(s) ${stages.join(', ')}` : 'no job'} of ${want.repo}#${want.issue}`;
  return [why, ...(read.jobsError ? [`jobsError ${read.jobsError}`] : []), ...(read.list === 'absent' && unlisted ? [unlisted] : [])].join('; ');
}

function judgeJson(c: Check, read: WorkerJobs, want: WantedJob, e: Expected, unlisted: string | undefined): void {
  const at = `${e.when}: ${JSON_COMMAND}: expected ${expectedText(want, e)}`;
  const entries = entriesOf(read, want);
  const good = (j: ListedJob) => (e.host === null ? j.host === undefined : j.host === e.host) && (!e.waits || j.reason !== undefined);
  if (entries.some(good)) return;
  const [first] = entries;
  if (first) {
    c.fail('R5.43', `${at}; its entry in the Worker's job list is ${JSON.stringify(first.raw)}`);
    return;
  }
  c.fail('R5.43', `${at}; it is not listed: ${notListed(read, want, unlisted)}`);
}

function judgeText(c: Check, text: string, want: WantedJob, e: Expected, names: TextNames, unlisted: string | undefined): void {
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
    const shown = stages.length ? `, only job lines of the stage(s) ${stages.join(', ')} for ${want.repo}#${want.issue}` : '';
    c.fail('R5.43', `${at}; it has no lines of that job${shown}${unlisted ? `; ${unlisted}` : ''}`);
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
  if ('value' in seen.json) judgeJson(c, seen.json.value, want, e, seen.unlisted);
  if ('value' in seen.text) judgeText(c, seen.text.value, want, e, names, seen.unlisted);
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
