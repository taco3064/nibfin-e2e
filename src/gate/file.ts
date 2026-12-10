import { REQUEST_LABEL, RUN_MARKER_LINE } from '../host/config.ts';

/**
 * The texts and formats of the `request` Issues the gate decides on, and what it reads back from
 * them. The gate writes none of them: Nibfin Plus does (Proposal R13.4, R8.20).
 */

export const MAX_REASON = 4000;
export const MAX_BODY = 60000;

/** Caps untrusted text before it is fenced. */
export function cap(text: string, max = MAX_REASON): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated, ${text.length - max} more characters)` : text;
}

/** Puts untrusted text in a code fence longer than any backtick run inside it, so it renders only as text. */
export function fence(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}text\n${text}\n${f}`;
}

export interface Subject {
  title: string;
  /** Body of a new request. */
  body: string;
  /** The covering Issue, as `owner/repo#number`, to comment on instead of opening a request. */
  commentOn?: string;
  /**
   * For a failure built from leg results: the platforms of its occurrences and the text for any
   * subset of them, so each platform's section can be written on its own.
   */
  legs?: { platforms: string[]; render(platforms: readonly string[]): string };
  /** Who the request is assigned to, and the delivered Issue that names them (Proposal R8.20). */
  assignee?: { login: string; from: string };
}

/** The title prefix of the requests a covering Issue may stand in for (Proposal R8.20). */
export const SCENARIO_FAILED = 'Scenario failed: ';
/** The labels that make an open Issue on an Origin chain a covering Issue. */
export const COVER_LABELS: readonly string[] = ['scope', REQUEST_LABEL];
/** One `Origin:` line of an Issue body, trimmed; the group is the Issue it names. */
export const ORIGIN_LINE = /^Origin: (https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+)$/;

/**
 * The first paragraph of the text for a covered failure: which earlier request the Origin chain
 * leads from, which Issue it leads to and which title the comment stands in for (Proposal R8.20).
 * Nibfin Plus opens a request with the same text when it cannot comment on that Issue, so the
 * paragraph is true in both places. The failure history reads it back with `coveredTitle`.
 */
export function coverIntro(rootUrl: string, chain: readonly string[], title: string, target: string): string {
  return (
    `Covering lookup (Proposal R8.20): the earlier request ${rootUrl} leads through Origin lines ` +
    `(${chain.join(' → ')}) to ${target}, so the gate asked for this run's result for \`${title}\` ` +
    `to be commented there instead of filed again. If this text opens a new request, Nibfin Plus ` +
    `could not comment there and filed the result as this request instead.\n\n`
  );
}

/**
 * `coverIntro`'s first line, or the line the gate wrote before Nibfin Plus's public list format,
 * which marked comments still carry; the group that matched is the title, which holds no backtick
 * or line break.
 */
const COVER_INTRO_LINE = new RegExp(
  String.raw`^(?:Covering lookup \(Proposal R8\.20\): the earlier request \S+ leads through Origin lines ` +
    String.raw`\([^\r\n]*\) to \S+, so the gate asked for this run's result for \x60(${SCENARIO_FAILED}[^\x60\r\n]+)\x60 ` +
    String.raw`to be commented there instead of filed again\. If this text opens a new request, Nibfin Plus ` +
    String.raw`could not comment there and filed the result as this request instead\.` +
    String.raw`|The earlier request \S+ leads here through Origin lines \([^\r\n]*\); ` +
    String.raw`the gate comments here instead of filing \x60(${SCENARIO_FAILED}[^\x60\r\n]+)\x60 ` +
    String.raw`again \(Proposal R8\.20\)\.)(?:\r?\n|$)`,
);

/** The heading Nibfin Plus puts over a platform's section, with the blank line after it. */
const PLATFORM_HEADING = /^### [A-Za-z0-9._-]{1,40}\r?\n\r?\n/;

/**
 * The `Scenario failed: <id>` title a covering comment stands in for, or undefined. Only a body
 * that starts with a run-marker line followed directly by `coverIntro`, or by one platform heading
 * and then `coverIntro`, matches, so leg text further down, which may quote untrusted output, is
 * never read as an intro.
 */
export function coveredTitle(body: string): string | undefined {
  const marker = RUN_MARKER_LINE.exec(body);
  if (!marker) return undefined;
  const intro = COVER_INTRO_LINE.exec(body.slice(marker[0].length).replace(PLATFORM_HEADING, ''));
  return intro?.[1] ?? intro?.[2];
}
