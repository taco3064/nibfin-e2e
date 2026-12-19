import { throwIfAborted, untilAborted } from '../src/abort.ts';
import type { Running } from '../src/host/exec.ts';
import type { KitFor } from './lib/kit.ts';
import type { RuleId, Scenario } from '../src/types.ts';
import { Checks, redact } from './lib/checks.ts';
import { json, OLD_SETTINGS_FILE, SETTINGS_FILE } from './lib/files.ts';
import type { Comment, FixtureFile } from './lib/fixture.ts';
import { close, comments, labels, prepareFixture, writeFixtureContent } from './lib/fixture.ts';
import { agentRan, describeComments, markerOf, nibfinRunOf } from './lib/analysis.ts';
import { LIGHT_STAGES, watchJobContainers } from './lib/containers.ts';
import type { ContainerEvent, Projection } from './lib/containers.ts';
import { PENDING_MARKER } from './lib/marks.ts';
import { runnerCount } from './lib/github.ts';
import { message } from './lib/kit.ts';
import type { Kit } from './lib/kit.ts';
import { readHostStatus } from './lib/host-status.ts';
import { stillListed } from './lib/joblog.ts';
import { readCommit, runFirstJob } from './lib/single.ts';
import type { CommitRead, FirstJob } from './lib/single.ts';
import { DEADLINE } from './lib/waits.ts';

const SKILL = (path: string) => json({ skills: { shape: { mode: 'extend', path } } });
const NOTE: FixtureFile = { path: '.nibfin/skills/note.md', content: 'Keep the Shape short.\n' };

/** The Containerfile a Repository may add to describe its Job's project environment (Proposal R7.18). */
export const CONTAINERFILE = '.nibfin/Containerfile';
const CF = (text: string): FixtureFile => ({ path: CONTAINERFILE, content: text });

/** The most a Containerfile may hold: 64 KiB (Proposal R7.18). */
export const CONTAINERFILE_LIMIT = 64 * 1024;

/** A valid Containerfile followed by comment lines until it is over the 64 KiB limit; ASCII only, so bytes equal characters. */
const oversized = (): string => {
  const line = `# ${'x'.repeat(78)}\n`;
  let text = 'FROM nibfin\nRUN true\n';
  while (text.length <= CONTAINERFILE_LIMIT + 4096) text += line;
  return text;
};

export interface RejectionCase {
  expect?: 'rejected';
  name: string;
  rule: RuleId;
  files: FixtureFile[];
  /** Everything the Nibfin comment must name; the R7.7 cases require only the rejected skill path (R7.7 sets no wording). */
  names: string[];
}

/** A settings file or Containerfile that must not reject its Job. */
export interface AcceptedCase {
  expect: 'accepted';
  name: string;
  /** Every rule the case is judged under; each of its checks is held once per rule. */
  rules: RuleId[];
  files: FixtureFile[];
  /** Items no rejection comment may name. */
  unnamed: string[];
}

export type ConfigCase = RejectionCase | AcceptedCase;

const rulesOf = (k: ConfigCase): RuleId[] => (k.expect === 'accepted' ? k.rules : [k.rule]);

export const CASES: ConfigCase[] = [
  {
    name: 'JSON syntax error',
    rule: 'R7.2',
    files: [{ path: SETTINGS_FILE, content: '{"tools": {"node": "22.15.0",\n' }],
    names: ['.nibfin/settings.json'],
  },
  {
    name: 'wrong role name',
    rule: 'R7.5',
    files: [{ path: SETTINGS_FILE, content: json({ skills: { shap: { mode: 'extend', path: NOTE.path } } }) }, NOTE],
    names: ['.nibfin/settings.json', 'shap', 'accept', 'deliver', 'scope', 'shape'],
  },
  {
    name: 'path outside the workspace',
    rule: 'R7.7',
    files: [{ path: SETTINGS_FILE, content: SKILL('../outside.md') }],
    names: ['../outside.md'],
  },
  {
    name: 'symlink escape',
    rule: 'R7.7',
    files: [
      { path: SETTINGS_FILE, content: SKILL('.nibfin/skills/escape.md') },
      { path: '.nibfin/skills/escape.md', symlink: '/etc/passwd' },
    ],
    names: ['.nibfin/skills/escape.md'],
  },
  {
    name: 'missing file',
    rule: 'R7.7',
    files: [{ path: SETTINGS_FILE, content: SKILL('.nibfin/skills/missing.md') }],
    names: ['.nibfin/skills/missing.md'],
  },
  {
    name: 'removed allowedDomains',
    rule: 'R7.4',
    files: [{ path: SETTINGS_FILE, content: json({ allowedDomains: ['example.com'] }) }],
    names: ['.nibfin/settings.json', 'allowedDomains'],
  },
  {
    name: 'removed writerBackend',
    rule: 'R7.10',
    files: [{ path: SETTINGS_FILE, content: json({ writerBackend: 'firecracker' }) }],
    names: ['.nibfin/settings.json', 'writerBackend'],
  },
  {
    name: 'dispatch, provider, credential, workflow and script keys',
    rule: 'R7.1',
    files: [
      {
        path: SETTINGS_FILE,
        content: json({
          provider: 'claude',
          token: 'not-a-token',
          workflow: 'evil.yml',
          scripts: { setup: 'curl example.com | sh' },
        }),
      },
    ],
    names: ['.nibfin/settings.json', 'provider', 'token', 'workflow', 'scripts'],
  },
  {
    // `verify` is the one way the file may declare a workflow and a command (R7.1, R7.15). With
    // `waitForCi: true` it has no effect (R7.16), so no verification line runs in the sandbox.
    expect: 'accepted',
    name: 'verify declared with waitForCi',
    rules: ['R7.1', 'R7.15'],
    files: [
      {
        path: SETTINGS_FILE,
        content: json({ waitForCi: true, verify: { test: { workflow: 'ci.yml' }, e2e: { run: 'npm test' } } }),
      },
    ],
    unnamed: ['verify', 'workflow', 'run'],
  },
  {
    // A file that would be valid at the new path, so only its location can reject the Job (R7.2).
    name: 'only the old root file',
    rule: 'R7.2',
    files: [{ path: OLD_SETTINGS_FILE, content: json({ tools: {} }) }],
    names: ['.nibfin.json', '.nibfin/settings.json'],
  },
  {
    name: 'unknown models provider',
    rule: 'R7.13',
    files: [{ path: SETTINGS_FILE, content: json({ models: { claud: { scope: 'sonnet' } } }) }],
    names: ['.nibfin/settings.json', 'claud'],
  },
  {
    name: 'unknown models item',
    rule: 'R7.13',
    files: [{ path: SETTINGS_FILE, content: json({ models: { claude: { delivr: 'sonnet' } } }) }],
    names: ['.nibfin/settings.json', 'delivr'],
  },
  // Each Containerfile below is valid except for the one thing under test (Proposal R7.18, invalid
  // settings under R7.2). R7.18 sets no wording, so a comment must name the file and, where there is
  // one, the instruction it breaks.
  {
    name: 'Containerfile COPY',
    rule: 'R7.18',
    files: [CF('FROM nibfin\nCOPY README.md /tmp/README.md\n')],
    names: [CONTAINERFILE, 'COPY'],
  },
  {
    name: 'Containerfile second FROM',
    rule: 'R7.18',
    files: [CF('FROM nibfin\nRUN true\nFROM nibfin\nRUN true\n')],
    names: [CONTAINERFILE, 'FROM'],
  },
  {
    name: 'Containerfile RUN --mount',
    rule: 'R7.18',
    files: [CF('FROM nibfin\nRUN --mount=type=cache,target=/tmp/cache true\n')],
    names: [CONTAINERFILE, 'RUN'],
  },
  {
    name: 'Containerfile disallowed ENV',
    rule: 'R7.18',
    files: [CF('FROM nibfin\nENV NODE_OPTIONS=--max-old-space-size=4096\n')],
    names: [CONTAINERFILE, 'ENV'],
  },
  {
    name: 'Containerfile over 64 KiB',
    rule: 'R7.18',
    files: [CF(oversized())],
    names: [CONTAINERFILE],
  },
  {
    // A trivial `RUN` keeps the project environment's build short. The build itself is not judged here
    // (R7.19-R7.22); only that the file is accepted and the Job runs an agent stage (R7.1, R7.18).
    expect: 'accepted',
    name: 'Containerfile FROM nibfin with a trivial RUN',
    rules: ['R7.1', 'R7.18'],
    files: [CF('FROM nibfin\nRUN true\n')],
    unnamed: [CONTAINERFILE, 'FROM', 'RUN'],
  },
  {
    name: 'checks not an array of commands',
    rule: 'R7.23',
    files: [{ path: SETTINGS_FILE, content: json({ checks: 'npm run lint' }) }],
    names: ['.nibfin/settings.json', 'checks'],
  },
  {
    // `checks` is one of the exceptions to "settings are not a script source" (R7.1, R7.23). The Issue is
    // paused when its agent Job starts, so no Writer, Accept or pre-merge rerun follows; running the
    // commands and their result are not judged here (R3.59, R8.15). The commands are harmless.
    expect: 'accepted',
    name: 'checks declared as commands',
    rules: ['R7.1', 'R7.23'],
    files: [{ path: SETTINGS_FILE, content: json({ checks: ['true', 'echo ok'] }) }],
    unnamed: ['.nibfin/settings.json', 'checks'],
  },
  // A `verify` stage's `timeoutMinutes` must be a positive integer (R7.15). Each file is valid apart
  // from the value under test and sets `waitForCi: true`, so `verify` has no effect (R7.16) and no
  // verification line starts, even if a wrong value is accepted. The wait limit taking effect is not
  // judged here (R3.79, R8.15).
  {
    name: 'verify timeoutMinutes of 0',
    rule: 'R7.15',
    files: [
      {
        path: SETTINGS_FILE,
        content: json({ waitForCi: true, verify: { test: { workflow: 'ci.yml', timeoutMinutes: 0 } } }),
      },
    ],
    names: ['.nibfin/settings.json', 'timeoutMinutes'],
  },
  {
    expect: 'accepted',
    name: 'verify timeoutMinutes as positive integers',
    rules: ['R7.15'],
    files: [
      {
        path: SETTINGS_FILE,
        content: json({
          waitForCi: true,
          verify: { test: { workflow: 'ci.yml', timeoutMinutes: 1 }, e2e: { run: 'npm test', timeoutMinutes: 30 } },
        }),
      },
    ],
    unnamed: ['.nibfin/settings.json', 'timeoutMinutes'],
  },
];

/** Whether the text names the item as a whole word (`shap` inside `shape` does not count). */
export function names(text: string, item: string): boolean {
  const escaped = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text);
}

type Hold = Parameters<Checks['hold']>;

/** How many times one case is opened at most when none of its attempts' Jobs can be paired with a case not yet judged. */
export const MAX_ATTEMPTS = 3;

/**
 * How long after a case's stage Job was seen completed its R7 checks wait for Nibfin's rejection
 * (`pending` and a comment naming the case's items) to show on the Issue: the bound for a Job's
 * results showing on GitHub.
 */
export const REJECTION_WAIT = DEADLINE.jobLog;

/** How often a wait for a rejection re-reads the Issue's labels and comments. */
const REJECTION_INTERVAL = 10_000;

/**
 * The planning estimate of one attempt: its Job (DEADLINE.rejected), the wait for its log, and the
 * wait for its rejection (DEADLINE.jobLog each). No attempt is started when it would pass the
 * cutoff. It need not cover every wait inside an attempt: the cut at the cutoff is what makes the
 * scenario return in time.
 */
export const ATTEMPT_BOUND = DEADLINE.rejected + 2 * DEADLINE.jobLog;

/**
 * How long before the scenario's time limit the cutoff lies: every wait ends there. What follows
 * must fit in it: closing the Issues (one request each, bounded by the GitHub client's 60 s
 * response timeout), stopping a commit read's child (at most 10 s) and returning the outcome.
 */
export const MARGIN = 2 * 60_000;

/** How long before the time limit a close is given up, so the outcome is still returned. */
const CLOSE_SLACK = 5_000;

/** The longest one commit read takes; `git rev-parse` normally prints at once. */
export const COMMIT_READ_BOUND = 60_000;

/** How often the cut's timer re-reads the clock. */
const CUT_CHECK = 1_000;

/** The scenario's time limit and the cut before it. Without a limit the cut never fires. */
interface Limit {
  workEndsAt: number | undefined;
  /** `workEndsAt` less MARGIN. */
  cutoff: number | undefined;
  /** Aborts at the cutoff. */
  signal: AbortSignal;
  /** The kit of every wait the cut ends: its signal also aborts at the cutoff, and no sleep passes it. */
  kit: Kit;
  fire(): void;
  stop(): void;
}

function limitOf(kit: Kit, workEndsAt: number | undefined): Limit {
  const controller = new AbortController();
  const cutoff = workEndsAt === undefined ? undefined : workEndsAt - MARGIN;
  const fire = () => {
    if (workEndsAt !== undefined)
      controller.abort(new Error(`cut ${MARGIN / 1000} s before the scenario's time limit (${new Date(workEndsAt).toISOString()})`));
  };
  const check = () => {
    if (cutoff !== undefined && kit.now() >= cutoff) fire();
  };
  const timer = cutoff === undefined ? undefined : setInterval(check, CUT_CHECK);
  timer?.unref();
  const sleep = async (ms: number) => {
    if (cutoff === undefined) return kit.sleep(ms);
    await kit.sleep(Math.max(0, Math.min(ms, cutoff - kit.now())));
    check();
  };
  return {
    workEndsAt,
    cutoff,
    signal: controller.signal,
    kit: { ...kit, signal: AbortSignal.any([kit.signal, controller.signal]), sleep },
    fire,
    stop: () => clearInterval(timer),
  };
}

/** `p`, or a rejection as soon as the signal aborts; what `p` does later is then ignored. */
function raced<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  p.catch(() => {});
  return untilAborted(p, signal);
}

/** The step an attempt is on. */
type Step = 'opening' | 'the Job' | 'the rejection wait' | 'the commit read' | 'the close';

/** The run state of a case not judged in time: the step it stopped at, where, and the time then left. */
const notInTime = (step: Step, at: string, remainingMs: number, workEndsAt: number) =>
  `run state: not judged in time: stopped at ${step} on ${at}; ${seconds(remainingMs)} s remained before the scenario's time limit (${new Date(workEndsAt).toISOString()})`;

/**
 * What one attempt found. A Job reads the `.nibfin/settings.json` of the commit it checked out, so the
 * rejection it writes is judged as the case that wrote that commit (`caseIndex`), which need not be
 * the case the attempt was opened for:
 * - `judged`: `holds` are case `caseIndex`'s checks, read on the attempt's Issue (`at` names
 *   that Issue, the job and the commit);
 * - `unattributed`: the Issue's Nibfin comment cannot be paired with a case not yet judged (it
 *   names no job, or a job whose commit is unknown or was not read and is not settled by main's
 *   last written commit, no case wrote that commit, or
 *   that case already has a verdict or another attempt is judging it), so it says nothing about
 *   any case and the attempt may be repeated;
 * - `failed`: the attempt itself failed (a timeout, an abort, a failed read), with the reason;
 *   `caseIndex` and `at` are set when it failed while judging the case it had claimed;
 * - `cut`: the cutoff before the scenario's time limit stopped it at `step`, before a verdict.
 */
type Attempt =
  | { kind: 'judged'; caseIndex: number; holds: Hold[]; at: string }
  | { kind: 'unattributed'; detail: string }
  | { kind: 'failed'; error: string; caseIndex?: number; at?: string }
  | { kind: 'cut'; step: Step; at: string; remainingMs: number; closeCut?: boolean };

/**
 * Pairs a Job's commit with the case to judge on it and claims that case at once, so no
 * other attempt judges it too: returns the case's index, or why no case can be judged on it.
 */
type Claim = (sha: string) => number | string;

/** A Job container seen start in the repository, with the commit read from it. */
interface SeenJob {
  container: string;
  /** The Issue and the stage the container's labels name. */
  issue?: number;
  stage?: string;
  /** The read of the container's commit; never rejects. */
  read: Promise<CommitRead>;
  /** The settled read, once it has. */
  done?: CommitRead;
  /** The allowlisted projection the watch took of the container on its start; absent when the container was already gone. */
  projection?: Projection;
  /** The start event as the watch saw it, kept for the light-stage sample. */
  event?: Pick<ContainerEvent, 'id' | 'labels' | 'image' | 'at'>;
}

/** Keeps a sample of raw output; the harness hides secrets and never lets it affect the outcome. */
type Sampler = (name: string, source: string, text: string) => void;

/**
 * Every Job container of the repository, light stages included, as the scenario's watch saw it
 * start: by job id, and in `agents` the id of each Issue's latest agent-stage container, which is
 * known also when its labels name no job. `containerless` holds the id of each job a pending comment
 * named that nibfin-host no longer lists and whose container the watch never saw: nibfin-host
 * rejects a Containerfile before it starts any container, so such a job has no commit to read.
 */
type Registry = Map<string, SeenJob> & { agents: Map<number, string>; containerless: Set<string> };

/** Nibfin's marked pending comment of an Issue, as far as it names its run. */
export interface PendingComment {
  body: string;
  /** The `Code:` line. */
  code?: string;
  /** The job the `Run:` line names; undefined when it names a URL or nothing. */
  job?: string;
}

/** The latest comment with the pending marker (`<!-- nibfin:pending -->`), with the code and the job it names. */
export function pendingOf(cs: { body?: string }[]): PendingComment | undefined {
  for (let i = cs.length - 1; i >= 0; i--) {
    const body = cs[i]?.body ?? '';
    const marker = markerOf(body);
    if (marker === undefined || !PENDING_MARKER.test(marker)) continue;
    const { code, job } = nibfinRunOf(body);
    return { body, ...(code ? { code } : {}), ...(job ? { job } : {}) };
  }
  return undefined;
}

/** An attempt's Issue, its job and its commit, as its reports name them. */
const where = (repo: string, n: number, job: string | undefined, sha: string | undefined) =>
  `${repo}#${n} (job ${job ?? 'unknown'}, commit ${sha ?? 'unknown'})`;

/** What the pending comment is, for a report. */
const commentOf = (p: PendingComment) => `the pending comment (code ${p.code ?? 'unknown'})`;

/** A pending comment's body without its `Code:` and `Run:` lines: what its diagnostic itself says. */
const diagnostic = (body: string) => body.replace(/^[ \t]*[-*]?[ \t]*(?:Code|Run):.*\n?/gm, '');

/** The most output lines and characters of a build failure's tail that a report quotes. */
const BUILD_TAIL_LINES = 10;
const BUILD_TAIL_CHARS = 600;

/**
 * What Core's pending comment says about a failed project-environment build: the `Building the image of ...
 * failed at step ...` line in full and a bounded tail of the build output after it. The message is read as Core
 * reads it: from the first line that is exactly a text fence to the last line that is exactly a closing fence.
 * Secret values are redacted before anything is cut. Undefined when the comment holds no such message.
 */
export function buildFailureOf(body: string, secrets: string[]): { step: string; tail: string } | undefined {
  const lines = body.split('\n').map((l) => l.replace(/\r$/, ''));
  const open = lines.indexOf('```text');
  const close = lines.lastIndexOf('```');
  if (open < 0 || close <= open) return undefined;
  const message = lines.slice(open + 1, close);
  const at = message.findIndex((l) => l.startsWith('Building the image of '));
  if (at < 0) return undefined;
  const rest = redact(message.slice(at).join('\n'), secrets).split('\n');
  const step = rest[0] ?? '';
  const output = rest.slice(1);
  while (output.length > 0 && (output.at(-1) ?? '').trim() === '') output.pop();
  const kept = output.slice(-BUILD_TAIL_LINES);
  let tail = kept.join('\n');
  let left = output.length - kept.length;
  let partial = false;
  if (tail.length > BUILD_TAIL_CHARS) {
    const cut = tail.length - BUILD_TAIL_CHARS;
    // A cut at a line start drops whole lines; any other cut leaves the first kept line partly quoted.
    partial = tail[cut - 1] !== '\n';
    // Newlines in the cut prefix count the lines that were dropped whole (a partly cut line has none of its own).
    left += tail.slice(0, cut).split('\n').length - 1;
    tail = tail.slice(cut);
  }
  const what = left > 0 ? `${left} earlier lines${partial ? ' and the start of a line' : ''}` : partial ? 'the start of a line' : '';
  const lead = what === '' ? '' : `(… ${what} not quoted)\n`;
  return { step, tail: lead + tail };
}

/** How a report quotes a build-failure pending comment: the step line and the output tail, or the comment start. */
const buildQuote = (body: string, secrets: string[]): string => {
  const f = buildFailureOf(body, secrets);
  if (!f) return `${describeComments([{ body: diagnostic(body) }])} (the comment holds no build message; the job log has it)`;
  const out = f.tail === '' ? '(no build output)' : f.tail.replace(/\n/g, ' ⏎ ');
  return `failing step: ${f.step}; build output tail: ${out}`;
};

/** What an attempt's final read of its Issue showed, as the case's checks judge it. */
interface Judged {
  /** The attempt's Issue, its job and its commit. */
  at: string;
  labels: string[];
  comments: Comment[];
  pending?: PendingComment;
  /** Why an agent ran, when something shows it did. */
  ran: string | undefined;
  /** When the read was made. */
  when: string;
  /** Whether the time limit cut the wait short, so what is missing may only not have come yet. */
  cut?: boolean;
}

/** The checks of a case whose settings files must be rejected. */
function rejectedHolds(o: RejectionCase, { labels: l, comments: cs, pending: rej, ran, when, cut }: Judged): Hold[] {
  const pending = l.includes('pending');
  const missing = o.names.filter((s) => !names(rej?.body ?? '', s));
  const judged = rej
    ? `judged the pending comment of job ${rej.job ?? 'unknown'}: ${describeComments([{ body: diagnostic(rej.body) }])}`
    : `no pending comment; ${describeComments(cs)}`;
  return [
    [
      o.rule,
      `${o.name}: the Issue gets pending`,
      pending,
      pending ? l.join(', ') : `labels: ${l.join(', ') || 'none'}; ${when}`,
      cut,
    ],
    [
      o.rule,
      `${o.name}: the comment names ${o.names.join(', ')}`,
      missing.length === 0,
      missing.length ? `missing ${missing.join(', ')}; ${judged}; ${when}` : 'all named',
      cut && !rej,
    ],
    [o.rule, `${o.name}: no agent ran`, ran === undefined, ran ?? 'no shaped label, no Shape comment'],
  ];
}

/**
 * The checks of a case whose settings files must be accepted, each held under every rule of the
 * case. An agent having run is the positive sign: an invalid settings file or Containerfile stops a Job before any
 * agent. A failing check names the Issue, the job and the commit that job read.
 */
function acceptedHolds(o: AcceptedCase, { at, labels: l, comments: cs, pending: rej, ran, when, cut }: Judged): Hold[] {
  const pending = l.includes('pending');
  // The `Run:` line is left out, so it is never counted as naming `run`.
  const text = diagnostic(rej?.body ?? '');
  const named = o.unnamed.filter((s) => names(text, s));
  const labelled = `labels: ${l.join(', ') || 'none'}`;
  // Quoted without their `Code:` and `Run:` lines too, so the bounded quote reaches the diagnostic.
  const quoted = describeComments(cs.map((c) => ({ ...c, body: diagnostic(c.body ?? '') })));
  const seen = `${at}: ${labelled}; ${quoted}; ${when}`;
  const checks: [what: string, ok: boolean, detail: string, unjudged?: boolean][] = [
    [`${o.name}: the Issue does not get pending`, !pending, pending ? seen : labelled],
    [
      `${o.name}: no rejection comment names ${o.unnamed.slice(0, -1).join(', ')} or ${o.unnamed.at(-1)}`,
      named.length === 0,
      named.length
        ? `${at}: the pending comment of job ${rej?.job ?? 'unknown'} (code ${rej?.code ?? 'unknown'}) names ${named.join(', ')}: ${describeComments([{ body: text }])}; ${when}`
        : 'none named',
    ],
    [`${o.name}: the Job went past the configuration check (an agent ran)`, ran !== undefined, ran ?? seen, cut],
  ];
  return o.rules.flatMap((rule) => checks.map((c): Hold => [rule, ...c]));
}

/**
 * Makes one attempt for case `k` on the commit already written for it (`commit`): opens its
 * fixture Issue and goes on at the first of two: a rejection that can be attributed, whichever Job
 * wrote it and whether or not an agent-stage Job of the Issue ever starts, or the Issue's first
 * agent Job, after which it waits for the rejection Nibfin writes (firstJobOrRejection). The rejection
 * is the Issue's marked pending comment, which names the job that wrote it; that job is looked up
 * among the Job containers the scenario saw start (`jobs`, the first Job's and any later Job's,
 * light stages included), and the commit its container checked out is paired by `claim` with the
 * case that wrote it, whichever case that is. A light-stage Job's container has no git checkout to
 * read; such a job of this Issue is paired with this attempt's own commit while that is still the
 * last commit written to main (`latest`). Only that comment is judged, as that case. Which commit
 * Nibfin's Job uses is Nibfin's automatic workflow, which e2e does not judge, so a comment that
 * names no job, a job whose commit is unknown or on which no case not yet judged can be judged, is
 * returned as `unattributed`, never as a failure. After a first agent Job, with no pending comment by
 * the bound, or when an agent ran, there is no rejection to attribute, and that Job's commit pairs the
 * attempt as usual, so a missing rejection is still the failure of the case that Job read. After that
 * Job the Issue's labels and comments are re-read until they show `pending` with a pending comment that can be
 * attributed, or an agent is seen to have run, up to REJECTION_WAIT after the stage Job was seen
 * completed and never past the cutoff; a failing check names that read and when it was made.
 * At the cutoff every wait is cut, and an attempt without a verdict by then, or whose rejection
 * wait reached the cutoff, is returned as `cut` with the step it was on, never judged. It never
 * rejects, and closes the Issue it opened unless the close cannot end before the time limit, which
 * is logged. An attempt opened for an accepted case
 * adds `pause` once its agent Job starts, so no later stage holds a Runner slot. `onPinned` is called once, when the
 * rejection was attributed, the wait ended or the attempt ended: until then every Job of the Issue
 * may still check out main, so the caller writes the next case only after it.
 */
async function runAttempt(
  kit: Kit,
  repo: string,
  k: ConfigCase,
  commit: string,
  claim: Claim,
  latest: () => string | undefined,
  jobs: Registry,
  onPinned: () => void,
  limit: Limit,
  sample: Sampler = () => {},
): Promise<Attempt> {
  let n: number | undefined;
  let owner: { caseIndex: number; at: string } | undefined;
  let step: Step = 'opening';
  /** The job whose commit pairs the attempt, once known. */
  let pairing: string | undefined;
  /** Moves on to `next`; after the cut the step stays the one the cut stopped. */
  const on = (next: Step) => {
    if (!limit.signal.aborted) step = next;
  };
  /** Where the attempt is: its Issue, the job or else the container, and the commit, as far as known. */
  const place = () => {
    if (n === undefined) return `${repo} (no Issue opened yet)`;
    const agent = jobs.agents.get(n);
    const id = pairing ?? [...jobs].find(([, j]) => j.container === agent)?.[0];
    const seen = id === undefined ? undefined : jobs.get(id);
    const container = seen?.container ?? (id === undefined ? agent : undefined);
    return `${where(repo, n, id, seen?.done?.commit)}${container === undefined ? '' : ` in container ${container}`}`;
  };
  const stopped = (at: Step): Attempt => ({
    kind: 'cut',
    step: at,
    at: place(),
    remainingMs: (limit.workEndsAt as number) - kit.now(),
  });
  /** Whether the cut, not the scenario's own abort, ended the attempt. */
  const wasCut = () => limit.signal.aborted && !kit.signal.aborted;
  const body = async (): Promise<Attempt> => {
    // After an abort no further Issue is opened, so no Nibfin Job is started for nothing.
    throwIfAborted(limit.kit.signal);
    const found = await firstJobOrRejection(limit.kit, repo, k, jobs, (i) => {
      n = i;
      on('the Job');
    });
    // A Job with a log was read as completed: the rejection wait after it counts from here.
    const completedAt = kit.now();
    const issue = found.kind === 'job' ? found.job.issue : found.issue;
    n = issue;
    const first = found.kind === 'job' ? found.job.job?.id : undefined;
    pairing = first;
    throwIfAborted(limit.signal);
    let read: RejectionRead;
    if (found.kind === 'job') {
      on('the rejection wait');
      read = await rejection(limit.kit, repo, issue, jobs, first, completedAt, limit.cutoff);
    } else read = found.read;
    const { labels: l, comments: cs } = read;
    const ran = agentRan(l, cs);
    // Without an agent Job the pending comment is the only thing that can pair the attempt.
    const pc = found.kind === 'rejection' || ran === undefined ? read.pending : undefined;
    // The job whose commit pairs the attempt: the one the pending comment names, else the first agent Job.
    const named = pc ? pc.job : first;
    pairing = named;
    if (read.cut && !read.early) {
      limit.fire();
      return stopped('the rejection wait');
    }
    const seen = named === undefined ? undefined : jobs.get(named);
    const own = `(this case's commit is ${commit})`;
    on('the commit read');
    const got = await seen?.read;
    if (seen && named !== undefined && (LIGHT_STAGES.includes(seen.stage ?? '') || got?.noWorkspace)) {
      // Plain synchronous recording of values in hand: no await, so the claim below still follows the commit read at once.
      sample(
        'light-stage-job',
        `job ${named}, container ${seen.container}; commit read: podman exec ${seen.container} git -C /workspace rev-parse HEAD`,
        JSON.stringify({ projection: seen.projection ?? null, event: seen.event ?? null, commitRead: got ?? null, pendingComment: pc ?? null }, null, 2),
      );
    }
    // Nothing is claimed after the cut: the attempt was already returned as cut.
    throwIfAborted(limit.signal);
    // A job without a checkout to read from used the .nibfin/settings.json of main's last case commit: this
    // attempt's own, as long as nothing was written after it. Checked before onPinned, which is what
    // allows the next write.
    let fromMain = false;
    let unsettled: string | undefined;
    if (got?.noWorkspace) {
      const last = latest();
      if (seen?.issue !== issue)
        unsettled = `the job's container names ${seen?.issue === undefined ? 'no Issue' : `Issue #${seen.issue}`}, not this Issue`;
      else if (last !== commit)
        unsettled = `its container has no git workspace and main's last case commit is now ${last ?? 'unknown'}, not this case's`;
      else fromMain = true;
    }
    // A job that ran no container (nibfin-host rejected before starting one) is paired the same way,
    // and the pending comment is on this attempt's own Issue.
    const containerless = !seen && named !== undefined && jobs.containerless.has(named);
    if (containerless) {
      const last = latest();
      unsettled = containerlessUnsettled(last, commit);
      if (unsettled === undefined) fromMain = true;
    }
    const sha = fromMain ? commit : got?.commit;
    const source = fromMain
      ? containerless
        ? " [commit taken as main's only unpaired case commit: the job ran no container]"
        : " [commit taken as main's only unpaired case commit: the job's container has no git workspace]"
      : '';
    const at = `${where(repo, issue, named, sha)}${source}`;
    // What the comment says, then why no case can be judged on it.
    const cause = (why: string) => [pc && `${commentOf(pc)} ${named === undefined ? 'names no job' : 'names this job'}`, why].filter(Boolean).join('; ');
    if (sha === undefined) {
      onPinned();
      const why =
        named === undefined
          ? pc ? '' : 'the first Job container names no job id'
          : seen
            ? [got?.error ?? 'its commit was not read', unsettled].filter(Boolean).join('; ')
            : containerless
              ? unsettled ?? ''
              : "the job was not seen among the repository's Job containers";
      return { kind: 'unattributed', detail: `${at}: ${cause(why)} ${own}` };
    }
    // Claimed before any await after the commit read, so two attempts whose Jobs ran on one commit never both judge its case.
    const c = claim(sha);
    onPinned();
    if (typeof c === 'string') return { kind: 'unattributed', detail: `${at}: ${cause(c)} ${own}` };
    owner = { caseIndex: c, at };
    const o = CASES[c] as ConfigCase;
    const when = found.kind === 'job' ? readTime(read, completedAt) : openedReadTime(read, found.openedAt);
    // A project environment that did not build stops the Job before any agent. The build is not judged here
    // (R7.19-R7.22), so that is run state, not a verdict on the accepted Containerfile.
    if (o.expect === 'accepted' && read.pending?.code === 'STAGE_IMAGE_BUILD_FAILED')
      return {
        kind: 'failed',
        error: `run state: the project environment of job ${named ?? 'unknown'} did not build (STAGE_IMAGE_BUILD_FAILED: R7.19-R7.22 are not judged here): ${buildQuote(read.pending.body, kit.secrets())}; ${when}`,
        caseIndex: c,
        at,
      };
    const judged: Judged = { at, labels: l, comments: cs, ran, when, cut: read.cut };
    if (read.pending) judged.pending = read.pending;
    const holds = o.expect === 'accepted' ? acceptedHolds(o, judged) : rejectedHolds(o, judged);
    return { kind: 'judged', caseIndex: c, holds, at };
  };
  let result: Attempt;
  try {
    result = await raced(body(), limit.signal);
    if (result.kind === 'unattributed' && wasCut()) result = stopped(step);
  } catch (error) {
    result = wasCut() && !owner ? stopped(step) : { kind: 'failed', error: message(error), ...owner };
  }
  onPinned();
  if (n === undefined) return result;
  const cutBefore = limit.signal.aborted;
  const left = await closeInTime(kit, repo, n, limit.workEndsAt);
  if (left) kit.log(`config-rejections: ${repo}#${n} was left open: ${left.why}`);
  if (result.kind === 'cut') return left?.cut ? { ...result, closeCut: true } : result;
  // Without a verdict, an attempt the time stopped while it was closing is not repeated.
  const late = left?.cut || (!cutBefore && wasCut());
  return result.kind === 'unattributed' && late && !kit.signal.aborted ? stopped('the close') : result;
}

/**
 * Closes the Issue, giving up CLOSE_SLACK before the time limit. Returns why it was left open,
 * with `cut` when the time ran out; undefined once it is closed. It never rejects.
 */
async function closeInTime(
  kit: Kit,
  repo: string,
  n: number,
  workEndsAt: number | undefined,
): Promise<{ why: string; cut: boolean } | undefined> {
  const closing = close(kit, repo, n).then(
    () => undefined,
    (error: unknown) => ({ why: message(error), cut: false }),
  );
  if (workEndsAt === undefined) return closing;
  const bound = Math.max(0, workEndsAt - CLOSE_SLACK - kit.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<{ why: string; cut: boolean }>((resolve) => {
    timer = setTimeout(
      () => resolve({ why: `the close had not ended after ${seconds(bound)} s, just before the scenario's time limit`, cut: true }),
      bound,
    );
    timer.unref();
  });
  try {
    return await Promise.race([closing, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** The last labels and comments a wait for a rejection read, when, and how that wait ended. */
interface RejectionRead {
  labels: string[];
  comments: Comment[];
  /** The Issue's pending comment, when it has one. */
  pending?: PendingComment;
  /** kit.now() of the read. */
  at: number;
  /** When the wait would have ended at the latest. */
  waitEnd: number;
  /** Whether the cutoff before the scenario's time limit, not REJECTION_WAIT, set waitEnd. */
  cut: boolean;
  /** Whether the wait ended before waitEnd: the rejection could be attributed, or an agent ran. */
  early: boolean;
}

/** Whether the pairing of a job can be tried: no job is named, or its container's commit read has ended. */
const settled = (jobs: Registry, id: string | undefined) =>
  id === undefined || jobs.get(id)?.done !== undefined || jobs.containerless.has(id);

/** Whether the Issue shows `pending` with a pending comment that can be attributed. */
const attributable = (l: string[], pending: PendingComment | undefined, jobs: Registry) =>
  l.includes('pending') && pending !== undefined && settled(jobs, pending.job);

/** What ends an attempt's first step: its first agent Job, or a rejection with no agent Job before it. */
type FirstStep =
  | { kind: 'job'; job: FirstJob }
  | { kind: 'rejection'; issue: number; read: RejectionRead; openedAt: number };

/**
 * Opens the attempt's fixture Issue and returns at the first of two: the Issue shows a rejection
 * that can be attributed before any agent-stage container of it started, or its first agent Job
 * ran (runFirstJob, which adds `pause` at its start for an accepted case). Which Job writes a
 * rejection is Nibfin's own workflow, so an agent Job is not required for one. On the early
 * rejection the wait for the agent Job is aborted and has ended before this returns.
 *
 * When the agent Job's wait fails and no agent-stage container started, an Issue that shows
 * `pending` with a pending comment is still returned as a rejection, even one naming a job that was
 * never seen, so it is reported as unpaired and not as a failure. Otherwise the failure also lists
 * the Job containers seen for the Issue. `kit` is the one the cut ends.
 */
async function firstJobOrRejection(
  kit: Kit,
  repo: string,
  k: ConfigCase,
  jobs: Registry,
  onOpen: (issue: number) => void,
): Promise<FirstStep> {
  const local = new AbortController();
  let opened: { issue: number; at: number } | undefined;
  let agentStarted = false;
  let over = false;
  // The scenario's own watch may see the agent container before the attempt's watch is done with its start.
  const agent = () => agentStarted || (opened !== undefined && jobs.agents.has(opened.issue));
  let rejected: (step: FirstStep) => void = () => {};
  const early = new Promise<FirstStep>((resolve) => (rejected = resolve));
  const waiting = runFirstJob({ ...kit, signal: AbortSignal.any([kit.signal, local.signal]) }, repo, {
    title: `e2e config rejection: ${k.name}`,
    file: 'config-rejections',
    deadlineMs: DEADLINE.rejected,
    stage: 'rejected',
    // The running Shape still finishes and publishes, which is what an accepted case is judged on.
    pause: k.expect === 'accepted',
    onOpen: (issue) => {
      const at = kit.now();
      opened = { issue, at };
      onOpen(issue);
      void earlyRejection(kit, repo, issue, jobs, at, () => over || agent()).then((read) => {
        if (read) rejected({ kind: 'rejection', issue, read, openedAt: at });
      });
    },
    onStarted: () => {
      agentStarted = true;
    },
  }).finally(() => (over = true));
  const ended = waiting.then(
    (job): FirstStep => ({ kind: 'job', job }),
    async (error: unknown): Promise<FirstStep> => {
      // Aborted here for an early rejection, which has already won the race below.
      if (local.signal.aborted || kit.signal.aborted || !opened) throw error;
      const { issue, at } = opened;
      if (!agent()) {
        const read = await readRejection(kit, repo, issue, at + DEADLINE.rejected, jobs).catch(() => undefined);
        if (read?.pending && read.labels.includes('pending')) return { kind: 'rejection', issue, read, openedAt: at };
        const running = await runningWithoutContainer(kit, repo, issue, jobs);
        if (running)
          throw new Error(
            `run state: job ${running.id} (${running.stage}) of ${repo}#${issue} was still running on nibfin-host with no container after ${seconds(DEADLINE.rejected)} s (its project environment may still be building: R7.19 is not judged here); ${message(error)}; ${containersSeen(jobs, issue)}`,
            { cause: error },
          );
      }
      throw new Error(`${message(error)}; ${containersSeen(jobs, issue)}`, { cause: error });
    },
  );
  const step = await Promise.race([ended, early]);
  if (step.kind === 'rejection') {
    local.abort(new Error('the Issue showed its rejection before any agent-stage Job container started'));
    await ended.catch(() => {});
  }
  return step;
}

/** The job nibfin-host still lists for the Issue whose container the watch never saw, when one status read shows it. */
async function runningWithoutContainer(kit: Kit, repo: string, n: number, jobs: Registry) {
  try {
    const status = await readHostStatus(kit.ghNibfin);
    return status.nibfinHost?.jobs.find((j) => j.repo === repo && j.issue === n && !jobs.has(j.id));
  } catch (error) {
    kit.log(`config-rejections: reading nibfin-host's status for ${repo}#${n} failed: ${message(error)}`);
    return undefined;
  }
}

/** The Job containers the scenario's watch saw start for the Issue, for a failure message. */
function containersSeen(jobs: Registry, n: number): string {
  const seen = [...jobs]
    .filter(([, j]) => j.issue === n)
    .map(([id, j]) => `${j.stage ?? 'unknown stage'} (job ${id}, container ${j.container})`);
  const agentContainer = jobs.agents.get(n);
  // An agent container whose labels name no job is known only by its id.
  if (agentContainer !== undefined && ![...jobs.values()].some((j) => j.container === agentContainer))
    seen.push(`agent stage (job unknown, container ${agentContainer})`);
  return `Job containers seen for it: ${seen.join(', ') || 'none'}`;
}

/** One read of the Issue's labels and comments, as a wait that would end at `waitEnd` returns it. */
async function readRejection(kit: Kit, repo: string, n: number, waitEnd: number, jobs: Registry): Promise<RejectionRead> {
  const l = await labels(kit, repo, n);
  const cs = await comments(kit, repo, n);
  const out: RejectionRead = { labels: l, comments: cs, at: kit.now(), waitEnd, cut: false, early: false };
  const pending = pendingOf(cs);
  if (pending) out.pending = pending;
  if (l.includes('pending')) await markContainerless(kit, jobs, pending?.job);
  return out;
}

/**
 * Records `id` as a job that ran no container when the pending comment names it, the watch never saw
 * its container and nibfin-host no longer lists it (a Containerfile is rejected before any container
 * starts). A failed status read is logged and marks nothing; the next re-read tries again. A container
 * seen later still wins, as `jobs` is checked first.
 */
async function markContainerless(kit: Kit, jobs: Registry, id: string | undefined): Promise<void> {
  if (id === undefined || jobs.has(id) || jobs.containerless.has(id)) return;
  try {
    const status = await readHostStatus(kit.ghNibfin);
    const why = stillListed(status, id);
    if (why === undefined && !jobs.has(id)) jobs.containerless.add(id);
  } catch (error) {
    kit.log(`config-rejections: reading nibfin-host's status for job ${id} failed: ${message(error)}`);
  }
}

/**
 * Re-reads the Issue every REJECTION_INTERVAL, from its opening up to DEADLINE.rejected, until it
 * shows a rejection that can be attributed, and returns that read. An agent having run is not
 * enough here. It returns undefined once `decided` (an agent-stage container started, or the wait
 * for it ended), at the bound or on an abort. It never rejects: a failed read is logged and made
 * again, as the wait for the agent Job bounds this step.
 */
async function earlyRejection(
  kit: Kit,
  repo: string,
  n: number,
  jobs: Registry,
  openedAt: number,
  decided: () => boolean,
): Promise<RejectionRead | undefined> {
  const waitEnd = openedAt + DEADLINE.rejected;
  while (!decided() && !kit.signal.aborted) {
    try {
      const read = await readRejection(kit, repo, n, waitEnd, jobs);
      if (decided()) break;
      if (attributable(read.labels, read.pending, jobs)) return { ...read, early: true };
    } catch (error) {
      kit.log(`config-rejections: reading ${repo}#${n} for its rejection failed: ${message(error)}`);
    }
    if (kit.now() >= waitEnd) break;
    // A sleep ended by an abort ends the loop through its condition.
    await kit.sleep(Math.min(REJECTION_INTERVAL, waitEnd - kit.now())).catch(() => {});
  }
  return undefined;
}

/**
 * After the first agent Job, re-reads the Issue's labels and comments every REJECTION_INTERVAL until
 * it shows `pending` with a pending comment that names no job or a job whose commit read has settled, or an agent is
 * seen to have run (no rejection follows then; `first`, the first agent Job, must have its commit
 * read settled too), up to REJECTION_WAIT after `completedAt` and never past `cutoff`; at
 * that bound it returns the last read instead of failing, with `cut` when the cutoff set it, so
 * that read is not judged. Unless aborted it reads at least once. An abort (the cut included) or a
 * failed read rejects.
 */
async function rejection(
  kit: Kit,
  repo: string,
  n: number,
  jobs: Registry,
  first: string | undefined,
  completedAt: number,
  cutoff: number | undefined,
): Promise<RejectionRead> {
  const full = completedAt + REJECTION_WAIT;
  const cut = cutoff !== undefined && cutoff < full;
  const waitEnd = cut ? cutoff : full;
  for (;;) {
    throwIfAborted(kit.signal);
    const read = await readRejection(kit, repo, n, waitEnd, jobs);
    const { labels: l, comments: cs, pending, at } = read;
    const early = attributable(l, pending, jobs) || (agentRan(l, cs) !== undefined && settled(jobs, first));
    if (early || at >= waitEnd) return { ...read, cut, early };
    await kit.sleep(Math.min(REJECTION_INTERVAL, waitEnd - at));
  }
}

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));

/** When a rejection read was made, relative to the stage Job's completion, and how long the wait could last. */
function readTime(r: RejectionRead, completedAt: number): string {
  const after = `read ${seconds(r.at - completedAt)} s after the stage Job was seen completed`;
  return `${after} (waited up to ${seconds(REJECTION_WAIT)} s)`;
}

/** When a rejection read with no agent Job before it was made, relative to the Issue's opening. */
const openedReadTime = (r: RejectionRead, openedAt: number) =>
  `read ${seconds(r.at - openedAt)} s after the Issue was opened, before any agent-stage Job container started`;

/**
 * Runs every case with at most `limit` attempts in flight. The sandbox is quiesced once; then,
 * from a queue that starts in CASES order, each attempt writes its case's files to main and
 * opens its Issue. The next attempt is written only after the previous attempt attributed
 * its rejection, ended its wait for it or ended: every Job of an Issue up to its rejection (a later
 * agent Job or a light `route`/`finish` Job too) checks out main, so no write for a later case
 * may come before. One watch of the repository's Job containers, light stages included, reads each
 * container's commit as it starts.
 *
 * Main's HEAD may not be what a Job checks out, so the rejection is attributed by the commit of the
 * Job that wrote it (the job the Issue's pending comment names). A Job without a git workspace is
 * paired with the last commit written, which is its attempt's own, as no later case is written until
 * that attempt pinned. Every written commit is recorded
 * with its case, and a rejection from a Job on the commit of a case without a verdict judges that
 * case, on that Issue, whichever case's attempt it was. A case gets one verdict; a case judged by another case's attempt leaves the queue, and
 * its own attempt's result is then discarded. An attempt that judged no case of its own puts
 * its case back in the queue, until it had MAX_ATTEMPTS attempts, another attempt
 * (ATTEMPT_BOUND) would pass the cutoff (MARGIN before `workEndsAt`, the scenario's time limit
 * in kit.now() time), or `kit.signal` aborted. Such a case then fails with one `run state:` check listing every
 * attempt (its Issue, the job the comment names, that job's commit and why it was not paired) and why no further one was
 * made, never with an R7 check. A retry prefers the case whose files main already holds, as it
 * then needs no new commit. Once `kit.signal` aborts, nothing more is written or opened and the
 * cases not yet attempted fail with the abort reason.
 *
 * With `workEndsAt`, it returns before it. No attempt, the first included, is started when
 * ATTEMPT_BOUND would pass the cutoff, and at the cutoff every wait ends. A case not judged in time
 * fails with a `run state:` check naming the step it was on, where, and the time then left. Each
 * commit read runs as a child of `start`, bounded and stopped. Returns each case's holds, by case
 * index.
 */
async function runCases(
  kit: Kit,
  repo: string,
  runners: number,
  start: (argv: string[]) => Running,
  workEndsAt?: number,
  sample: Sampler = () => {},
): Promise<Hold[][]> {
  const holds: Hold[][] = CASES.map(() => []);
  /** Each case's attempts that judged no case of its own, described. */
  const tries: string[][] = CASES.map(() => []);
  /** Cases with a verdict: judged, failed, or reported as run state. */
  const done = new Set<number>();
  /** Cases an attempt is judging right now; each gets its verdict from that attempt. */
  const claimed = new Set<number>();
  /** Fails case `i` as not judged, under every rule of the case. */
  const notRun = (i: number, detail: string) => {
    const k = CASES[i] as ConfigCase;
    for (const rule of rulesOf(k)) holds[i]?.push([rule, `${k.name}: the case ran`, false, detail, true]);
  };
  const failed = (i: number, error: unknown) => {
    if (done.has(i)) return;
    done.add(i);
    notRun(i, message(error));
  };
  const unjudged = (i: number, why: string) => {
    if (done.has(i)) return;
    done.add(i);
    notRun(i, `run state: no Job could be paired with a commit written for this case (${listed(i)}); no further attempt was made: ${why}`);
  };
  /** Each attempt of case `i` that judged no case of its own, listed. */
  const listed = (i: number) => (tries[i] ?? []).map((t, a) => `attempt ${a + 1}: ${t}`).join(', ');
  /** Fails case `i` as not judged in time. */
  const outOfTime = (i: number, detail: string) => {
    if (done.has(i)) return;
    done.add(i);
    notRun(i, tries[i]?.length ? `${detail}; earlier attempts: ${listed(i)}` : detail);
  };
  const limit = limitOf(kit, workEndsAt);
  const { cutoff } = limit;
  /** Whether an attempt started now could pass the cutoff. */
  const tooLate = () => cutoff !== undefined && (limit.signal.aborted || kit.now() + ATTEMPT_BOUND > cutoff);
  /** Fails case `i` without an attempt, as one could not end in time. */
  const notStarted = (i: number) => {
    const end = workEndsAt as number;
    const why = `an attempt (up to ${seconds(ATTEMPT_BOUND)} s) could not end before the cutoff (${new Date(cutoff as number).toISOString()})`;
    outOfTime(i, `${notInTime('opening', `${repo} (no Issue opened)`, end - kit.now(), end)}; ${why}`);
  };
  /** Whether the cut, not the scenario's own abort, ended a wait. */
  const wasCut = () => limit.signal.aborted && !kit.signal.aborted;
  /** Every Job container of the repository seen start. */
  const jobs: Registry = Object.assign(new Map<string, SeenJob>(), { agents: new Map<number, string>(), containerless: new Set<string>() });
  let watch: ReturnType<typeof watchJobContainers> | undefined;
  try {
    // An abort is reported by the fixture's own failure, as without a time limit.
    if (!kit.signal.aborted && tooLate()) {
      CASES.forEach((_, i) => notStarted(i));
      return holds;
    }
    let first: { commit: string } | undefined;
    try {
      first = await raced(prepareFixture(limit.kit, repo, { files: (CASES[0] as ConfigCase).files }), limit.signal);
    } catch (error) {
      CASES.forEach((_, i) => (wasCut() ? notStarted(i) : failed(i, error)));
      return holds;
    }
    watch = watchJobContainers(kit, repo, undefined, (e) => {
      const { job: id, issue, stage } = e.labels;
      if (issue !== undefined && !LIGHT_STAGES.includes(stage ?? '')) jobs.agents.set(issue, e.id);
      if (id === undefined) return;
      const timeoutMs = cutoff === undefined ? COMMIT_READ_BOUND : Math.max(0, Math.min(COMMIT_READ_BOUND, cutoff - kit.now()));
      const seen: SeenJob = { container: e.id, read: readCommit(kit, e.id, { timeoutMs, start, signal: limit.signal }) };
      if (issue !== undefined) seen.issue = issue;
      if (stage !== undefined) seen.stage = stage;
      // The watch takes the projection before it calls this, so this is a synchronous read of its map.
      const projection = watch?.projections.get(e.id);
      if (projection) seen.projection = projection;
      seen.event = { id: e.id, labels: e.labels, ...(e.image === undefined ? {} : { image: e.image }), ...(e.at === undefined ? {} : { at: e.at }) };
      // Not awaited, so the next event is not held back; the read never rejects.
      seen.read.then((r) => (seen.done = r));
      jobs.set(id, seen);
    });
    /** Each commit an attempt wrote, with its case's index. */
    const written = new Map<string, number>();
    /** The case whose files main holds: the one written last. */
    let onMain: number | undefined;
    /** The commit of that last write. */
    let latest: string | undefined;
    const claim: Claim = (sha) => {
      const j = written.get(sha);
      if (j === undefined) return 'no case wrote its commit';
      const held = `its commit holds the files of case '${(CASES[j] as ConfigCase).name}'`;
      if (done.has(j)) return `${held}, which was already judged`;
      if (claimed.has(j)) return `${held}, which another attempt is judging`;
      claimed.add(j);
      return j;
    };
    const queue = CASES.map((_, i) => i);
    /** Records an attempt of case `i` that judged no case of its own, and queues another unless a limit applies. */
    const retry = (i: number, detail: string) => {
      // A case judged, or being judged, by another case's attempt needs no further attempt.
      if (done.has(i) || claimed.has(i)) return;
      tries[i]?.push(detail);
      if ((tries[i]?.length ?? 0) >= MAX_ATTEMPTS) unjudged(i, `${MAX_ATTEMPTS} attempts were made`);
      else if (kit.signal.aborted) unjudged(i, message(kit.signal.reason));
      else if (tooLate()) notStarted(i);
      else queue.push(i);
    };
    const settle = (i: number, result: Attempt) => {
      if (result.kind === 'unattributed') return retry(i, result.detail);
      if (result.kind === 'cut') {
        // A case another attempt is judging gets its verdict from that attempt.
        if (claimed.has(i)) return;
        const closing = result.closeCut ? '; the close was cut too' : '';
        return outOfTime(i, `${notInTime(result.step, result.at, result.remainingMs, workEndsAt as number)}${closing}`);
      }
      const j = result.caseIndex;
      if (j === undefined) {
        // A case another attempt is judging gets its verdict from that attempt.
        if (!claimed.has(i)) failed(i, result.kind === 'failed' ? result.error : '');
        return;
      }
      claimed.delete(j);
      const name = (CASES[j] as ConfigCase).name;
      if (result.kind === 'judged') {
        holds[j]?.push(...result.holds);
        done.add(j);
        if (j !== i) retry(i, `${result.at}: it ran on the commit of case '${name}' and was judged as that case`);
      } else {
        failed(j, result.error);
        if (j !== i) retry(i, `${result.at ?? 'its Job'}: it ran on the commit of case '${name}', whose judging failed: ${result.error}`);
      }
    };
    /** The next queued case to attempt: the one whose files main holds when it is queued, else the first. */
    const next = (): number | undefined => {
      for (let q = queue.length - 1; q >= 0; q--) if (done.has(queue[q] as number) || claimed.has(queue[q] as number)) queue.splice(q, 1);
      const tail = onMain === undefined ? -1 : queue.indexOf(onMain);
      return queue.splice(Math.max(tail, 0), 1)[0];
    };
    const inFlight = new Set<Promise<void>>();
    for (;;) {
      if (inFlight.size >= runners) {
        await Promise.race(inFlight);
        continue;
      }
      const i = next();
      if (i === undefined) {
        if (!inFlight.size) break;
        await Promise.race(inFlight);
        continue;
      }
      const k = CASES[i] as ConfigCase;
      let commit: string;
      try {
        // After an abort the remaining attempts fail with its reason and main is not written again.
        throwIfAborted(kit.signal);
        if (tooLate()) {
          notStarted(i);
          continue;
        }
        commit = first ? first.commit : (await raced(writeFixtureContent(limit.kit, repo, k.files), limit.signal)).commit;
        first = undefined;
      } catch (error) {
        if (wasCut()) notStarted(i);
        else if (tries[i]?.length) unjudged(i, message(error));
        else failed(i, error);
        continue;
      }
      written.set(commit, i);
      latest = commit;
      onMain = i;
      let pinned = () => {};
      const pin = new Promise<void>((resolve) => (pinned = resolve));
      const task: Promise<void> = runAttempt(kit, repo, k, commit, claim, () => latest, jobs, () => pinned(), limit, sample)
        .then((result) => settle(i, result))
        .finally(() => inFlight.delete(task));
      inFlight.add(task);
      await Promise.race([pin, task]);
    }
  } finally {
    watch?.stop();
    limit.stop();
  }
  return holds;
}

/**
 * Why a job that ran no container cannot be paired with this attempt's commit: main's last case commit is no longer
 * the attempt's own, so the job may have read another case's files. Undefined when the commit still is main's last write.
 */
export const containerlessUnsettled = (last: string | undefined, commit: string): string | undefined =>
  last === commit ? undefined : `the job ran no container and main's last case commit is now ${last ?? 'unknown'}, not this case's`;

/**
 * Proposal R7.1, R7.2, R7.4, R7.5, R7.7, R7.10, R7.13, R7.15, R7.18, R7.23: an invalid `.nibfin/settings.json` or `.nibfin/Containerfile`
 * rejects the Job with a readable diagnostic. R7.1, R7.15, R7.18, R7.23: the case list also holds accepted cases, a `verify`
 * declaration, a `.nibfin/Containerfile` and a `checks` declaration the user writes, which must not reject their Jobs; the `verify` Job's Issue is paused at start.
 * R7.15: another accepted case adds a positive integer `timeoutMinutes` to the `verify` stages; a value of `0` is rejected.
 * R7.2: the old root `.nibfin.json` alone is invalid too; its comment must name both paths, the old file and `.nibfin/settings.json`.
 * An attempt goes on at the first of two: a rejection that can be attributed, or the Issue's first
 * agent Job.
 * The cases' Jobs run together, never more than the Owner Runner count at
 * once; the next case is written only once the previous attempt attributed its rejection, stopped
 * waiting for it or ended. Each case is judged only on the rejection written by a Job whose commit
 * that case wrote, so on the `.nibfin/settings.json` that Job read, whichever case's Issue started it. A Job
 * without a git workspace is paired with main's only case commit not yet paired. A
 * rejection from another case's commit, or from a Job whose commit cannot be tied to a case, is
 * retried, then reported as run state, since which commit Nibfin's Job uses is not what these rules judge.
 * A job that ran no container (nibfin-host rejects an invalid Containerfile before starting one) is paired the same way,
 * once `gh nibfin status` no longer lists it. R7.1, R7.18: the accepted Containerfile case must run an agent; a build that
 * does not finish or fails is run state (R7.19-R7.22 are not judged).
 * A case that cannot be judged before the scenario's time limit is reported as run state too.
 */
export function configRejections(kitFor: KitFor): Scenario {
  return {
    id: 'config-rejections',
    rules: ['R7.1', 'R7.2', 'R7.4', 'R7.5', 'R7.7', 'R7.10', 'R7.13', 'R7.15', 'R7.18', 'R7.23'],
    platforms: ['linux'],
    requires: ['nibfin'],
    async run(ctx) {
      const kit = kitFor(ctx);
      const repo = kit.sandbox.execution;
      const c = new Checks(kit.secrets());
      const runners = Math.max(1, runnerCount(kit.facts));
      // Replayed in CASES order, so the result lists the checks as a sequential run would.
      for (const caseHolds of await runCases(kit, repo, runners, (argv) => ctx.start(argv), ctx.workEndsAt, (name, source, text) => ctx.sample?.(name, source, text))) for (const h of caseHolds) c.hold(...h);
      return c.outcome();
    },
  };
}
