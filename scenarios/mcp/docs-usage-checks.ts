// The judges of the mcp-docs-usage scenario: the MCP doc tools against the public website's
// `llms-full.txt` (Proposal R14.24) and the token usage tools against their limits and a forged usage
// comment (R14.25). Each returns its problems without a rule id.
//
// The docs file is read the way the Worker reads it: each page starts with a `<!-- page: URL -->` line
// followed by its `# title`, and each section heading outside code fences ends in ` {#anchor}`.
import type { McpTool, McpToolAnswer } from '../lib/mcp.ts';
import { LIVE_URL } from '../site/live-page.ts';
import { markerOf } from '../lib/analysis.ts';
import { withScript } from '../lib/script.ts';
import { answerQuote, quote, refusalCode } from './issue-card-checks.ts';

type Json = Record<string, unknown>;

export const DOCS_TOOLS = ['docs_search', 'docs_read'];
export const USAGE_TOOLS = ['usage_summary', 'issue_usage'];
/** Every tool judged; each must be listed as read-only. */
export const DOCS_USAGE_TOOLS = [...DOCS_TOOLS, ...USAGE_TOOLS];

/** The public website's root, which the docs file's page URLs start with. */
export const siteRoot = new URL('../', LIVE_URL).href;
export const docsFileUrl = new URL('../llms-full.txt', LIVE_URL).href;

/** The most sections one search answers. */
const MAX_RESULTS = 8;
/** The most Issues one top list of a summary names. */
const TOP_SIZE = 5;
const COLUMNS = ['uncached_input', 'cache_read', 'cache_write', 'output'];
const DELIMITER = '<!-- page: ';

/** Problems, the parts that could not be judged, and whether a later read of the docs could agree. */
export interface DocsVerdict {
  problems: string[];
  notReached: string[];
  differs: boolean;
}

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const lower = (v: unknown) => String(v).toLowerCase();

export function listProblems(tools: McpTool[], names: string[] = DOCS_USAGE_TOOLS): string[] {
  return names.flatMap((name) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) return [`tools/list names no ${name}`];
    const hint = isObject(tool.annotations) ? tool.annotations.readOnlyHint : undefined;
    return hint === true ? [] : [`tools/list: ${name} has readOnlyHint ${quote(hint)}, expected true`];
  });
}

// ---- the docs file ----

export interface DocsPage {
  url: string;
  title: string;
  /** From the page's delimiter line to before the next page, without trailing blanks. */
  content: string;
  lines: string[];
}

export interface DocsHeading {
  /** The URL of the page the section is on. */
  page: string;
  heading: string;
  anchor: string;
  /** Where the heading's line starts and ends in the file. */
  start: number;
  end: number;
}

export interface DocsFile {
  pages: DocsPage[];
  headings: DocsHeading[];
}

/** A run of three or more backticks or tildes that opens a line, after blanks, quote marks or list markers only. */
const FENCE = /^[\s>]*(?:(?:[-*+]|\d+\.)\s+)*(`{3,}|~{3,})(.*)$/;
const HEADING = /^#{2,6} (.*) \{#([^{}\s]+)\}$/;

export function parseDocsFile(text: string): DocsFile {
  const pages: DocsPage[] = [];
  const headings: DocsHeading[] = [];
  let page: string | undefined;
  /** The fence that is open; one still open where its page ends is closed there. */
  let fence: string | undefined;
  const lines = text.split('\n');
  let at = 0;
  for (const [i, line] of lines.entries()) {
    const start = at;
    at += line.length + 1;
    if (line.startsWith(DELIMITER) && line.endsWith(' -->')) {
      page = line.slice(DELIMITER.length, -' -->'.length);
      fence = undefined;
      const next = text.indexOf(`\n${DELIMITER}`, start + line.length);
      const content = text.slice(start, next < 0 ? text.length : next).trimEnd();
      const title = lines[i + 1]?.startsWith('# ') ? (lines[i + 1] as string).slice(2) : '';
      pages.push({ url: page, title, content, lines: content.split('\n') });
      continue;
    }
    const run = FENCE.exec(line);
    if (run) {
      const [, mark = '', rest = ''] = run;
      if (fence === undefined) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && rest.trim() === '') fence = undefined;
      continue;
    }
    const found = fence === undefined && page !== undefined ? HEADING.exec(line) : null;
    if (found)
      headings.push({ page: page as string, heading: found[1] as string, anchor: found[2] as string, start, end: start + line.length });
  }
  return { pages, headings };
}

export interface DocsQuery {
  word: string;
  page: string;
  heading: string;
  anchor: string;
  /** True when the word occurs on that heading's line only, so a search answers that section alone. */
  exact: boolean;
}

function occurrences(text: string, word: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) found.push(at);
  return found;
}

/**
 * A word of an anchored section heading that the file holds nowhere but on that heading's line. The
 * Worker scores a section by the word's hits in it and by the word in its page title and heading, so
 * every other section scores nothing. Without such a word, the first heading's rarest one.
 */
export function queryFor(text: string, parsed: DocsFile): DocsQuery | undefined {
  // `İ` alone grows in lowercase, which would shift every later position.
  const all = text.replaceAll('İ', 'I').toLowerCase();
  let fallback: DocsQuery | undefined;
  for (const h of parsed.headings) {
    const words = h.heading.toLowerCase().match(/[a-z]{3,}/g) ?? [];
    const of = (word: string, exact: boolean) => ({ word, page: h.page, heading: h.heading, anchor: h.anchor, exact });
    for (const word of words) {
      if (occurrences(all, word).every((at) => at >= h.start && at + word.length <= h.end)) return of(word, true);
    }
    if (!fallback && words.length) {
      const rarest = words.toSorted((a, b) => occurrences(all, a).length - occurrences(all, b).length)[0] as string;
      fallback = of(rarest, false);
    }
  }
  return fallback;
}

// ---- the doc tools ----

/**
 * `docs_search`'s answer. `parsed` and `expected` are absent when the public file could not be read,
 * so only the fields are judged.
 */
export function searchProblems(
  answer: McpToolAnswer,
  expected: DocsQuery | undefined,
  parsed: DocsFile | undefined,
  root: string = siteRoot,
): DocsVerdict {
  const verdict: DocsVerdict = { problems: [], notReached: [], differs: false };
  const { problems, notReached } = verdict;
  if (answer.isError) {
    problems.push(`answered ${answerQuote(answer)}`);
    return verdict;
  }
  const results = answer.structuredContent?.results;
  if (!Array.isArray(results) || !results.length || results.length > MAX_RESULTS) {
    const count = Array.isArray(results) ? `${results.length} results` : `results ${quote(results)}`;
    problems.push(`answered ${count}, expected 1 to ${MAX_RESULTS}`);
    verdict.differs = parsed !== undefined && Array.isArray(results) && !results.length;
    return verdict;
  }
  const list = results.map((r) => (isObject(r) ? r : {}));
  for (const [i, r] of list.entries()) {
    for (const field of ['title', 'url', 'excerpt'])
      if (!isText(r[field])) problems.push(`result ${i + 1} has ${field} ${quote(r[field])}`);
    if (r.heading !== null && typeof r.heading !== 'string')
      problems.push(`result ${i + 1} has heading ${quote(r.heading)}, expected a string or null`);
  }
  if (!parsed || !expected) return verdict;
  const off = list.find((r) => isText(r.url) && !r.url.startsWith(root));
  if (off) {
    notReached.push(
      `the search was not compared with the public file: a result's URL ${quote(off.url)} is not on ${root}`,
    );
    return verdict;
  }
  const differ = (problem: string) => {
    problems.push(problem);
    verdict.differs = true;
  };
  for (const [i, r] of list.entries()) {
    if (!isText(r.url)) continue;
    const [url = '', anchor] = r.url.split('#');
    const page = parsed.pages.find((p) => p.url === url);
    if (!page) {
      differ(`result ${i + 1} names ${quote(r.url)}, but the public file has no page ${quote(url)}`);
      continue;
    }
    if (r.title !== page.title)
      differ(`result ${i + 1} has title ${quote(r.title)}, but the page is titled ${quote(page.title)}`);
    const headed = parsed.headings.find((h) => h.page === url && h.anchor === anchor);
    if (anchor !== undefined && !headed) differ(`result ${i + 1} names the anchor ${quote(r.url)}, which the public file has not`);
    else if (r.heading !== (headed?.heading ?? null))
      differ(`result ${i + 1} has heading ${quote(r.heading)}, but the file gives ${quote(headed?.heading ?? null)}`);
  }
  if (!expected.exact) {
    if (!list.some((r) => String(r.url).includes('#'))) differ('no result has an anchor');
    notReached.push(
      'the exact first search result was not judged: no heading word of the public file lies only on its own heading line',
    );
    return verdict;
  }
  const target = `${expected.page}#${expected.anchor}`;
  const title = parsed.pages.find((p) => p.url === expected.page)?.title;
  const first = list[0] as Json;
  if (first.url !== target || first.title !== title || first.heading !== expected.heading)
    differ(
      `the first result is ${quote({ url: first.url, title: first.title, heading: first.heading })}, expected ` +
        quote({ url: target, title, heading: expected.heading }),
    );
  if (list.length !== 1) differ(`answered ${list.length} results, expected only ${target}`);
  return verdict;
}

/** `docs_read`'s answer from line 1. `page` is absent when there is no public page to compare with. */
export function readProblems(answer: McpToolAnswer, page: DocsPage | undefined): DocsVerdict {
  const verdict: DocsVerdict = { problems: [], notReached: [], differs: false };
  const { problems } = verdict;
  if (answer.isError) {
    problems.push(`answered ${answerQuote(answer)}`);
    // The Worker's cached file may not have a page the site has just published.
    verdict.differs = page !== undefined && refusalCode(answer) === 'DOCS_PAGE_NOT_FOUND';
    return verdict;
  }
  const d = answer.structuredContent ?? {};
  const { start_line: start, end_line: end, total_lines: total, content, next_start_line: next } = d;
  if (!isText(d.url)) problems.push(`has url ${quote(d.url)}`);
  if (typeof d.title !== 'string') problems.push(`has title ${quote(d.title)}`);
  if (!isText(content)) problems.push(`has content ${quote(content)}`);
  if (start !== 1) problems.push(`has start_line ${quote(start)}, expected 1`);
  if (!isCount(end) || !isCount(total) || end < 1 || end > total) {
    problems.push(`has end_line ${quote(end)} and total_lines ${quote(total)}`);
    return verdict;
  }
  const wanted = end < total ? end + 1 : undefined;
  if (next !== wanted)
    problems.push(`has next_start_line ${quote(next)} with end_line ${end} of ${total} lines, expected ${quote(wanted)}`);
  if (typeof content === 'string' && content.split('\n').length !== end)
    problems.push(`has ${content.split('\n').length} lines of content, expected ${end}`);
  if (!page) return verdict;
  const differ = (problem: string) => {
    problems.push(problem);
    verdict.differs = true;
  };
  if (d.url !== page.url) differ(`has url ${quote(d.url)}, expected ${page.url}`);
  if (d.title !== page.title) differ(`has title ${quote(d.title)}, expected ${quote(page.title)}`);
  if (total !== page.lines.length) differ(`has total_lines ${total}, but the public page has ${page.lines.length}`);
  if (typeof content === 'string') {
    const got = content.split('\n');
    const want = page.lines.slice(0, end);
    const n = Array.from({ length: Math.max(got.length, want.length) }, (_, i) => i).find((i) => got[i] !== want[i]);
    if (n !== undefined) differ(`differs from the public page at line ${n + 1}: ${quote(got[n])}, expected ${quote(want[n])}`);
  }
  return verdict;
}

// ---- the usage tools ----

export interface Forged {
  body: string;
  provider: string;
  model: string;
}

/**
 * A comment the test owner writes in the form of Core's usage comment (Proposal R6.36): its marker and
 * a last line holding the record. Only its author keeps it from being counted (R4.60).
 */
export function forgedUsageComment(tag: string): Forged {
  const provider = 'e2e-forged';
  const model = `forged-${tag}`;
  const counts = { uncachedInput: 111, cacheRead: 222, cacheWrite: 333, output: 1_234_567 };
  const entry = {
    job: `e2e-${tag}`,
    stage: 'shape',
    role: 'author',
    runs: 1,
    total: counts,
    retries: 0,
    retry: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    used: [{ provider, model }],
    partial: false,
    keys: [`e2e-${tag}:1`],
  };
  const record = Buffer.from(JSON.stringify([entry])).toString('base64url');
  const body = `<!-- nibfin:usage -->\nA fixture of the release gate, not a record of any run.\n\n<!-- usage-data:${record} -->`;
  return { body, provider, model };
}

export function refusedPeriodProblems(answer: McpToolAnswer): string[] {
  const d = answer.structuredContent ?? {};
  if (!answer.isError)
    return [
      `answered a period over 7 days: since ${quote(d.since)}, until ${quote(d.until)}, ` +
        `issues_counted ${quote(d.issues_counted)}`,
    ];
  const text = typeof d.message === 'string' ? d.message : answer.text;
  return d.code === 'INVALID_ARGUMENT' && /\b7[ -]days?\b/i.test(text)
    ? []
    : [`refused with ${answerQuote(answer)}, expected INVALID_ARGUMENT naming the 7-day limit`];
}

const isShare = (v: unknown) => v === null || (typeof v === 'number' && v >= 0 && v <= 1);

function countsProblems(v: unknown, name: string): string[] {
  const ok =
    isObject(v) &&
    Object.keys(v).sort().join() === [...COLUMNS].sort().join() &&
    COLUMNS.every((c) => v[c] === null || isCount(v[c]));
  return ok ? [] : [`${name} is ${quote(v)}, expected the four token columns`];
}

const modelsValid = (v: unknown) =>
  Array.isArray(v) && v.every((m) => isObject(m) && isText(m.provider) && isText(m.model));

/** The fields of one row of the usage tables; `keys` are the names it is grouped by. */
function rowProblems(row: unknown, name: string, keys: string[]): string[] {
  if (!isObject(row)) return [`${name} is ${quote(row)}`];
  const problems = keys.filter((k) => !isText(row[k])).map((k) => `${name}.${k} is ${quote(row[k])}`);
  for (const k of ['runs', 'retries']) if (!isCount(row[k])) problems.push(`${name}.${k} is ${quote(row[k])}`);
  problems.push(...countsProblems(row.tokens, `${name}.tokens`));
  problems.push(...countsProblems(row.retry_tokens, `${name}.retry_tokens`));
  if (!isShare(row.retry_share)) problems.push(`${name}.retry_share is ${quote(row.retry_share)}`);
  if (!modelsValid(row.models)) problems.push(`${name}.models is ${quote(row.models)}`);
  if (typeof row.partial !== 'boolean') problems.push(`${name}.partial is ${quote(row.partial)}`);
  return problems;
}

/** The rows per stage and role, the stages, the total and the models of one answer. */
function tableProblems(d: Json, prefix = ''): string[] {
  const problems: string[] = [];
  const list = (name: string, keys: string[]) => {
    const rows = d[name];
    if (!Array.isArray(rows)) problems.push(`${prefix}${name} is ${quote(rows)}`);
    else rows.forEach((r, i) => problems.push(...rowProblems(r, `${prefix}${name}[${i}]`, keys)));
  };
  list('rows', ['stage', 'role']);
  list('stages', ['stage']);
  problems.push(...rowProblems(d.total, `${prefix}total`, []));
  if (!modelsValid(d.models)) problems.push(`${prefix}models is ${quote(d.models)}`);
  return problems;
}

/** Keys anywhere in `v` that name money; usage is token counts only. */
function moneyKeys(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(moneyKeys);
  if (!isObject(v)) return [];
  return Object.entries(v).flatMap(([k, x]) => [...(/cost|price|usd|amount/i.test(k) ? [k] : []), ...moneyKeys(x)]);
}

const moneyProblems = (d: Json) => [...new Set(moneyKeys(d))].map((k) => `has the money field ${quote(k)}`);

export interface SummaryExpected {
  repo: string;
  since: string;
  until: string;
  /** The forged comment and the Issue it is on; absent when it could not be written. */
  forged?: { provider: string; model: string; issueUrl: string };
}

export function summaryProblems(answer: McpToolAnswer, expected: SummaryExpected): string[] {
  if (answer.isError) return [`answered ${answerQuote(answer)}`];
  const d = answer.structuredContent ?? {};
  const problems: string[] = [];
  if (lower(d.repo) !== lower(expected.repo)) problems.push(`has repo ${quote(d.repo)}, expected ${expected.repo}`);
  for (const k of ['since', 'until'] as const)
    if (Date.parse(String(d[k])) !== Date.parse(expected[k])) problems.push(`has ${k} ${quote(d[k])}, expected ${expected[k]}`);
  if (typeof d.complete !== 'boolean') problems.push(`has complete ${quote(d.complete)}`);
  if (d.complete === false && !isText(d.next_cursor))
    problems.push(`is incomplete with next_cursor ${quote(d.next_cursor)}`);
  const skipped = isObject(d.skipped) ? d.skipped : {};
  for (const k of ['unreadable', 'other_author']) {
    const s = skipped[k];
    if (!isObject(s) || !isCount(s.count) || !Array.isArray(s.urls) || !s.urls.every(isText))
      problems.push(`has skipped.${k} ${quote(s)}, expected a count and URLs`);
  }
  if (!isCount(d.issues_counted)) problems.push(`has issues_counted ${quote(d.issues_counted)}`);
  if (!Array.isArray(d.notes) || !d.notes.every(isText)) problems.push(`has notes ${quote(d.notes)}`);
  problems.push(...tableProblems(d));

  const issueUrl = `https://github.com/${expected.repo}/issues/`;
  for (const name of ['top_tokens', 'top_retry_share']) {
    const top = d[name];
    if (!Array.isArray(top) || top.length > TOP_SIZE) {
      problems.push(`has ${name} ${quote(top)}, expected at most ${TOP_SIZE} Issues`);
      continue;
    }
    for (const [i, t] of top.entries()) {
      const e = isObject(t) ? t : {};
      const valid =
        isCount(e.number) &&
        isText(e.title) &&
        lower(e.url) === lower(`${issueUrl}${e.number}`) &&
        isCount(e.tokens) &&
        isCount(e.retry_tokens) &&
        isShare(e.retry_share);
      if (!valid) problems.push(`has ${name}[${i}] ${quote(t)}`);
      if (expected.forged && lower(e.url) === lower(expected.forged.issueUrl))
        problems.push(`lists the forged comment's Issue ${expected.forged.issueUrl} in ${name}`);
    }
  }
  problems.push(...moneyProblems(d));

  const { forged } = expected;
  if (forged) {
    const listed = [d.models, ...[d.total, ...[d.rows, d.stages].flatMap((r) => (Array.isArray(r) ? r : []))].map((r) => (isObject(r) ? r.models : []))]
      .flatMap((m) => (Array.isArray(m) ? m : []))
      .filter(isObject);
    if (listed.some((m) => m.model === forged.model || m.provider === forged.provider))
      problems.push(`counts the test owner's forged comment: its models list ${forged.provider} ${forged.model}`);
  }
  return problems;
}

/** `issue_usage` of the fixture, whose only usage-marked comment the test owner wrote. */
export function issueEmptyProblems(
  answer: McpToolAnswer,
  fixture: { number: number; url: string },
  commentUrl: string,
): string[] {
  if (answer.isError) return [`answered ${answerQuote(answer)}`];
  const d = answer.structuredContent ?? {};
  const issue = isObject(d.issue) ? d.issue : {};
  const problems: string[] = [];
  if (issue.number !== fixture.number) problems.push(`has issue.number ${quote(issue.number)}, expected ${fixture.number}`);
  if (lower(issue.url) !== lower(fixture.url)) problems.push(`has issue.url ${quote(issue.url)}, expected ${fixture.url}`);
  if (lower(issue.state) !== 'open') problems.push(`has issue.state ${quote(issue.state)}, expected OPEN`);
  if (d.usage !== null) problems.push(`has usage ${quote(d.usage)}, expected null`);
  if (d.delivered !== null) problems.push(`has delivered ${quote(d.delivered)}, expected null`);
  const other = isObject(d.skipped) && isObject(d.skipped.other_author) ? d.skipped.other_author : {};
  if (!isCount(other.count) || other.count < 1 || !Array.isArray(other.urls) || !other.urls.includes(commentUrl))
    problems.push(`has skipped.other_author ${quote(other)}, expected to list ${commentUrl}`);
  if (d.complete !== true) problems.push(`has complete ${quote(d.complete)}, expected true`);
  return [...problems, ...moneyProblems(d)];
}

export interface TopIssue {
  number: number;
  url: string;
  tokens: number;
}

/** `issue_usage` of an Issue the summary counted; `since` is when the summary was asked. */
export function issueUsageProblems(
  answer: McpToolAnswer,
  top: TopIssue,
  since: number,
): { problems: string[]; notReached: string[] } {
  const problems: string[] = [];
  const notReached: string[] = [];
  const verdict = { problems, notReached };
  if (answer.isError) {
    problems.push(`answered ${answerQuote(answer)}`);
    return verdict;
  }
  const d = answer.structuredContent ?? {};
  const issue = isObject(d.issue) ? d.issue : {};
  if (lower(issue.url) !== lower(top.url)) problems.push(`has issue.url ${quote(issue.url)}, expected ${top.url}`);
  const delivered = d.delivered;
  if (
    delivered !== null &&
    !(isObject(delivered) && isText(delivered.comment_url) && (delivered.text === null || typeof delivered.text === 'string'))
  )
    problems.push(`has delivered ${quote(delivered)}`);
  problems.push(...moneyProblems(d));
  const usage = d.usage;
  if (usage === null && d.complete === false) {
    notReached.push(`the usage of ${top.url} was not judged: the answer is incomplete and has no usage yet`);
    return verdict;
  }
  if (!isObject(usage)) {
    problems.push(`has usage ${quote(usage)}, but the summary counted the Issue`);
    return verdict;
  }
  if (!lower(usage.comment_url).startsWith(lower(`${top.url}#`)))
    problems.push(`has usage.comment_url ${quote(usage.comment_url)}, expected a comment on ${top.url}`);
  const updated = Date.parse(String(usage.updated_at));
  if (Number.isNaN(updated)) problems.push(`has usage.updated_at ${quote(usage.updated_at)}`);
  problems.push(...tableProblems(usage, 'usage.'));
  const tokens = isObject(usage.total) && isObject(usage.total.tokens) ? usage.total.tokens : undefined;
  if (!tokens) return verdict;
  const sum = COLUMNS.reduce((n, c) => n + (typeof tokens[c] === 'number' ? (tokens[c] as number) : 0), 0);
  if (sum !== top.tokens) {
    if (updated > since)
      notReached.push(`the tokens of ${top.url} were not compared: a Job updated its usage comment after the summary`);
    else problems.push(`has ${sum} tokens in usage.total, but the summary counted ${top.tokens}`);
  }
  return verdict;
}

// ---- the counted fixture ----

/**
 * The body of the fixture whose Job leaves a usage comment the summary counts: the test-only `scripted`
 * provider makes the Shape Author answer blocked and the repair agent fail, so no AI runs and the Job
 * stops by itself after Core recorded the run's zero tokens (Proposal R6.36, R8.26).
 */
export function countedFixtureBody(): string {
  return withScript('A fixture of the release gate for the MCP token usage tools. It asks for no work.', {
    'shape-author': { result: { outcome: 'blocked', reason: 'This is a test fixture of the release gate; it asks for no work.' } },
    repair: { fail: { code: 'AGENT_RUN_FAILED' } },
  });
}

export interface UsageCommentRead {
  body?: string | null;
  html_url?: string;
  updated_at?: string;
}

/** The first comment of the counted fixture that carries Core's usage marker; the scenario writes none there. */
export function coreUsageComment(list: UsageCommentRead[]): { url: string; updatedAt: string } | undefined {
  const found = list.find((c) => markerOf(c.body ?? undefined) === 'usage');
  return found && { url: found.html_url ?? '', updatedAt: found.updated_at ?? '' };
}
