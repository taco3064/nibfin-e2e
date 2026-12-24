/*
 * The AI feedback on the MCP tools as the final report shows it (Proposal R8.48). It is for the Owner
 * only: no decision, request or exit code reads it (Proposal R8.50). Result files are untrusted, so the
 * value is checked and capped again, and all of it is shown inside a code fence.
 */
import { noFeedback, parseFeedback } from '../mcp-trial/feedback.ts';
import type { McpFeedback } from '../mcp-trial/feedback.ts';
import { cap, fence, MAX_BODY } from './file.ts';

/**
 * The `mcpFeedback` key of a result file's text (already accepted by `validateResult`): undefined when
 * absent. A malformed value reads as missing and never makes the result unusable.
 */
export function readMcpFeedback(text: string): McpFeedback | undefined {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (!('mcpFeedback' in value)) return undefined;
  return parseFeedback(value.mcpFeedback) ?? noFeedback('missing: malformed');
}

function described(feedback: McpFeedback): string {
  if ('reason' in feedback) return `No feedback: ${feedback.reason}`;
  const { findings, unfinished, omitted } = feedback;
  return [
    findings.length ? `Findings: ${findings.length}` : 'No findings.',
    ...findings.map((f, i) => `\n${i + 1}. Tool: ${f.tool}\n   Problem: ${f.problem}\n   Expected: ${f.expected}`),
    ...(unfinished.length ? ['\nTasks not finished:', ...unfinished.map((u) => `- ${u.task}: ${u.why}`)] : []),
    ...(omitted ? [`\n${omitted} more entries were left out.`] : []),
  ].join('\n');
}

/** The section of the summary; `results` holds what each usable Linux result has under the key. */
export function mcpFeedbackSection(results: (McpFeedback | undefined)[]): string {
  const texts = results.length
    ? results.map((r) => (r ? described(r) : 'No feedback: the Linux result has none'))
    : ['No feedback: there is no usable Linux result'];
  return [
    '## AI feedback on the MCP tools, for the Owner (does not count for the gate)',
    '',
    fence(cap(texts.join('\n\n'), MAX_BODY)),
    '',
  ].join('\n');
}
