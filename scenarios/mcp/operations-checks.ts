// The judges of the mcp-operations scenario: the tools the staging Worker's `/mcp` lists for the
// `gh nibfin` commands and Dashboard operations of Proposal R14.3, `pause`/`resume` without a
// confirmation step, and `request`'s preview, confirmed call and read-back. Each returns its problems
// without a rule id, and GitHub's REST reads are what the tools are held to.
import { isDeepStrictEqual } from 'node:util';
import type { McpTool, McpToolAnswer } from '../lib/mcp.ts';
import { answerQuote, quote } from './issue-card-checks.ts';

type Json = Record<string, unknown>;

/** The tools each operation R14.3 lists needs, by the names nibfin-core gives them. */
export const R14_3_TOOLS: readonly { operation: string; tools: readonly string[] }[] = [
  { operation: 'the three status views', tools: ['view_person', 'view_repo', 'view_hosts'] },
  { operation: 'init', tools: ['init'] },
  { operation: "setup's install link", tools: ['setup'] },
  { operation: 'the station list, code and revoke', tools: ['stations', 'station_code', 'station_revoke'] },
  { operation: 'pause and resume', tools: ['pause', 'resume'] },
  { operation: 'exclusion', tools: ['exclusion'] },
  { operation: 'answering pending', tools: ['answer'] },
  { operation: 'opening request', tools: ['request'] },
  { operation: 'publishing planned Issues (R14.18)', tools: ['publish_plan', 'publish_apply'] },
  {
    operation: 'Proposal read, search, edit, export, versions and import',
    tools: ['proposal_read', 'proposal_search', 'proposal_edit', 'proposal_export', 'proposal_versions', 'import_proposal'],
  },
  { operation: 'the doc tools (R14.24)', tools: ['docs_search', 'docs_read'] },
  { operation: 'token usage', tools: ['usage_summary', 'issue_usage'] },
  { operation: 'delivery trend (R14.28)', tools: ['view_delivered'] },
];

/** A fixture Issue as GitHub returned it when it was filed. */
export interface FiledFixture {
  repo: string;
  number: number;
  title: string;
  html_url: string;
  /** Which fixture it is, as failures name it. */
  role: string;
}

/** What GitHub reads of a fixture of `pause` and `resume`. */
export interface PauseRead {
  fixture: FiledFixture;
  labels: string[];
}

/** What GitHub reads of the `request` fixture. */
export interface RequestRead {
  state: string;
  title: string;
  labels: string[];
  assignees: string[];
  /** The numbers of the owner's open Issues whose title is the fixture's. */
  sameTitle: number[];
}

/** What `request`'s preview showed. */
export interface PreviewVerdict {
  problems: string[];
  /** True when the preview says it takes the fixture as it is, so the confirm may be sent. */
  reuses: boolean;
  /** Set when the preview offers a new Issue or another one; it quotes the preview's `issue`. */
  elsewhere?: string;
}

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const object = (v: unknown): Json => (isObject(v) ? v : {});
const lower = (v: unknown) => String(v).toLowerCase();
export const nameOf = (f: FiledFixture) => `${f.repo}#${f.number} (${f.role})`;
const list = (names: string[]) => `[${names.join(', ')}]`;

/**
 * Each operation has its tools in `tools/list`; `pause` and `resume` take no confirmation argument,
 * and `request` takes `confirm`.
 */
export function listProblems(tools: McpTool[]): string[] {
  const names = tools.map((t) => t.name);
  const problems: string[] = [];
  for (const { operation, tools: needed } of R14_3_TOOLS) {
    const missing = needed.filter((n) => !names.includes(n));
    if (missing.length)
      problems.push(
        `tools/list names no ${missing.join(', ')} for ${operation}; it names ${names.join(', ') || 'no tool'}`,
      );
  }
  const argumentsOf = (t: McpTool) => Object.keys(object(object(t.inputSchema).properties));
  for (const t of tools) {
    if (t.name === 'pause' || t.name === 'resume') {
      const confirming = argumentsOf(t).filter((a) => a === 'confirm' || a === 'yes');
      if (confirming.length) problems.push(`${t.name} takes ${confirming.join(' and ')}, but it asks no confirmation`);
    }
    if (t.name === 'request' && !argumentsOf(t).includes('confirm'))
      problems.push(`request takes no confirm argument; its arguments are ${list(argumentsOf(t))}`);
  }
  return problems;
}

/** A key of an answer that shows it is waiting for a confirmation instead of having applied. */
const CONFIRMATION_KEY = /^(preview|ref|confirm|confirmation|(needs|requires)_?confirmation|confirmation_?required)$/i;

/**
 * The answer of one `pause` or `resume` call and the labels GitHub reads after it, for each listed
 * fixture. `expected` is what both must show.
 */
export function pauseProblems(
  answer: McpToolAnswer,
  expected: { paused: boolean; pending: boolean },
  rest: PauseRead[],
): string[] {
  const data = answer.structuredContent;
  const problems: string[] = [];
  const asked = Object.keys(data ?? {}).filter((k) => CONFIRMATION_KEY.test(k));
  if (asked.length) problems.push(`asks for a confirmation (${asked.join(', ')}) instead of applying at once`);
  const entries = Array.isArray(data?.issues) ? data.issues.filter(isObject) : [];
  if (answer.error || answer.isError || !data) problems.push(`expected the change to be applied, got ${answerQuote(answer)}`);
  for (const { fixture, labels } of rest) {
    const say = (p: string) => problems.push(`${nameOf(fixture)} ${p}`);
    const entry = entries.find((e) => e.issue === fixture.number && lower(e.repo) === lower(fixture.repo));
    const onGitHub = { paused: labels.includes('pause'), pending: labels.includes('pending') };
    for (const [field, label] of [['paused', 'pause'], ['pending', 'pending']] as const) {
      if (onGitHub[field] !== expected[field])
        say(`has labels ${list(labels)} on GitHub, expected ${label} ${expected[field] ? 'present' : 'absent'}`);
    }
    if (!entry) {
      say('has no entry in the answer’s issues');
      continue;
    }
    if (entry.code !== undefined) say(`has code ${quote(entry.code)} in the answer`);
    for (const field of ['paused', 'pending'] as const) {
      if (entry[field] !== expected[field]) say(`has ${field} ${quote(entry[field])} in the answer, expected ${expected[field]}`);
      if (typeof entry[field] === 'boolean' && entry[field] !== onGitHub[field])
        say(`has a read-back that disagrees with GitHub: ${field} ${entry[field]}, but its labels are ${list(labels)}`);
    }
  }
  return problems;
}

/**
 * `request` without `confirm`, given the fixture's title: a preview that names the fixture as the Issue
 * it takes, and the label and the Assignee it would add. Those two are judged only when it takes the
 * fixture; an offer of another Issue is reported in `elsewhere`, not as a problem.
 */
export function requestPreviewProblems(preview: McpToolAnswer, fixture: FiledFixture, owner: string): PreviewVerdict {
  const data = preview.structuredContent;
  if (preview.error || preview.isError || !data)
    return { problems: [`expected a preview, got ${answerQuote(preview)}`], reuses: false };
  const problems: string[] = [];
  const say = (p: string) => problems.push(`${nameOf(fixture)} ${p}`);
  if (data.preview !== true) say(`has preview ${quote(data.preview)}, expected true`);
  if (data.title !== fixture.title) say(`has title ${quote(data.title)}, expected ${quote(fixture.title)}`);
  const issue = object(data.issue);
  const same = issue.current === fixture.html_url;
  const reuses = same && typeof issue.after === 'string' && issue.after.startsWith('no change needed');
  if (!reuses) {
    if (typeof issue.current === 'string' && !same)
      return {
        problems,
        reuses,
        elsewhere: `the preview does not reuse ${nameOf(fixture)}: issue ${quote(data.issue)}`,
      };
    say(`has issue ${quote(data.issue)}, expected current ${fixture.html_url} with no change needed`);
    return { problems, reuses };
  }
  const label = object(data.label);
  if (label.current !== 'none' || label.after !== 'request')
    say(`has label ${quote(data.label)}, expected current "none" and after "request"`);
  const assignee = object(data.assignee);
  if (assignee.current !== 'none' || lower(assignee.after) !== lower(owner))
    say(`has assignee ${quote(data.assignee)}, expected current "none" and after "${owner}"`);
  return { problems, reuses };
}

/**
 * Whether to send the confirmed `request`: only when the preview takes the fixture and the fixture
 * did not change (`changed` says how it did). Sent otherwise, the call would file a new Issue without
 * `pause`, which the Scope stage would pick up.
 */
export function confirmGate(verdict: PreviewVerdict, changed: string | undefined): { send: boolean; notReached?: string } {
  if (changed !== undefined) return { send: false, notReached: changed };
  if (verdict.reuses) return { send: true };
  return { send: false, ...(verdict.elsewhere === undefined ? {} : { notReached: verdict.elsewhere }) };
}

/** A preview writes nothing: the fixture keeps its labels and Assignees, and no second Issue appears. */
export function requestUnchangedProblems(before: RequestRead, after: RequestRead, fixture: FiledFixture): string[] {
  const problems: string[] = [];
  const say = (p: string) => problems.push(`${nameOf(fixture)} ${p}`);
  for (const [what, was, is] of [
    ['labels', before.labels, after.labels],
    ['Assignees', before.assignees, after.assignees],
  ] as const) {
    if (!isDeepStrictEqual([...was].sort(), [...is].sort()))
      say(`had ${what} ${list(was)} before the preview and ${list(is)} after it`);
  }
  const others = after.sameTitle.filter((n) => n !== fixture.number);
  if (others.length) say(`has a second open Issue with its title after the preview: ${others.map((n) => `#${n}`).join(', ')}`);
  return problems;
}

/** The confirmed `request`: it took the fixture, and its read-back is what GitHub reads after it. */
export function requestAppliedProblems(
  answer: McpToolAnswer,
  fixture: FiledFixture,
  rest: RequestRead,
  owner: string,
): string[] {
  const data = answer.structuredContent;
  if (answer.error || answer.isError || !data) return [`expected the request to be applied, got ${answerQuote(answer)}`];
  const problems: string[] = [];
  const say = (p: string) => problems.push(`${nameOf(fixture)} ${p}`);
  const expected: [string, unknown][] = [
    ['issue', fixture.number],
    ['existing', true],
    ['labelled', true],
    ['assigned', true],
    ['url', fixture.html_url],
    ['title', fixture.title],
  ];
  for (const [field, value] of expected)
    if (data[field] !== value) say(`has ${field} ${quote(data[field])} in the answer, expected ${quote(value)}`);
  if (data.title !== rest.title) say(`has a read-back title ${quote(data.title)}, but GitHub reads ${quote(rest.title)}`);

  const labelled = rest.labels.includes('request');
  const assigned = rest.assignees.some((a) => lower(a) === lower(owner));
  if (!labelled) say(`has labels ${list(rest.labels)} on GitHub, expected request present`);
  if (!rest.labels.includes('pause')) say(`has labels ${list(rest.labels)} on GitHub, expected pause still present`);
  if (!assigned) say(`has Assignees ${list(rest.assignees)} on GitHub, expected ${owner} among them`);
  if (data.labelled === true && !labelled) say('has a read-back that disagrees with GitHub: it says labelled');
  if (data.assigned === true && !assigned) say('has a read-back that disagrees with GitHub: it says assigned');
  if (!isDeepStrictEqual(rest.sameTitle, [fixture.number]))
    say(`is not the one open Issue with its title: GitHub lists ${rest.sameTitle.map((n) => `#${n}`).join(', ') || 'none'}`);
  return problems;
}
