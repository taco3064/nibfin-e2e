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
  /** Comment on an open request with the same title; defaults to the body. */
  comment?: string;
  /**
   * For a failure built from leg results: the platforms of its occurrences and the text for any
   * subset of them, so the filer can write only the legs not yet marked on an Issue with this title.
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
 * The first paragraph of a covering comment: which earlier request the Origin chain leads from and
 * which title the comment stands in for (Proposal R8.20). The failure history reads it back with
 * `coveredTitle`.
 */
export function coverIntro(rootUrl: string, chain: readonly string[], title: string): string {
  return (
    `The earlier request ${rootUrl} leads here through Origin lines (${chain.join(' → ')}); ` +
    `the gate comments here instead of filing \`${title}\` again (Proposal R8.20).\n\n`
  );
}

/** `coverIntro`'s first line; the group is the title, which holds no backtick or line break. */
const COVER_INTRO_LINE = new RegExp(
  String.raw`^The earlier request \S+ leads here through Origin lines \([^\r\n]*\); ` +
    String.raw`the gate comments here instead of filing \x60(${SCENARIO_FAILED}[^\x60\r\n]+)\x60 ` +
    String.raw`again \(Proposal R8\.20\)\.(?:\r?\n|$)`,
);

/**
 * The `Scenario failed: <id>` title a covering comment stands in for, or undefined. Only a body
 * that starts with a run-marker line followed directly by `coverIntro` matches, so leg text further
 * down, which may quote untrusted output, is never read as an intro.
 */
export function coveredTitle(body: string): string | undefined {
  const marker = RUN_MARKER_LINE.exec(body);
  if (!marker) return undefined;
  return COVER_INTRO_LINE.exec(body.slice(marker[0].length))?.[1];
}
