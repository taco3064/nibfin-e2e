// The judges of the mcp-status scenario: what `view_person` and `view_repo` return, against
// Proposal R14.17 (the R5.47 format, no local-only data), R14.19 (the card's data), R14.23 (the
// stage told from the labels) and R14.37 (the Issues redone without being delivered). Each returns
// its problems without a rule id.
import type { IssueJob } from '../lib/issue-jobs.ts';
import { schemaValidator } from '../lib/schema.ts';

export type View = 'PersonView' | 'RepoView';
export type Stage = 'scope' | 'shape' | 'deliver' | 'done' | null;
type Json = Record<string, unknown>;

/** One Issue of an answer, with the repository the answer lists it under. */
export interface AnswerIssue {
  repo: string;
  issue: Json;
}

/** How a fixture stands for the needs-you part of R14.19; `control` is one that must not be marked. */
export type Need = 'pause' | 'pending' | 'failed' | 'control';

export interface Fixture {
  key: string;
  repo: string;
  number: number;
  /** The `stage` its labels give. */
  stage: Stage;
  need?: Need;
}

export interface Judged {
  problems: string[];
  /** What the answer did not let the scenario read. */
  notReached: string[];
}

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const objects = (v: unknown): Json[] => list(v).filter(isObject);
const quote = (v: unknown): string => (v === undefined ? 'absent' : JSON.stringify(v).slice(0, 120));
const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const newest = <T extends { endedAt?: unknown }>(jobs: readonly T[]): T | undefined =>
  [...jobs].sort((a, b) => Date.parse(String(b.endedAt)) - Date.parse(String(a.endedAt)))[0];

/** The stage the labels alone give (Proposal R14.23), whatever their case. */
export function expectedStage(labels: readonly string[]): Stage {
  const has = (name: string) => labels.some((l) => l.toLowerCase() === name);
  if (!has('scope')) return has('request') ? 'scope' : null;
  return has('delivered') ? 'done' : has('shaped') ? 'deliver' : 'shape';
}

/** The required fields of each view that describe no local CLI, station or image. */
const REMOTE_REQUIRED: Record<View, string[]> = {
  PersonView: ['repos', 'truncated', 'nibfinRepos'],
  RepoView: ['repo', 'issues', 'permission', 'nibfinRepos'],
};

/**
 * A validator of R14.17's "based on the R5.47 schema": every field the schema has must keep its
 * definition, fields it lacks may be added, and of the view's required fields only those that are
 * not about the local machine must be there. Nested required fields, `status.Issue`'s included, stay.
 */
export function compatibleValidator(schema: unknown, view: View): (value: unknown) => string[] {
  const copy = JSON.parse(
    JSON.stringify(schema, (key, value: unknown) => (key === 'additionalProperties' && value === false ? undefined : value)),
  ) as Json;
  const defs = copy.$defs as Record<string, Json> | undefined;
  const definition = defs?.[`status.${view}`];
  if (!definition) throw new Error(`the schema has no status.${view} definition`);
  definition.required = REMOTE_REQUIRED[view];
  delete copy.oneOf;
  copy.$ref = `#/$defs/status.${view}`;
  return schemaValidator(copy);
}

/** Data only the local machine has, which the answer must not show (Proposal R14.17). */
export function localOnlyProblems(answer: Json): string[] {
  const problems = ['host', 'latestImage']
    .filter((key) => answer[key] !== undefined)
    .map((key) => `shows the local-only field /${key}`);
  const walk = (value: unknown, path: string) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}/${i}`));
    else if (isObject(value))
      for (const [key, v] of Object.entries(value)) {
        if ((key === 'memory' || key === 'image') && v !== undefined) problems.push(`shows the local-only field ${path}/${key}`);
        walk(v, `${path}/${key}`);
      }
  };
  walk(answer, '');
  return problems;
}

/** Every Issue the answer lists, in either view's shape. */
export function issuesOf(answer: Json, view: View): AnswerIssue[] {
  if (view === 'RepoView') return objects(answer.issues).map((issue) => ({ repo: String(answer.repo), issue }));
  return objects(answer.repos).flatMap((r) => objects(r.issues).map((issue) => ({ repo: String(r.repo), issue })));
}

const find = (issues: readonly AnswerIssue[], repo: unknown, number: unknown): Json | undefined =>
  issues.find((i) => same(repo, i.repo) && i.issue.number === number)?.issue;

/** The `stage` and `runs` of one Issue of an answer (Proposal R14.23). */
export function issueProblems(issue: Json): string[] {
  const problems: string[] = [];
  const labels = list(issue.labels).map(String);
  const stage = expectedStage(labels);
  if (issue.stage !== stage)
    problems.push(`has stage ${quote(issue.stage)}, expected ${quote(stage)} from its labels ${quote(labels)}`);
  if (issue.runs !== null) problems.push(`has runs ${quote(issue.runs)}, expected null`);
  for (const key of Object.keys(issue))
    if (/^runs.*error/i.test(key)) problems.push(`has the error field ${key}: ${quote(issue[key])}`);
  if (issue.jobs !== undefined && !Array.isArray(issue.jobs)) problems.push(`has jobs ${quote(issue.jobs)}, expected an array`);
  return problems;
}

/** The summary numbers of the status card (Proposal R14.19) against the Issues the same answer lists. */
export function summaryProblems(answer: Json, view: View): string[] {
  const summary = answer.summary;
  if (!isObject(summary)) return [`returns no summary object: ${quote(summary)}`];
  const problems: string[] = [];
  const issues = issuesOf(answer, view);
  if (summary.open !== issues.length)
    problems.push(`has summary.open ${quote(summary.open)}, but lists ${issues.length} Issue(s)`);
  const stages = isObject(summary.stages) ? summary.stages : {};
  for (const stage of ['shape', 'deliver', 'done']) {
    const count = issues.filter((i) => i.issue.stage === stage).length;
    if (stages[stage] !== count)
      problems.push(`has summary.stages.${stage} ${quote(stages[stage])}, but lists ${count} Issue(s) of that stage`);
  }
  for (const entry of objects(summary.issues)) {
    const repo = view === 'RepoView' ? String(answer.repo) : entry.repo;
    const issue = find(issues, repo, entry.number);
    const name = `summary.issues entry ${String(repo)}#${String(entry.number)}`;
    if (!issue) {
      problems.push(`has a ${name} for no Issue it lists`);
      continue;
    }
    if (entry.stage !== issue.stage)
      problems.push(`has a ${name} with stage ${quote(entry.stage)}, but the Issue's is ${quote(issue.stage)}`);
    const state = (isObject(issue.repair) ? issue.repair.state : undefined) ?? null;
    if (entry.state !== state)
      problems.push(`has a ${name} with state ${quote(entry.state)}, but the Issue's repair.state is ${quote(state)}`);
  }

  /** A number is judged only when the tool returns it. */
  const numbers = (from: unknown, at: string, keys: string[], limit: [string, string]) => {
    if (from === undefined || from === null) return;
    if (!isObject(from)) {
      problems.push(`has ${at} ${quote(from)}, expected an object`);
      return;
    }
    for (const key of keys) {
      const v = from[key];
      if (v !== undefined && !(Number.isInteger(v) && (v as number) >= 0))
        problems.push(`has ${at}.${key} ${quote(v)}, expected a non-negative integer`);
    }
    const [part, whole] = limit;
    if (Number(from[part]) > Number(from[whole]))
      problems.push(`has ${at}.${part} ${quote(from[part])} above ${at}.${whole} ${quote(from[whole])}`);
  };
  if (view === 'PersonView') numbers(summary.stations, 'summary.stations', ['total', 'busy'], ['busy', 'total']);
  else {
    const worker = isObject(answer.health) && isObject(answer.health.worker) ? answer.health.worker : undefined;
    numbers(worker?.queue, 'health.worker.queue', ['queued', 'running', 'hostsOnline', 'hostsTotal'], ['hostsOnline', 'hostsTotal']);
  }
  return problems;
}

/**
 * `summary.repeated` against the Issues and finished jobs of the same answer (Proposal R14.37): it
 * names each listed Issue without `delivered` whose `deliver` jobs ended with `success` two or more
 * times, with that count, the Issue's URL and the newest end time. The order is free.
 */
export function repeatedProblems(answer: Json, view: View): string[] {
  const entries = isObject(answer.summary) ? answer.summary.repeated : undefined;
  if (!Array.isArray(entries)) return [`returns no summary.repeated array: ${quote(entries)}`];
  const expected = issuesOf(answer, view).flatMap(({ repo, issue }) => {
    if (list(issue.labels).some((l) => same(l, 'delivered'))) return [];
    const done = objects(issue.jobs).filter((j) => j.stage === 'deliver' && j.result === 'success');
    return done.length < 2 ? [] : [{ repo, issue, done }];
  });
  const problems: string[] = [];
  const matched = new Set<(typeof expected)[number]>();
  entries.forEach((entry: unknown, i) => {
    if (!isObject(entry)) {
      problems.push(`has a summary.repeated entry ${i} that is not an object`);
      return;
    }
    const name = `summary.repeated entry ${String(entry.repo)}#${String(entry.number)}`;
    const found = expected.find((e) => same(entry.repo, e.repo) && e.issue.number === entry.number);
    if (!found) {
      problems.push(`has a ${name} for no listed Issue with two successful Deliver jobs and without delivered`);
      return;
    }
    if (matched.has(found)) {
      problems.push(`has a second ${name}`);
      return;
    }
    matched.add(found);
    if (entry.delivers !== found.done.length)
      problems.push(`has a ${name} with delivers ${quote(entry.delivers)}, but the Issue has ${found.done.length} such jobs`);
    if (typeof entry.url !== 'string' || entry.url !== found.issue.url)
      problems.push(`has a ${name} with url ${quote(entry.url)}, but the Issue's is ${quote(found.issue.url)}`);
    const ended = newest(found.done)?.endedAt;
    // An absent or unreadable time parses to NaN, which equals nothing.
    if (Date.parse(String(entry.lastDeliverEndedAt)) !== Date.parse(String(ended)))
      problems.push(
        `has a ${name} with lastDeliverEndedAt ${quote(entry.lastDeliverEndedAt)}, but the newest such job ended at ${quote(ended)}`,
      );
  });
  for (const e of expected)
    if (!matched.has(e))
      problems.push(
        `has no summary.repeated entry for ${e.repo}#${String(e.issue.number)}, which has ${e.done.length} successful Deliver jobs`,
      );
  return problems;
}

/** Why a fixture the answer does not list may still be there: the list was cut or not read. */
function unlisted(answer: Json): string | undefined {
  if (answer.truncated === true) return 'the list is truncated';
  if (answer.issuesError !== undefined) return `issuesError is ${quote(answer.issuesError)}`;
  return undefined;
}

const label = (f: Fixture) => `the ${f.key} fixture ${f.repo}#${f.number}`;

/** A fixture the answer does not list: a failure, or not reached when the list is not whole. */
function missing(answer: Json, f: Fixture, out: Judged): void {
  const why = unlisted(answer);
  if (why === undefined) out.problems.push(`does not list ${label(f)}`);
  else out.notReached.push(`${label(f)} is not listed and ${why}`);
}

/**
 * Each fixture's expected `stage` (Proposal R14.23). A missing fixture with a `need` is left to
 * `needsYouProblems`, so it is reported once.
 */
export function fixtureStageProblems(answer: Json, view: View, fixtures: readonly Fixture[]): Judged {
  const out: Judged = { problems: [], notReached: [] };
  const issues = issuesOf(answer, view);
  for (const f of fixtures) {
    const issue = find(issues, f.repo, f.number);
    if (!issue) {
      if (!f.need) missing(answer, f, out);
    } else if (issue.stage !== f.stage)
      out.problems.push(`gives ${label(f)} stage ${quote(issue.stage)}, expected ${quote(f.stage)}`);
  }
  return out;
}

/** Whether a finished job's result counts as failed: a stop because its Issue was closed does not. */
export const failedResult = (result: unknown): boolean =>
  typeof result === 'string' && result !== 'success' && result !== 'ISSUE_CLOSED';

/**
 * Whether the answer's data marks each fixture as needing the user or not (Proposal R14.19):
 * `pause`, `pending` outside automatic resolution (R9.52), or a failed latest job. `records` are
 * the Worker's job records read apart from `/mcp`, which the failed fixture's data must agree with.
 */
export function needsYouProblems(
  answer: Json,
  view: View,
  fixtures: readonly Fixture[],
  records: readonly IssueJob[],
): Judged {
  const out: Judged = { problems: [], notReached: [] };
  const issues = issuesOf(answer, view);
  const summary = isObject(answer.summary) ? objects(answer.summary.issues) : [];
  for (const f of fixtures) {
    if (!f.need) continue;
    const issue = find(issues, f.repo, f.number);
    if (!issue) {
      missing(answer, f, out);
      continue;
    }
    const entry = summary.find((e) => e.number === f.number && (view === 'RepoView' || same(e.repo, f.repo)));
    const fail = (what: string) => out.problems.push(`gives ${label(f)} ${what}`);
    if (f.need === 'pause') {
      if (issue.pause !== true) fail(`pause ${quote(issue.pause)}, expected true`);
    } else if (f.need === 'pending') {
      if (issue.pending !== true) fail(`pending ${quote(issue.pending)}, expected true`);
      if (issue.pendingCommentError !== undefined)
        out.notReached.push(`${label(f)}: its pending state was not read: ${quote(issue.pendingCommentError)}`);
      else if (isObject(issue.repair) && issue.repair.state === 'repairing')
        fail('repair.state "repairing", expected a pending Issue outside automatic resolution');
    } else if (f.need === 'control') {
      if (issue.pause !== false) fail(`pause ${quote(issue.pause)}, expected false`);
      if (issue.pending !== false) fail(`pending ${quote(issue.pending)}, expected false`);
      if (entry?.latestRun === 'failed') fail('latestRun "failed", expected no failed job');
    } else {
      if (issue.jobsError !== undefined) {
        out.notReached.push(`${label(f)}: its jobs were not read: ${quote(issue.jobsError)}`);
        continue;
      }
      const record = newest(records.filter((r) => same(r.repo, f.repo) && r.issue === f.number));
      if (!record) {
        out.notReached.push(`${label(f)}: the Worker records read no job of it`);
        continue;
      }
      if (entry?.latestRun !== 'failed') fail(`latestRun ${quote(entry?.latestRun)} in summary.issues, expected "failed"`);
      const job = newest(objects(issue.jobs));
      if (!job) fail(`no job under jobs, but its newest Worker record is a ${record.stage} job with ${record.result}`);
      else if (!failedResult(job.result) || job.result !== record.result || job.stage !== record.stage)
        fail(
          `a newest job of stage ${quote(job.stage)} with result ${quote(job.result)}, expected the failed ` +
            `${record.stage} job with ${record.result} of its newest Worker record`,
        );
    }
  }
  return out;
}
