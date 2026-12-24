// The judges of the manual Issues `view_person` lists, for mcp-status (Proposal R14.38), and of the
// one fixture whose closed blocker it must leave out (R14.40). Each returns its problems without a
// rule id.
import { issuesOf } from './status-checks.ts';
import type { Judged } from './status-checks.ts';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const quote = (v: unknown): string => (v === undefined ? 'absent' : JSON.stringify(v).slice(0, 120));
const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const named = (e: Json) => `${String(e.repo)}#${String(e.number)}`;

export interface FixtureRef {
  key: string;
  repo: string;
  number: number;
}

/** A manual fixture that must be listed, as GitHub reads it. */
export interface ManualExpected extends FixtureRef {
  title: string;
  url: string;
  openBlockers: number;
  blocking: number;
  ready: boolean;
  /** Whether GitHub's own search returned it; if not, its absence says nothing. */
  searched: boolean;
}

const label = (f: FixtureRef) => `the ${f.key} fixture ${f.repo}#${f.number}`;

/** `expected` are listed once with their data; no fixture of `absent` is listed. */
export function manualIssueProblems(
  answer: Json,
  expected: readonly ManualExpected[],
  absent: readonly FixtureRef[],
): Judged {
  const out: Judged = { problems: [], notReached: [] };
  const list = answer.manualIssues;
  if (!Array.isArray(list)) {
    if (list === null && answer.manualIssuesError !== undefined)
      out.notReached.push(`the manual Issues were not read: ${quote(answer.manualIssuesError)}`);
    else out.problems.push(`returns no manualIssues array and no manualIssuesError: ${quote(list)}`);
    return out;
  }
  const entries = objects(list);
  if (entries.length !== list.length) out.problems.push('has a manualIssues entry that is not an object');
  const listed = (f: FixtureRef) => entries.filter((e) => same(e.repo, f.repo) && e.number === f.number);

  for (const f of expected) {
    const [entry, ...more] = listed(f);
    if (!entry) {
      if (!f.searched) continue;
      if (answer.manualIssuesTruncated === true)
        out.notReached.push(`${label(f)} is not listed and manualIssuesTruncated is true`);
      else out.problems.push(`does not list ${label(f)} under manualIssues`);
      continue;
    }
    if (more.length) out.problems.push(`lists ${label(f)} ${more.length + 1} times under manualIssues`);
    for (const key of ['title', 'url', 'openBlockers', 'blocking', 'ready'] as const)
      if (entry[key] !== f[key])
        out.problems.push(`gives ${label(f)} ${key} ${quote(entry[key])}, expected ${quote(f[key])}`);
  }
  for (const f of absent)
    if (listed(f).length) out.problems.push(`lists ${label(f)} under manualIssues, where it does not belong`);

  const automatic = issuesOf(answer, 'PersonView');
  const summary = isObject(answer.summary) ? objects(answer.summary.issues) : [];
  let waiting: string | undefined;
  for (const e of entries) {
    const labels = Array.isArray(e.labels) ? e.labels : [];
    const excluded = labels.filter((l) => ['scope', 'request', 'delivered'].some((x) => same(l, x)));
    if (excluded.length) out.problems.push(`lists ${named(e)} as a manual Issue with the labels ${quote(excluded)}`);
    const ready = e.openBlockers === 0 && e.pending === false && e.pause === false;
    if (e.ready !== ready)
      out.problems.push(
        `gives ${named(e)} ready ${quote(e.ready)} with openBlockers ${quote(e.openBlockers)}, ` +
          `pending ${quote(e.pending)} and pause ${quote(e.pause)}`,
      );
    if (e.ready !== true) waiting ??= named(e);
    else if (waiting !== undefined) out.problems.push(`lists the ready ${named(e)} after ${waiting}, which is not ready`);
    if (automatic.some((i) => same(e.repo, i.repo) && i.issue.number === e.number))
      out.problems.push(`lists the manual Issue ${named(e)} also under repos`);
    if (summary.some((s) => same(e.repo, String(s.repo)) && s.number === e.number))
      out.problems.push(`lists the manual Issue ${named(e)} also in summary.issues`);
  }
  return out;
}

/** The person view's `blockedBy` of a fixture with one open and one closed blocker names only the open one. */
export function openBlockerProblems(answer: Json, f: FixtureRef, open: number): string[] {
  const issue = issuesOf(answer, 'PersonView').find((i) => same(f.repo, i.repo) && i.issue.number === f.number)?.issue;
  if (!issue) return [];
  const blockers = objects(issue.blockedBy);
  const numbers = blockers.map((b) => b.number);
  // Titles are left out, as a blocker can belong to a private repository; the list is not cut, so that
  // no repository name is cut short and missed when names are hidden.
  const given = blockers.map((b) => `${String(b.repo)}#${String(b.number)} ${String(b.state)}`);
  return numbers.length === 1 && numbers[0] === open
    ? []
    : [`gives ${label(f)} blockedBy ${JSON.stringify(given)}, expected only its open blocker #${open}`];
}
