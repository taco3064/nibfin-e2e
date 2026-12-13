// The judges of the mcp-planning scenario: what the staging Worker's `/mcp` owns of planning in a chat
// (Proposal R14.18) — the guide `scope_guide` answers, the checks of the publish tools, publication with
// each Issue's `Plan: <id>` line, and the rerun that finds those Issues again. Each judge returns its
// problems without a rule id. The model's Plan and the client's confirmation are not judged.
import { isDeepStrictEqual } from 'node:util';
import type { McpTool, McpToolAnswer } from '../lib/mcp.ts';
import { answerQuote, quote } from './issue-card-checks.ts';

type Json = Record<string, unknown>;

/** The guide, the read tools and the preview, which only read, by the names nibfin-core gives them. */
export const PLANNING_TOOLS = [
  'scope_guide',
  'repo_tree',
  'repo_read',
  'code_search',
  'issue_search',
  'publish_plan',
] as const;

/** The section headings an automatic Issue's body must have. */
export const AUTOMATIC_SECTIONS = [
  'Outcome and ownership',
  'Boundaries and feasibility',
  'Inputs',
  'Expected outcome',
  'Estimate and disclosure',
] as const;

/** The section headings a manual Issue's body must have. */
export const MANUAL_SECTIONS = ['What to do', 'Why a person', 'When done'] as const;

/** A login that is a real account and cannot be assigned in the execution sandbox. */
export const UNASSIGNABLE_LOGIN = 'octocat';

const SHAPE_HEADING = '## Investigation for Scope';

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const object = (v: unknown): Json => (isObject(v) ? v : {});
const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const lower = (v: unknown) => String(v).toLowerCase();
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

// ---- the tool list and the guide ----

/** `tools/list` names the reading tools as read-only, and `publish_apply` as not read-only. */
export function listProblems(tools: McpTool[]): string[] {
  const problems: string[] = [];
  const readOnly = (name: string) => object(tools.find((t) => t.name === name)?.annotations).readOnlyHint;
  const listed = (name: string) => {
    if (tools.some((t) => t.name === name)) return true;
    problems.push(`tools/list names no ${name}; it names ${tools.map((t) => t.name).join(', ') || 'no tool'}`);
    return false;
  };
  for (const name of PLANNING_TOOLS)
    if (listed(name) && readOnly(name) !== true)
      problems.push(`${name} has readOnlyHint ${quote(readOnly(name))}, expected true`);
  if (listed('publish_apply') && readOnly('publish_apply') !== false)
    problems.push(`publish_apply has readOnlyHint ${quote(readOnly('publish_apply'))}, expected false`);
  return problems;
}

/** The two skill files of nibfin-core at the Worker's build. */
export interface GuideFiles {
  scope: string;
  shape: string;
}

/** The lines from the Investigation heading up to the next heading of its level. */
export function shapeInvestigation(shape: string): string | undefined {
  const lines = shape.split('\n');
  const start = lines.indexOf(SHAPE_HEADING);
  if (start < 0) return undefined;
  const end = lines.findIndex((line, at) => at > start && line.startsWith('## '));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

/** The first line at which `got` differs from `expected`, both quoted. */
function lineDifference(got: string, expected: string): string {
  const a = got.split('\n');
  const b = expected.split('\n');
  let n = 0;
  while (n < Math.max(a.length, b.length) && a[n] === b[n]) n++;
  return `first differs at line ${n + 1}: ${quote(a[n])}, expected ${quote(b[n])}`;
}

/**
 * `scope_guide`'s answer. With `files`, the two texts must be those of that commit exactly; without,
 * only their shape is judged.
 */
export function guideProblems(answer: McpToolAnswer, files?: GuideFiles): string[] {
  const data = answer.structuredContent;
  if (answer.error || answer.isError || !data) return [`expected the guide, got ${answerQuote(answer)}`];
  const problems: string[] = [];
  const texts = ['scope_skill', 'shape_investigation', 'writing_rules', 'chat_steps'] as const;
  for (const field of texts)
    if (!nonEmpty(data[field])) problems.push(`has ${field} ${quote(data[field])}, expected a non-empty string`);
  if (data.build !== null && typeof data.build !== 'string')
    problems.push(`has build ${quote(data.build)}, expected a string or null`);
  const { scope_skill: scope, shape_investigation: shape } = data;
  if (!nonEmpty(scope) || !nonEmpty(shape)) return problems;

  if (files) {
    if (scope !== files.scope)
      problems.push(`has a scope_skill other than skills/scope/SKILL.md at its build: ${lineDifference(scope, files.scope)}`);
    const section = shapeInvestigation(files.shape);
    if (section === undefined) problems.push(`skills/shape/SKILL.md at its build has no line "${SHAPE_HEADING}"`);
    else if (shape !== section)
      problems.push(
        `has a shape_investigation other than that section of skills/shape/SKILL.md at its build: ${lineDifference(shape, section)}`,
      );
    return problems;
  }
  const front = /^---\n([\s\S]*?)\n---\n/.exec(scope)?.[1]?.split('\n') ?? [];
  if (!front.includes('name: scope')) problems.push('has a scope_skill without the front matter "name: scope"');
  for (const heading of ['## Plan', '## Publish'])
    if (!scope.split('\n').includes(heading)) problems.push(`has a scope_skill without the heading "${heading}"`);
  if (!shape.startsWith(SHAPE_HEADING))
    problems.push(`has a shape_investigation that does not start with "${SHAPE_HEADING}": ${quote(shape.split('\n')[0])}`);
  return problems;
}

// ---- the manifests ----

export interface PlannedIssue {
  key: string;
  repository: string;
  title: string;
  body: string;
  assignees: string[];
  manual?: true;
}

export interface Edge {
  blocked: string;
  blocked_by: string;
}

/** The manifest `publish_plan` and `publish_apply` take. */
export interface Manifest {
  [key: string]: unknown;
  plan: string;
  conclusion: string;
  issues: PlannedIssue[];
  edges: Edge[];
}

const FILLER = 'A fixture of the release gate. It asks for no work.';

const body = (sections: readonly string[], text: Partial<Record<string, string>> = {}) =>
  sections.map((s) => `## ${s}\n\n${text[s] ?? FILLER}`).join('\n\n');

/**
 * The body of an automatic Issue. Publishing refuses one without exactly one `Proposal rules:` line at
 * the start of a line, naming rule ids or `none` (Proposal R3.74); a manual Issue needs none. `none`
 * names no rule to look up in the sandbox's Proposal.
 */
const automaticBody = (text: Partial<Record<string, string>> = {}, sections: readonly string[] = AUTOMATIC_SECTIONS) =>
  body(sections, { 'Outcome and ownership': `${FILLER}\n\nProposal rules: none`, ...text });

/**
 * The valid plan: a manual Issue `a` and an automatic Issue `b` blocked by it. While `a` is open,
 * Nibfin starts no stage for `b`, whatever its labels.
 */
export function manifestFor({ plan, repo, owner, tag }: { plan: string; repo: string; owner: string; tag: string }): Manifest {
  return {
    plan,
    conclusion: 'This plan is a fixture of the release gate: both of its Issues are complete and ask for no work.',
    issues: [
      {
        key: 'a',
        repository: repo,
        title: `[e2e mcp-planning] Planned manual step (${tag})`,
        body: body(MANUAL_SECTIONS),
        assignees: [owner],
        manual: true,
      },
      {
        key: 'b',
        repository: repo,
        title: `[e2e mcp-planning] Planned automatic step (${tag})`,
        body: automaticBody({ Inputs: 'The result of {{a}}.' }),
        assignees: [owner],
      },
    ],
    edges: [{ blocked: 'b', blocked_by: 'a' }],
  };
}

// ---- the refusals ----

/** The codes of the publish checks. An unexpected one is a problem: the rest of a case's manifest is valid. */
const CHECK_CODES = [
  'SECTION_MISSING',
  'NOT_ASSIGNABLE',
  'REPO_NOT_REGISTERED',
  'REPO_WRITE_REQUIRED',
  'CYCLE',
  'BLOCKER_NOT_IN_DELIVERY',
  'DUPLICATE_ISSUE',
  'PLAN_CONFLICT',
  'MANIFEST_INVALID',
  'RULES_LINE_INVALID',
  'RULE_UNKNOWN',
];

export interface ExpectedRefusal {
  /** Codes the answer's reasons must include. */
  codes: string[];
  /** Codes that may be there beside them. */
  tolerated?: string[];
  /** What one message of those codes must name; every part of it, in the same message. */
  subject: string[];
  /** A code that, naming the subject, means the check was not reached. */
  unreached?: string;
}

export interface RefusalCase {
  name: string;
  manifest: Manifest;
  expected: ExpectedRefusal;
}

const variant = (valid: Manifest, name: string, change: Partial<Manifest>): Manifest => ({
  ...valid,
  plan: `${valid.plan}-${name}`,
  ...change,
});

const issueOfKey = (m: Manifest, key: string) => m.issues.find((i) => i.key === key) as PlannedIssue;

const withIssue = (m: Manifest, key: string, change: Partial<PlannedIssue>) =>
  m.issues.map((i) => (i.key === key ? { ...i, ...change } : i));

export function sectionsCase(valid: Manifest): RefusalCase {
  const section = 'Estimate and disclosure';
  const short = automaticBody({ Inputs: 'The result of {{a}}.' }, AUTOMATIC_SECTIONS.filter((s) => s !== section));
  return {
    name: 'sections',
    manifest: variant(valid, 'sections', { issues: withIssue(valid, 'b', { body: short }) }),
    expected: { codes: ['SECTION_MISSING'], subject: ['b: ', `"${section}"`] },
  };
}

export function assigneeCase(valid: Manifest): RefusalCase {
  return {
    name: 'assignee',
    manifest: variant(valid, 'assignee', { issues: withIssue(valid, 'b', { assignees: [UNASSIGNABLE_LOGIN] }) }),
    expected: { codes: ['NOT_ASSIGNABLE'], subject: [UNASSIGNABLE_LOGIN] },
  };
}

export function repositoryCase(valid: Manifest, unregistered: string): RefusalCase {
  return {
    name: 'repository',
    manifest: variant(valid, 'repository', { issues: withIssue(valid, 'a', { repository: unregistered }) }),
    expected: { codes: ['REPO_NOT_REGISTERED'], subject: [unregistered], unreached: 'REPO_WRITE_REQUIRED' },
  };
}

export function cycleCase(valid: Manifest): RefusalCase {
  return {
    name: 'cycle',
    // Neither body may name the other Issue: with a cycle there is no creation order.
    manifest: variant(valid, 'cycle', {
      issues: withIssue(valid, 'b', { body: automaticBody() }),
      edges: [...valid.edges, { blocked: 'a', blocked_by: 'b' }],
    }),
    expected: { codes: ['CYCLE'], subject: [] },
  };
}

export function blockerCase(valid: Manifest, reference: string): RefusalCase {
  return {
    name: 'blocker',
    manifest: variant(valid, 'blocker', { edges: [...valid.edges, { blocked: 'b', blocked_by: reference }] }),
    expected: { codes: ['BLOCKER_NOT_IN_DELIVERY'], subject: [reference] },
  };
}

/** A new plan that reuses the title of the published `a`, at `url`. */
export function duplicateCase(valid: Manifest, url: string): RefusalCase {
  return {
    name: 'duplicate',
    manifest: variant(valid, 'duplicate', { issues: [issueOfKey(valid, 'a')], edges: [] }),
    // The plan-line check lists the caller's own Issues, so it sees `a` at once; the title check
    // searches GitHub, which may not have indexed `a` yet.
    expected: { codes: ['PLAN_CONFLICT'], tolerated: ['DUPLICATE_ISSUE'], subject: [url] },
  };
}

/** Whether `message` names `part`; a number at its end must not be the start of a longer one. */
function names(message: string, part: string): boolean {
  const text = message.toLowerCase();
  const wanted = part.toLowerCase();
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1))
    if (!/\d$/.test(wanted) || !/\d/.test(text[at + wanted.length] ?? '')) return true;
  return false;
}

export interface Judged {
  problems: string[];
  notReached: string[];
}

/** A `publish_plan` answer that must refuse the case's manifest. */
export function refusalProblems(answer: McpToolAnswer, expected: ExpectedRefusal): Judged {
  const out: Judged = { problems: [], notReached: [] };
  const data = answer.structuredContent;
  if (answer.error || answer.isError || !data) {
    out.problems.push(`expected a refusal of the manifest, got ${answerQuote(answer)}`);
    return out;
  }
  if (data.state !== 'refused') {
    out.problems.push(
      data.state === 'ready'
        ? `was not refused: state "ready" with the writes ${quote(data.writes)}`
        : `has state ${quote(data.state)}, expected "refused": ${quote(data)}`,
    );
    return out;
  }
  const reasons = objects(data.reasons).map((r) => ({ code: String(r.code), message: String(r.message) }));
  const about = (r: { message: string }) => expected.subject.every((part) => names(r.message, part));
  const unreached = reasons.find((r) => r.code === expected.unreached && about(r));
  if (unreached) out.notReached.push(`${unreached.code}: ${quote(unreached.message)}`);

  const allowed = [...expected.codes, ...(expected.tolerated ?? [])];
  const extra = reasons.filter((r) => CHECK_CODES.includes(r.code) && !allowed.includes(r.code) && r !== unreached);
  if (extra.length)
    out.problems.push(`is refused for more than its own fault: ${extra.map((r) => `${r.code} ${quote(r.message)}`).join(', ')}`);
  if (unreached) return out;

  const got = quote(reasons.map((r) => `${r.code}: ${r.message}`));
  const missing = expected.codes.filter((code) => !reasons.some((r) => r.code === code));
  if (missing.length)
    out.problems.push(
      `has no ${missing.join(', ')} reason${missing.includes('PLAN_CONFLICT') ? ' (the plan-line lookup did not flag a)' : ''}; its reasons are ${got}`,
    );
  const found = reasons.filter((r) => allowed.includes(r.code));
  if (found.length && !found.some(about))
    out.problems.push(`names no ${expected.subject.join(' and ')} in its ${allowed.join(' or ')} reasons: ${got}`);
  return out;
}

// ---- publication ----

/** The Issue number of a `https://github.com/<repo>/issues/<n>` URL; undefined for anything else. */
export function numberOf(url: unknown, repo: string): number | undefined {
  const found = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/.exec(String(url));
  return found && lower(found[1]) === lower(repo) ? Number(found[2]) : undefined;
}

/** The URL each key has in an answer's `issues`, whatever its state. */
export function urlsOf(answer: McpToolAnswer): Map<string, string> {
  return new Map(
    objects(answer.structuredContent?.issues).flatMap((i) =>
      typeof i.key === 'string' && typeof i.url === 'string' ? [[i.key, i.url] as const] : [],
    ),
  );
}

/** The preview of the valid manifest before anything is published. */
export function previewProblems(answer: McpToolAnswer, manifest: Manifest): string[] {
  const data = answer.structuredContent;
  if (answer.error || answer.isError || !data) return [`expected a preview, got ${answerQuote(answer)}`];
  if (data.state !== 'ready') return [`has state ${quote(data.state)}, expected "ready": ${quote(data.reasons ?? data)}`];
  const problems: string[] = [];
  if (data.plan !== manifest.plan) problems.push(`has plan ${quote(data.plan)}, expected ${quote(manifest.plan)}`);
  if (!nonEmpty(data.hash)) problems.push(`has hash ${quote(data.hash)}, expected a non-empty string`);
  const writes = objects(data.writes);
  const keys = writes.map((w) => w.key);
  if (!isDeepStrictEqual(keys, ['a', 'b'])) problems.push(`has writes ${quote(keys)}, expected a before b`);
  const repo = issueOfKey(manifest, 'a').repository;
  for (const w of writes) {
    const say = (p: string) => problems.push(`write ${quote(w.key)} ${p}`);
    if (w.url !== undefined) say(`has url ${quote(w.url)} before anything is published`);
    if (!String(w.body).endsWith(`\n\nPlan: ${manifest.plan}`))
      say(`has a body that does not end with the line "Plan: ${manifest.plan}": ${quote(String(w.body).slice(-120))}`);
    if (w.key === 'a' && !(/manual/.test(String(w.label)) && /no `scope`/.test(String(w.label))))
      say(`has label ${quote(w.label)}, expected a manual Issue with no \`scope\``);
    if (w.key === 'b' && w.label !== 'scope') say(`has label ${quote(w.label)}, expected "scope"`);
    if (w.key === 'b' && !(Array.isArray(w.blocked_by) && w.blocked_by.includes('a')))
      say(`has blocked_by ${quote(w.blocked_by)}, expected it to name a`);
  }
  const left = Array.isArray(data.left) ? data.left.map(String) : [];
  const steps = [`create a in ${repo}`, `create b in ${repo}`, 'add Blocked by a to b', 'add scope to b'];
  if (!isDeepStrictEqual([...left].map(lower).sort(), steps.map(lower).sort()))
    problems.push(`has left ${quote(data.left)}, expected ${quote(steps)}`);
  return problems;
}

/** The answer of the publication that finished: `a` and `b`, each by its URL in `repo`. */
export function publishedProblems(answer: McpToolAnswer, plan: string, repo: string): string[] {
  const data = answer.structuredContent;
  if (answer.error || answer.isError || !data) return [`expected the plan to be published, got ${answerQuote(answer)}`];
  if (data.state !== 'published') {
    // Each field apart, so a long one does not cut the others from the quote.
    const told = ['operation', 'reason', 'reasons', 'issues', 'left']
      .filter((field) => data[field] !== undefined)
      .map((field) => `${field} ${quote(data[field])}`);
    return [`has state ${quote(data.state)}, expected "published": ${told.join(', ') || quote(data)}`];
  }
  const problems: string[] = [];
  if (data.plan !== plan) problems.push(`has plan ${quote(data.plan)}, expected ${quote(plan)}`);
  const urls = urlsOf(answer);
  for (const key of ['a', 'b'])
    if (numberOf(urls.get(key), repo) === undefined)
      problems.push(`names no Issue URL of ${repo} for ${key}: issues ${quote(data.issues)}`);
  return problems;
}

/** What GitHub's REST API reads of a published Issue. */
export interface IssueRead {
  number: number;
  html_url: string;
  state: string;
  title: string;
  body: string | null;
  labels: { name: string }[];
  assignees: { login: string }[];
}

export interface PublishedReads {
  a: IssueRead;
  b: IssueRead;
  /** The Issues `b` is Blocked by. */
  blockedBy: { number: number; html_url: string }[];
}

/** The body GitHub should hold: the planned one with `{{a}}` named, then the plan line. */
export const publishedBody = (manifest: Manifest, key: string, a: string) =>
  `${issueOfKey(manifest, key).body.replaceAll('{{a}}', a)}\n\nPlan: ${manifest.plan}`;

/** The Issues GitHub holds after the publication, against the manifest and the tool's URLs. */
export function readBackProblems(reads: PublishedReads, manifest: Manifest, urls: Map<string, string>): string[] {
  const problems: string[] = [];
  const repo = issueOfKey(manifest, 'a').repository;
  const reference = `${repo}#${reads.a.number}`;
  for (const key of ['a', 'b'] as const) {
    const read = reads[key];
    const planned = issueOfKey(manifest, key);
    const say = (p: string) => problems.push(`${repo}#${read.number} (${key}) ${p}`);
    if (urls.get(key) !== read.html_url)
      say(`has the URL ${read.html_url} on GitHub, but the tool names ${quote(urls.get(key))}`);
    if (read.state !== 'open') say(`is ${read.state}, expected open`);
    if (read.title !== planned.title) say(`has title ${quote(read.title)}, expected ${quote(planned.title)}`);
    const logins = read.assignees.map((x) => x.login);
    for (const login of planned.assignees)
      if (!logins.some((l) => lower(l) === lower(login)))
        say(`has Assignees [${logins.join(', ')}], expected ${login} among them`);
    const got = (read.body ?? '').replace(/\r\n/g, '\n').trimEnd();
    const expected = publishedBody(manifest, key, reference);
    if (got !== expected) say(`has a body other than the planned one: ${lineDifference(got, expected)}`);
    const labels = read.labels.map((l) => l.name);
    if (labels.includes('scope') !== (key === 'b'))
      say(`has labels [${labels.join(', ')}], expected ${key === 'b' ? 'scope' : 'no scope'}`);
  }
  if (!reads.blockedBy.some((x) => x.html_url === reads.a.html_url))
    problems.push(
      `${repo}#${reads.b.number} (b) is not Blocked by ${reference} (a); its Blocked by is ` +
        `[${reads.blockedBy.map((x) => x.html_url).join(', ')}]`,
    );
  return problems;
}

// ---- the rerun ----

export interface FirstPublication {
  manifest: Manifest;
  hash: unknown;
  urls: Map<string, string>;
}

export interface ListedIssue {
  title: string;
  body?: string | null;
  html_url: string;
  pull_request?: unknown;
}

/** The last line that is `Plan: <id>`, as the publish tools find an Issue again. */
export const planIdOf = (text: string | null | undefined): string | undefined =>
  [...(text ?? '').matchAll(/^Plan: ([A-Za-z0-9._-]+)\r?$/gm)].at(-1)?.[1];

/** The same plan run again: it finds the published Issues and creates none. */
export function rerunProblems(
  preview: McpToolAnswer,
  apply: McpToolAnswer,
  first: FirstPublication,
  listing: ListedIssue[],
): string[] {
  const problems: string[] = [];
  const planned = preview.structuredContent;
  if (preview.error || preview.isError || !planned || planned.state !== 'ready')
    problems.push(`publish_plan expected state "ready", got ${answerQuote(preview)}`);
  else {
    if (!Array.isArray(planned.left) || planned.left.length)
      problems.push(`publish_plan has left ${quote(planned.left)}, expected nothing left`);
    if (planned.hash !== first.hash)
      problems.push(`publish_plan has hash ${quote(planned.hash)}, expected the first ${quote(first.hash)}`);
    const writes = objects(planned.writes);
    for (const [key, url] of first.urls) {
      const write = writes.find((w) => w.key === key);
      if (write?.url !== url) problems.push(`publish_plan names ${quote(write?.url)} for ${key}, expected ${url}`);
    }
  }
  const published = apply.structuredContent;
  if (apply.error || apply.isError || !published || published.state !== 'published')
    problems.push(`publish_apply expected state "published", got ${answerQuote(apply)}`);
  else {
    const urls = urlsOf(apply);
    for (const [key, url] of first.urls)
      if (urls.get(key) !== url)
        problems.push(`publish_apply names ${quote(urls.get(key))} for ${key}, expected ${url}`);
  }
  for (const { title } of first.manifest.issues) {
    const held = listing.filter((i) => !i.pull_request && i.title === title && planIdOf(i.body) === first.manifest.plan);
    if (held.length !== 1)
      problems.push(
        `GitHub lists ${held.length} Issues titled ${quote(title)} with this plan's line, expected 1: ` +
          `[${held.map((i) => i.html_url).join(', ')}]`,
      );
  }
  return problems;
}

// ---- the unregistered repository ----

export interface OwnerRepo {
  full_name: string;
  archived?: boolean;
  has_issues?: boolean;
  permissions?: { push?: boolean };
}

/** The first of the owner's repositories that can take an Issue but is not registered with the Worker. */
export function unregisteredCandidate(
  ownerRepos: OwnerRepo[],
  registered: string[],
  sandboxes: string[],
): string | undefined {
  const taken = new Set([...registered, ...sandboxes].map(lower));
  return ownerRepos.find(
    (r) => !r.archived && r.has_issues === true && r.permissions?.push === true && !taken.has(lower(r.full_name)),
  )?.full_name;
}
