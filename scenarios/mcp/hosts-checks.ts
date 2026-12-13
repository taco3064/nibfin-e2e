// The judges of the mcp-hosts scenario: what `view_hosts` returns, against Proposal R14.21 (each
// record's Issue state and the separate result counts) and R14.22 (the data, the default list, the
// filters, the pages and the Issue URLs). Each returns its problems without a rule id, or names the
// rule where one judge covers both.
import { failedResult } from './status-checks.ts';
import type { Judged } from './status-checks.ts';

type Json = Record<string, unknown>;

/** The records of one page (R14.22). */
export const PAGE_SIZE = 50;
/** The records `recent` holds at most. */
export const RECENT_SIZE = 20;
const SUMMARY_KEYS = ['success', 'failed', 'ISSUE_CLOSED'] as const;
export type ResultClass = (typeof SUMMARY_KEYS)[number];

/** The filters of one call; `result` is a result class or one exact code. */
export interface Filters {
  repo?: string;
  jobStage?: string;
  result?: string;
}

export interface RuleProblem {
  rule: 'R14.21' | 'R14.22';
  problem: string;
}

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
export const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const quote = (v: unknown): string => (v === undefined ? 'absent' : JSON.stringify(v).slice(0, 120));
const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const issueUrl = (r: Json) => `https://github.com/${String(r.repo)}/issues/${String(r.issue)}`;

/** A record as messages name it. */
export const describeRecord = (r: Json): string =>
  `record ${String(r.repo)}#${r.issue === undefined ? `commit ${String(r.sha)}` : String(r.issue)} ` +
  `(${String(r.stage)}, ${String(r.result)}, ended ${String(r.endedAt)})`;

/** The data `view_hosts` returns beside the filtered page. */
export function shapeProblems(answer: Json): Judged {
  const out: Judged = { problems: [], notReached: [] };
  const fail = (p: string) => out.problems.push(p);
  if (answer.statusError !== undefined) fail(`has statusError ${quote(answer.statusError)}`);
  for (const key of ['hosts', 'jobs', 'recent', 'records'])
    if (!Array.isArray(answer[key])) fail(`has ${key} ${quote(answer[key])}, expected an array`);
  const queue = isObject(answer.queue) ? answer.queue : {};
  for (const key of ['queued', 'running'])
    if (!isCount(queue[key])) fail(`has queue.${key} ${quote(queue[key])}, expected a non-negative integer`);
  if (!isObject(answer.summary)) fail(`has summary ${quote(answer.summary)}, expected an object`);
  if (!isCount(answer.recordsTotal)) fail(`has recordsTotal ${quote(answer.recordsTotal)}, expected a non-negative integer`);
  if (answer.reposError !== undefined)
    out.notReached.push(`the registered Repositories were not read: ${quote(answer.reposError)}`);
  else if (!Array.isArray(answer.repos) || !answer.repos.every((r) => isObject(r) && typeof r.repo === 'string'))
    fail(`has repos ${quote(answer.repos)}, expected an array of entries with a repo`);
  return out;
}

export function repoListedProblem(answer: Json, repo: string): string | undefined {
  if (answer.reposError !== undefined || !Array.isArray(answer.repos)) return undefined;
  if (objects(answer.repos).some((r) => same(r.repo, repo))) return undefined;
  return `does not list ${repo} under repos`;
}

export function summaryProblems(answer: Json): string[] {
  const summary = answer.summary;
  if (!isObject(summary)) return [`returns no summary object: ${quote(summary)}`];
  return SUMMARY_KEYS.filter((k) => !isCount(summary[k])).map(
    (k) => `has summary.${k} ${quote(summary[k])}, expected a non-negative integer`,
  );
}

/** The first record of a list that ended later than the one before it, or has no end time. */
function orderProblem(what: string, records: readonly Json[]): string | undefined {
  let last = Infinity;
  for (const r of records) {
    const ended = Date.parse(String(r.endedAt));
    if (Number.isNaN(ended)) return `has a ${what} ${describeRecord(r)} without an end time`;
    if (ended > last) return `does not list ${what} newest first: ${describeRecord(r)} follows an older one`;
    last = ended;
  }
  return undefined;
}

export function recentProblems(answer: Json): string[] {
  if (!Array.isArray(answer.recent)) return [`has recent ${quote(answer.recent)}, expected an array`];
  const summary = isObject(answer.summary) ? answer.summary : {};
  const total = SUMMARY_KEYS.reduce((n, k) => n + Number(summary[k]), 0);
  const problems: string[] = [];
  const expected = Math.min(RECENT_SIZE, total);
  if (!Number.isNaN(total) && answer.recent.length !== expected)
    problems.push(`has ${answer.recent.length} recent record(s), expected ${expected} of the ${total} the summary counts`);
  const order = orderProblem('recent', objects(answer.recent));
  if (order) problems.push(order);
  return problems;
}

/** Why a record does not belong under the filters; with none, only results other than `success` do. */
function mismatch(r: Json, f: Filters): string | undefined {
  if (f.repo === undefined && f.jobStage === undefined && f.result === undefined)
    return r.result === 'success' ? 'is a success in the default list' : undefined;
  if (f.repo !== undefined && !same(r.repo, f.repo)) return `is not of ${f.repo}`;
  if (f.jobStage !== undefined && r.stage !== f.jobStage) return `is not of stage ${f.jobStage}`;
  if (f.result === undefined) return undefined;
  const matches = f.result === 'failed' ? failedResult(r.result) : r.result === f.result;
  return matches ? undefined : `does not have the result ${f.result}`;
}

/** One page of `records`; `first` is the page of a call without a cursor. */
export function pageProblems(answer: Json, filters: Filters, first = true): string[] {
  if (!Array.isArray(answer.records) || !answer.records.every(isObject))
    return [`has records ${quote(answer.records)}, expected an array of records`];
  const records: Json[] = answer.records;
  const problems: string[] = [];
  const order = orderProblem('records', records);
  if (order) problems.push(order);
  if (answer.next !== undefined) {
    if (typeof answer.next !== 'string' || !answer.next) problems.push(`has next ${quote(answer.next)}, expected a cursor`);
    if (records.length !== PAGE_SIZE) problems.push(`names a next page after ${records.length} record(s), expected ${PAGE_SIZE}`);
  } else if (records.length > PAGE_SIZE) problems.push(`lists ${records.length} records on one page`);
  else if (first && records.length !== answer.recordsTotal)
    problems.push(`lists ${records.length} record(s) without a next cursor, but has recordsTotal ${quote(answer.recordsTotal)}`);
  for (const r of records) {
    const why = mismatch(r, filters);
    if (why) problems.push(`lists ${describeRecord(r)}, which ${why}`);
  }
  return problems;
}

/** The `recordsTotal` of the unfiltered and result-filtered first pages against the summary. */
export function totalsProblems(
  totals: Partial<Record<'unfiltered' | ResultClass, unknown>>,
  summary: unknown,
): string[] {
  const s = isObject(summary) ? summary : {};
  const expected = {
    unfiltered: Number(s.failed) + Number(s.ISSUE_CLOSED),
    success: Number(s.success),
    failed: Number(s.failed),
    ISSUE_CLOSED: Number(s.ISSUE_CLOSED),
  };
  return (Object.keys(totals) as (keyof typeof expected)[])
    .filter((k) => totals[k] !== expected[k])
    .map(
      (k) =>
        `${k === 'unfiltered' ? 'the unfiltered list' : `result: ${k}`} has recordsTotal ${quote(totals[k])}, ` +
        `but the summary ${quote(summary)} gives ${expected[k]}`,
    );
}

/** The Issue URL (R14.22) and the Issue state (R14.21) of one record. */
export function recordFieldProblems(r: Json): RuleProblem[] {
  const out: RuleProblem[] = [];
  const url = (problem: string) => out.push({ rule: 'R14.22', problem: `${describeRecord(r)} ${problem}` });
  const state = (problem: string) => out.push({ rule: 'R14.21', problem: `${describeRecord(r)} ${problem}` });
  if (r.issue === undefined) {
    if (r.issueUrl !== undefined) url(`names no Issue but has issueUrl ${quote(r.issueUrl)}`);
    for (const key of ['issueState', 'issueStateError'])
      if (r[key] !== undefined) state(`names no Issue but has ${key} ${quote(r[key])}`);
    return out;
  }
  if (r.issueUrl !== issueUrl(r)) url(`has issueUrl ${quote(r.issueUrl)}, expected ${issueUrl(r)}`);
  const error = r.issueStateError;
  if (error !== undefined) {
    if (!isObject(error) || typeof error.code !== 'string' || typeof error.message !== 'string')
      state(`has issueStateError ${quote(error)}, expected a code and a message`);
    if (r.issueState !== undefined) state(`has both issueState ${quote(r.issueState)} and issueStateError`);
  } else if (r.issueState === 'open') {
    if (r.issueStateReason !== undefined) state(`is open but has issueStateReason ${quote(r.issueStateReason)}`);
  } else if (r.issueState === 'closed') {
    if (r.issueStateReason !== null && typeof r.issueStateReason !== 'string')
      state(`is closed with issueStateReason ${quote(r.issueStateReason)}, expected a string or null`);
  } else state(`has issueState ${quote(r.issueState)}, expected "open", "closed" or issueStateError`);
  return out;
}

/** A fixture Issue whose Shape record must have a result of `result`'s class. */
export interface FixtureRef {
  result: ResultClass;
  repo: string;
  issue: number;
}

/** What one answer's records, over the pages read, say about a fixture. */
export interface FixtureAnswer {
  call: string;
  records: readonly Json[];
  /** Whether the fixture's record belongs in this answer. */
  listed: boolean;
  /** Whether every page of the answer was read. */
  whole: boolean;
}

/** The Issue's state as GitHub's REST API reads it. */
export interface RestIssue {
  state: string;
  state_reason?: string | null;
}

const isFixtureRecord = (r: Json, f: FixtureRef): boolean =>
  same(r.repo, f.repo) &&
  r.issue === f.issue &&
  r.stage === 'shape' &&
  (f.result === 'failed' ? failedResult(r.result) : r.result === f.result);

/** GraphQL's `not planned` and REST's `not_planned` are the same reason. */
const reasonOf = (v: unknown): unknown => (typeof v === 'string' ? v.toLowerCase().replaceAll(' ', '_') : (v ?? null));

export function fixtureProblems(
  answers: readonly FixtureAnswer[],
  fixture: FixtureRef,
  rest: RestIssue,
): { problems: RuleProblem[]; notReached: string[] } {
  const problems: RuleProblem[] = [];
  const notReached = new Set<string>();
  const name = `the ${fixture.result} fixture ${fixture.repo}#${fixture.issue}`;
  const judged = new Set<string>();
  for (const a of answers) {
    const found = a.records.filter((r) => isFixtureRecord(r, fixture));
    const fail = (problem: string) => problems.push({ rule: 'R14.22', problem: `${a.call}: ${problem}` });
    if (a.listed && !found.length) {
      if (a.whole) fail(`does not list a record of ${name}`);
      else notReached.add(`${a.call}: a record of ${name} is not on the pages read, and not all were read`);
    } else if (!a.listed && found.length) fail(`lists a record of ${name}, which does not belong there`);
    else if (!a.listed && !a.whole) notReached.add(`${a.call}: not every page was read to see that ${name} is not listed`);
    for (const r of found) {
      const what = `${describeRecord(r)} of ${name}`;
      if (r.issueUrl !== issueUrl(r))
        fail(`${what} has issueUrl ${quote(r.issueUrl)}, expected ${issueUrl(r)}`);
      if (r.issueStateError !== undefined) {
        notReached.add(`the state of ${name} was not read: ${quote(r.issueStateError)}`);
        continue;
      }
      const matches =
        r.issueState === rest.state &&
        (rest.state !== 'closed' || reasonOf(r.issueStateReason) === reasonOf(rest.state_reason));
      const problem =
        `${what} has issueState ${quote(r.issueState)} with reason ${quote(r.issueStateReason)}, but GitHub reads ` +
        `${rest.state} with reason ${quote(rest.state_reason ?? null)}`;
      if (!matches && !judged.has(problem)) {
        judged.add(problem);
        problems.push({ rule: 'R14.21', problem: `${a.call}: ${problem}` });
      }
    }
  }
  return { problems, notReached: [...notReached] };
}

/**
 * The pages of one list followed by its cursor: each page but the last names a next one, and the records
 * are newest first across pages. `changed` says the summary moved meanwhile, so the walked count is not
 * compared with the total.
 */
export function walkProblems(pages: readonly Json[], changed: boolean): Judged {
  const out: Judged = { problems: [], notReached: [] };
  pages.forEach((page, i) => {
    const last = i === pages.length - 1;
    if (!last && page.next === undefined) out.problems.push(`page ${i + 1} has no next cursor but was followed`);
    if (last && page.next !== undefined) out.problems.push(`page ${i + 1} still names a next page: ${quote(page.next)}`);
    const before = i ? objects(pages[i - 1]?.records).at(-1) : undefined;
    const first = objects(page.records)[0];
    if (before && first && Date.parse(String(first.endedAt)) > Date.parse(String(before.endedAt)))
      out.problems.push(`page ${i + 1} starts with ${describeRecord(first)}, newer than the last of the page before`);
  });
  const walked = pages.reduce((n, p) => n + objects(p.records).length, 0);
  if (!changed && walked !== pages[0]?.recordsTotal)
    out.problems.push(`the pages hold ${walked} record(s), but the first gave recordsTotal ${quote(pages[0]?.recordsTotal)}`);
  return out;
}
