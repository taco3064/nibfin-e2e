// The judges of the mcp-issue-card scenario: the data behind the MCP App's Issue card and the answer
// it writes, against Proposal R14.20 and, for the `exclusion` tool's state names, R14.41. The data is `view_repo`'s and the `exclusion` tool's, and the
// GitHub reads are what they are held to. Each returns its problems without a rule id.
import { isDeepStrictEqual } from 'node:util';
import { decisionOption, ownWordsComment } from '../dashboard/checks.ts';
import { DECISION_OPTIONS } from '../dashboard/decision.ts';
import { redact } from '../lib/check.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import type { McpToolAnswer } from '../lib/mcp.ts';
import { newestRecords } from './newest-record.ts';
import { expectedStage } from './status-checks.ts';
import type { Judged } from './status-checks.ts';

type Json = Record<string, unknown>;

/** What GitHub's REST API reads of one fixture Issue. */
export interface RestFixture {
  state: string;
  title: string;
  html_url: string;
  labels: string[];
  comments: { id: number; body: string; author: string }[];
  /** Its `dependencies/blocked_by` list, for the blocked fixture only. */
  blockedBy?: { number: number; state: string }[];
}

export interface CardFixture {
  repo: string;
  number: number;
  /** Which fixture it is, as failures name it. */
  role: string;
}

/** The blockers the blocked fixture was given, one open and one closed. */
export interface Blockers {
  open: number;
  closed: number;
}

/** How the answer is given: the number of an option, or the person's own words. */
export type Decision = { option: number } | { reply: string };

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const object = (v: unknown): Json => (isObject(v) ? v : {});
export const quote = (v: unknown): string => (v === undefined ? 'absent' : redact(JSON.stringify(v)).slice(0, 200));
const nameOf = (f: CardFixture) => `${f.repo}#${f.number} (${f.role})`;
const lower = (v: unknown) => String(v).toLowerCase();

/** The fixture's entry of `view_repo`'s `issues`. */
export const issueOf = (view: Json, n: number): Json | undefined => objects(view.issues).find((i) => i.number === n);

const summaryOf = (view: Json, n: number): Json | undefined =>
  objects(object(view.summary).issues).find((i) => i.number === n);

const openOf = (issue: Json) => objects(issue.blockedBy).filter((b) => b.state === 'OPEN').length;

/** A tool's refusal code, from its structured content or the start of its text. */
export function refusalCode(a: McpToolAnswer): string | undefined {
  if (!a.isError) return undefined;
  const code = a.structuredContent?.code;
  return typeof code === 'string' ? code : /^\s*([A-Z][A-Z_]+)\b/.exec(a.text)?.[1];
}

/** A tool answer as a failure quotes it. */
export const answerQuote = (a: McpToolAnswer): string =>
  a.error
    ? `the JSON-RPC error ${a.error.code}: ${redact(a.error.message).slice(0, 200)}`
    : a.isError
      ? `the refusal ${refusalCode(a) ?? ''}: ${redact(a.text).slice(0, 200)}`
      : `an answer: ${quote(a.structuredContent)}`;

/**
 * The card's title, link, stage and open blocker count of one fixture against GitHub. `blockers` are
 * given only for the blocked fixture, and only when both its edges read back.
 */
export function cardProblems(view: Json, f: CardFixture, rest: RestFixture, blockers?: Blockers): string[] {
  const issue = issueOf(view, f.number);
  const summary = summaryOf(view, f.number);
  const problems: string[] = [];
  const say = (p: string) => problems.push(`${nameOf(f)} ${p}`);
  if (!issue) say('is not listed in issues');
  if (!summary) say('is not listed in summary.issues');
  if (!issue) return problems;
  if (issue.title !== rest.title) say(`has title ${quote(issue.title)}, but GitHub reads ${quote(rest.title)}`);
  if (issue.url !== rest.html_url) say(`has url ${quote(issue.url)}, but GitHub reads ${quote(rest.html_url)}`);
  const stage = expectedStage(rest.labels);
  if (issue.stage !== stage) say(`has stage ${quote(issue.stage)}, but its labels give ${quote(stage)}`);
  if (!summary) return problems;
  const count = summary.openBlockers;
  if (count !== openOf(issue)) say(`has openBlockers ${quote(count)}, but blockedBy ${quote(issue.blockedBy)}`);
  if (rest.blockedBy) {
    const open = rest.blockedBy.filter((b) => b.state === 'open').length;
    if (count !== open) say(`has openBlockers ${quote(count)}, but GitHub lists ${open} open blocker(s)`);
  }
  if (blockers) {
    if (count !== 1) say(`has openBlockers ${quote(count)}, expected 1`);
    for (const [number, state] of [[blockers.open, 'OPEN'], [blockers.closed, 'CLOSED']] as const)
      if (!objects(issue.blockedBy).some((b) => b.number === number && b.state === state))
        say(`does not list the blocker #${number} as ${state} in blockedBy ${quote(issue.blockedBy)}`);
  }
  return problems;
}

/** Every Issue's open blocker count against its `blockedBy` (R14.20 shows that count). */
export function blockerCountProblems(view: Json): string[] {
  return objects(view.issues).flatMap((i) => {
    const count = summaryOf(view, Number(i.number))?.openBlockers;
    return count === openOf(i)
      ? []
      : [`#${String(i.number)} has openBlockers ${quote(count)}, but ${openOf(i)} OPEN entries in blockedBy`];
  });
}

const endOf = (j: { endedAt?: unknown }) => Date.parse(String(j.endedAt));
// The card gives end times in milliseconds and `gh nibfin status --json` in whole seconds with the
// fraction dropped, so a job is held to its record by the whole second, the precision both share.
const endSecond = (j: { endedAt?: unknown }) => Math.floor(endOf(j) / 1000);
const jobKey = (j: { stage?: unknown; result?: unknown; endedAt?: unknown } | undefined) =>
  j ? [j.stage, j.result, endSecond(j)] : [];

/** What the observer saw of one fixture's running job: its stage, or undefined when none was running. */
export type Running = string | undefined;

/**
 * The card's latest and running Job of one fixture. `before` and `after` are the Worker records of the
 * fixture read around the view, `live` the running jobs the observer saw then; `expectRunning` names the
 * fixture whose job must be running.
 */
export function jobProblems(
  view: Json,
  f: CardFixture,
  before: IssueJob[],
  after: IssueJob[],
  live: { before: Running; after: Running },
  expectRunning = false,
): Judged {
  const problems: string[] = [];
  const notReached: string[] = [];
  const say = (p: string) => problems.push(`${nameOf(f)} ${p}`);
  const unread = (p: string) => notReached.push(`${nameOf(f)}: ${p}`);
  const issue = issueOf(view, f.number);
  if (!issue) return { problems, notReached };

  if (issue.jobsError !== undefined) unread(`its jobs were not read: ${quote(issue.jobsError)}`);
  else {
    const jobs = objects(issue.jobs);
    for (const j of jobs)
      if (typeof j.stage !== 'string' || typeof j.result !== 'string' || Number.isNaN(Date.parse(String(j.startedAt))) || Number.isNaN(endOf(j)))
        say(`has a job without a stage, result and ISO times: ${quote(j)}`);
    if (jobs.some((j, i) => i > 0 && endOf(j) > endOf(jobs[i - 1] as Json))) say(`has jobs not newest first: ${quote(jobs)}`);
    const [a, b] = [newestRecords(before)[0], newestRecords(after)[0]];
    if (!isDeepStrictEqual(jobKey(a), jobKey(b))) unread('its newest Worker record changed while the view was read');
    else {
      const shown = jobs[0];
      if (!isDeepStrictEqual(jobKey(shown), jobKey(a)))
        say(
          `has newest job ${quote(shown)}, but ` +
            (a
              ? `the newest Worker record is ${quote({ stage: a.stage, result: a.result, endedAt: a.endedAt })}, ` +
                'with successful route jobs left out'
              : 'no Worker record counts as the newest finished job, with successful route jobs left out'),
        );
    }
  }

  const liveJobs = objects(view.liveJobs).filter((j) => j.issue === f.number);
  const latestRun = summaryOf(view, f.number)?.latestRun;
  if (live.before !== undefined && live.before === live.after) {
    if (!liveJobs.some((j) => j.state === 'running' && j.stage === live.before))
      say(`has a running ${live.before} job, but liveJobs shows ${quote(liveJobs)}`);
    if (latestRun !== 'running') say(`has latestRun ${quote(latestRun)} while its ${live.before} job runs`);
  } else if (expectRunning) unread('its job was not seen running both before and after the view');
  else if (live.before === undefined && live.after === undefined && latestRun === 'running')
    say('has latestRun "running", but no job of it runs');
  return { problems, notReached };
}

/** Options as the scripted repair offers them: the same titles in order, only the first recommended. */
function optionProblems(options: unknown): string[] {
  const list = objects(options);
  const problems: string[] = [];
  if (list.length !== DECISION_OPTIONS.length || DECISION_OPTIONS.some((o, i) => list[i]?.title !== o.title))
    problems.push(`has options ${quote(list.map((o) => o.title))}, expected ${quote(DECISION_OPTIONS.map((o) => o.title))}`);
  const recommended = list.flatMap((o, i) => (o.recommended === true ? [i + 1] : []));
  if (recommended.join() !== '1') problems.push(`recommends option(s) [${recommended.join(', ')}], expected only 1`);
  return problems;
}

/** A 等你選擇 fixture in `view_repo`; `record` is the URL of the finished record GitHub has. */
export function chooseViewProblems(view: Json, f: CardFixture, record: string): string[] {
  const issue = issueOf(view, f.number);
  if (!issue) return [];
  const repair = object(issue.repair);
  const problems: string[] = [];
  if (issue.pending !== true) problems.push(`has pending ${quote(issue.pending)}, expected true`);
  if (repair.state !== 'choose') problems.push(`has repair.state ${quote(repair.state)}, expected "choose"`);
  if (repair.record !== record) problems.push(`has repair.record ${quote(repair.record)}, but the record is ${record}`);
  problems.push(...optionProblems(repair.options));
  const state = summaryOf(view, f.number)?.state;
  if (state !== 'choose') problems.push(`has summary state ${quote(state)}, expected "choose"`);
  if (!['WRITE', 'MAINTAIN', 'ADMIN'].includes(String(view.permission)))
    problems.push(`is in a view with permission ${quote(view.permission)}, expected write access`);
  return problems.map((p) => `${nameOf(f)} ${p}`);
}

/** The state an `exclusion` read gives, which must be the same name `view_repo` uses for it. */
export function exclusionStateProblems(read: Json, f: CardFixture, expected: 'choose' | 'repairing'): string[] {
  return read.state === expected ? [] : [`${nameOf(f)} has state ${quote(read.state)}, expected "${expected}"`];
}

/** A 等你選擇 fixture in the `exclusion` read, apart from its state. */
export function chooseReadProblems(read: Json, f: CardFixture): string[] {
  const problems: string[] = [];
  problems.push(...optionProblems(read.options));
  const ref = object(read.record).ref;
  if (typeof ref !== 'string' || !ref) problems.push(`has record.ref ${quote(ref)}, expected a non-empty string`);
  const can = object(read.you).can_answer;
  if (can !== true) problems.push(`has you.can_answer ${quote(can)}, expected true`);
  return problems.map((p) => `${nameOf(f)} ${p}`);
}

/** The 自動排除中 fixture in `view_repo`: shown with its reason and no options. */
export function autoViewProblems(view: Json, f: CardFixture): string[] {
  const issue = issueOf(view, f.number);
  if (!issue) return [];
  const repair = object(issue.repair);
  const problems: string[] = [];
  if (repair.state !== 'repairing') problems.push(`has repair.state ${quote(repair.state)}, expected "repairing"`);
  if (typeof repair.reason !== 'string' || !repair.reason) problems.push(`has repair.reason ${quote(repair.reason)}, expected a text`);
  if (objects(repair.options).length) problems.push(`has repair.options ${quote(repair.options)}, expected none`);
  return problems.map((p) => `${nameOf(f)} ${p}`);
}

/** The 自動排除中 fixture in the `exclusion` read, apart from its state. */
export function autoReadProblems(read: Json, f: CardFixture): string[] {
  const problems: string[] = [];
  if (objects(read.options).length) problems.push(`has options ${quote(read.options)}, expected none`);
  return problems.map((p) => `${nameOf(f)} ${p}`);
}

/** An answer to the 自動排除中 fixture must be refused; a preview is not a refusal. */
export function autoRefusalProblems(a: McpToolAnswer, f: CardFixture): string[] {
  return !a.error && refusalCode(a) === 'NOT_WAITING_FOR_CHOICE'
    ? []
    : [`${nameOf(f)}: expected the refusal NOT_WAITING_FOR_CHOICE, got ${answerQuote(a)}`];
}

/** Whether a comment chooses this option, or holds this reply as written and chooses none. */
function commentProblem(body: string, decision: Decision): string | undefined {
  if ('option' in decision)
    return decisionOption(body) === decision.option ? undefined : `does not choose option ${decision.option}`;
  if (!ownWordsComment(body, decision.reply)) return 'is not the reply as written';
  return decisionOption(body) === undefined ? undefined : 'carries an option marker';
}

const changesOf = (preview: Json, item: string) => objects(preview.changes).find((c) => c.item === item);

/** The preview of an answer: a `ref`, the decision comment it would write and the removal of `pending`. */
export function previewProblems(preview: McpToolAnswer, decision: Decision): string[] {
  const data = preview.structuredContent;
  if (preview.error || preview.isError || !data) return [`expected a preview, got ${answerQuote(preview)}`];
  const problems: string[] = [];
  if (typeof data.ref !== 'string' || !data.ref) problems.push(`has ref ${quote(data.ref)}, expected a non-empty string`);
  const comment = changesOf(data, 'decision')?.comment;
  const wrong = typeof comment === 'string' ? commentProblem(comment, decision) : 'is absent';
  if (wrong !== undefined) problems.push(`would write the decision comment ${quote(comment)}, which ${wrong}`);
  const after = changesOf(data, 'pending')?.after;
  if (after !== 'removed') problems.push(`has a pending change with after ${quote(after)}, expected "removed"`);
  return problems;
}

/** The confirmed answer, and its read-back against what GitHub reads right after it; `owner` wrote it. */
export function answerProblems(answer: McpToolAnswer, decision: Decision, rest: RestFixture, owner: string): string[] {
  const data = answer.structuredContent;
  if (answer.error || answer.isError || !data) return [`expected a written answer, got ${answerQuote(answer)}`];
  const problems: string[] = [];
  const comment = object(data.comment);
  if (comment.id === undefined || typeof comment.url !== 'string' || !comment.url)
    problems.push(`has comment ${quote(data.comment)}, expected an id and a url`);
  if (!Array.isArray(data.labels_removed) || !data.labels_removed.includes('pending'))
    problems.push(`has labels_removed ${quote(data.labels_removed)}, expected pending among them`);
  const readBack = object(data.read_back);
  const decided = object(readBack.decision);
  const labels = object(readBack.labels);

  const written = rest.comments.find((c) => String(c.id) === String(comment.id));
  let wrong: string | undefined;
  if (!written) wrong = `GitHub has no comment ${quote(comment.id)}`;
  else if (lower(written.author) !== lower(owner)) wrong = `GitHub's comment ${written.id} is by ${quote(written.author)}, not the test owner`;
  else {
    const body = commentProblem(written.body, decision);
    if (body !== undefined) wrong = `GitHub's comment ${written.id} ${quote(written.body)} ${body}`;
  }
  if (wrong !== undefined) problems.push(wrong);
  if (decided.confirmed !== true) problems.push(`has read_back.decision ${quote(readBack.decision)}, expected confirmed`);
  if ((decided.confirmed === true) !== (wrong === undefined))
    problems.push(`read_back.decision.confirmed disagrees with GitHub: ${wrong ?? 'the comment is there as answered'}`);

  const still = rest.labels.includes('pending');
  if (still) problems.push(`GitHub still has pending among [${rest.labels.join(', ')}]`);
  if (labels.confirmed !== true || !Array.isArray(labels.remaining) || labels.remaining.length)
    problems.push(`has read_back.labels ${quote(readBack.labels)}, expected confirmed with nothing remaining`);
  if ((labels.confirmed === true) === still)
    problems.push(`read_back.labels.confirmed disagrees with GitHub, which has [${rest.labels.join(', ')}]`);
  return problems;
}

/** A preview or a refusal writes nothing: no comment is added and `pending` stays. */
export function unchangedProblems(before: RestFixture, after: RestFixture): string[] {
  const problems: string[] = [];
  if (after.comments.length !== before.comments.length)
    problems.push(`the Issue had ${before.comments.length} comment(s) before the call and ${after.comments.length} after it`);
  if (!after.labels.includes('pending')) problems.push(`the call removed pending; labels [${after.labels.join(', ')}]`);
  return problems;
}
