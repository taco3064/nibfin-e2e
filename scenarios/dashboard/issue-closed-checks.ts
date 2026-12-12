// What the issue-closed-run scenario judges of a run stopped because its Issue was closed, as pure
// functions over what was shown: the neutral stopped wording, no failure wording or colour, and no
// place in the failure count (Proposal R9.76).
import { textIssueNumbers } from '../management/status-view-checks.ts';
import { quote } from './checks.ts';
import type { RunsTile, StripRead } from './checks.ts';
import { namesStoppedWording } from './stopped-run.ts';

const FAILURE_WORDING = /\bfail\w*|\berror\w*|失敗/i;
const SUCCESS_WORDING = /\bsuccess\w*|\bsucceeded\b|\bpassed\b|成功/i;

/**
 * Why `shown`, a row, bar name, light or status line of the stopped run, does not show it as the
 * neutral stop: it must say that the run stopped because its Issue was closed, in Chinese or
 * English, without success or failure wording. Undefined when it does. The problem quotes the text.
 */
export function shownProblem(what: string, shown: string): string | undefined {
  const wrong = [
    ...(FAILURE_WORDING.test(shown) ? ['has failure wording'] : []),
    ...(SUCCESS_WORDING.test(shown) ? ['has success wording'] : []),
    ...(namesStoppedWording(shown) ? [] : ['does not say the run stopped because its Issue was closed']),
  ];
  return wrong.length ? `${what} ${wrong.join(' and ')}; it shows ${quote(shown, 300)}` : undefined;
}

/** The status lines of the stopped run: its Issue's `shape` job lines and the `last job:` line naming it. */
export interface StoppedLines {
  jobs: string[];
  last?: string;
}

const indent = (l: string) => l.length - l.trimStart().length;

/**
 * The lines `gh nibfin status -R <repo>` prints of the `shape` run of Issue `issue`: the job lines
 * under the Issue's line, up to the next Issue's line or a line indented no deeper than it, and the
 * `last job:` line when it names this Issue and `shape`. Lines of other stages are left out.
 */
export function stoppedStatusLines(text: string, issue: number): StoppedLines {
  const lines = text.split(/\r?\n/);
  const jobs: string[] = [];
  lines.forEach((line, i) => {
    if (textIssueNumbers([line])[0] !== issue) return;
    for (const next of lines.slice(i + 1)) {
      if (textIssueNumbers([next]).length || (next.trim() && indent(next) <= indent(line))) break;
      if (/^\s*job\s+shape\b/i.test(next)) jobs.push(next.trim());
    }
  });
  const last = lines.find(
    (l) => /^\s*last job:/i.test(l) && new RegExp(`#${issue}\\b`).test(l) && /\bshape\b/i.test(l),
  );
  return { jobs, ...(last === undefined ? {} : { last: last.trim() }) };
}

/** What the failed count of the Runs tile gave: a problem, or why it could not be judged. */
export interface FailedCount {
  problem?: string;
  unread?: string;
}

/**
 * Judges that the stopped run is not in the Runs tile's failed count: the count is not above the
 * number of real failures in the listed Issues' run lists. `issue` is the stopped run's Issue as
 * `repo#number`, and `stoppedFailures` how many of its rows of that run read as a failure, which are
 * no real failures, nor are another Issue's rows that name a stopped run. A count below that number
 * is not judged here, since dashboard-views compares the statistics with the run lists.
 */
export function failedCount(
  tile: RunsTile,
  reads: StripRead[],
  issue: string,
  stoppedFailures: number,
): FailedCount {
  if (Object.values(tile.counts).every((n) => n === undefined))
    return { unread: `the Runs tile shows no count: ${quote(tile.text)}` };
  if (!reads.some((r) => r.issue === issue))
    return { unread: `the person view's listed Issues do not include ${issue}` };
  let real = 0;
  for (const r of reads)
    real +=
      r.conclusions.filter((c) => c === 'failure').length -
      (r.issue === issue ? stoppedFailures : (r.stoppedAsFailure?.length ?? 0));
  const failed = tile.counts.failed ?? 0;
  if (failed <= real) return {};
  const gaps = reads.filter((r) => r.notRead !== undefined || r.part !== undefined);
  if (gaps.length)
    return {
      unread: `the Runs tile shows ${failed} failed and the run lists read hold ${real} real failure(s), but not every run list was read in full: ${gaps.map((r) => `${r.issue} (${r.notRead ?? r.part})`).join('; ')}`,
    };
  return {
    problem: `the Runs tile shows ${failed} failed, but the listed Issues' run lists hold ${real} real failure(s) without the run of ${issue} that its closed Issue stopped, so the run is counted as failed; the tile shows ${quote(tile.text)}`,
  };
}

/** Why `colours`, those of the run's bar, row or light, show a failure: one equals a colour of "Failed". */
export function colourProblem(what: string, colours: string[], failed: string[]): string | undefined {
  const shared = [...new Set(colours.filter((c) => failed.includes(c)))];
  return shared.length
    ? `${what} has the colour the "Run colors" list gives to "Failed" (${shared.join(', ')})`
    : undefined;
}
