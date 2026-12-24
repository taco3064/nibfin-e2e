/*
 * The feedback a real Claude gives on the staging Worker's MCP tools (Proposal R8.48), as the result
 * keeps it under `mcpFeedback`. The harness writes it and the gate reads it back, both through these
 * checks and caps. It only informs the Owner and decides nothing (Proposal R8.50).
 */

export interface Finding {
  tool: string;
  problem: string;
  expected: string;
}

export interface Unfinished {
  task: string;
  why: string;
}

/** What Claude reported; `omitted` counts the entries the caps cut. */
export interface FeedbackReport {
  findings: Finding[];
  unfinished: Unfinished[];
  omitted?: number;
}

/** The report, or why there is none. */
export type McpFeedback = FeedbackReport | { reason: string };

export const MAX_FINDINGS = 20;
export const MAX_UNFINISHED = 10;
/** The most characters one text keeps. */
export const MAX_TEXT = 600;

/** Hides what one text must not show; `field` is the key it is kept under. */
export type Mask = (text: string, field: string) => string;

const asIs: Mask = (text) => text;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Masked before it is cut, so a cut never leaves part of what the mask would have recognised. */
function keep(text: string, field: string, mask: Mask): string {
  const masked = mask(text, field);
  return masked.length > MAX_TEXT ? `${masked.slice(0, MAX_TEXT - 1)}…` : masked;
}

function entries<K extends string>(list: unknown, fields: readonly K[], mask: Mask): Record<K, string>[] | undefined {
  if (!Array.isArray(list)) return undefined;
  if (!list.every((item) => isObject(item) && fields.every((f) => typeof item[f] === 'string'))) return undefined;
  return (list as Record<K, string>[]).map(
    (item) => Object.fromEntries(fields.map((f) => [f, keep(item[f], f, mask)])) as Record<K, string>,
  );
}

/** A reason for having no report, masked and capped. */
export function noFeedback(reason: string, mask: Mask = asIs): { reason: string } {
  return { reason: keep(reason, 'reason', mask) };
}

/** `value` as feedback, masked and capped; undefined when it has neither of the two forms. */
export function parseFeedback(value: unknown, mask: Mask = asIs): McpFeedback | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.reason === 'string') return noFeedback(value.reason, mask);
  const findings = entries(value.findings, ['tool', 'problem', 'expected'], mask);
  const unfinished = entries(value.unfinished, ['task', 'why'], mask);
  if (!findings || !unfinished) return undefined;
  const before = Number.isSafeInteger(value.omitted) && (value.omitted as number) > 0 ? (value.omitted as number) : 0;
  const omitted = before + Math.max(0, findings.length - MAX_FINDINGS) + Math.max(0, unfinished.length - MAX_UNFINISHED);
  return {
    findings: findings.slice(0, MAX_FINDINGS),
    unfinished: unfinished.slice(0, MAX_UNFINISHED),
    ...(omitted ? { omitted } : {}),
  };
}
