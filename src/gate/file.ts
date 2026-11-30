import { E2E_REPO, legMarker, REQUEST_LABEL, RUN_MARKER_LINE, runMarker } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';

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

export interface RequestIssue {
  number: number;
  title: string;
  html_url: string;
  state: string;
  body?: string | null;
  labels?: (string | { name?: string })[];
  assignees?: { login?: string }[];
  pull_request?: unknown;
}

export interface Filed {
  title: string;
  decision: 'created' | 'commented' | 'already filed' | 'already commented' | 'failed';
  number?: number;
  url?: string;
  reason: string;
}

/** Everything filing needs, read once per run. */
export interface FilingContext {
  gh: GitHub;
  runId: string;
  /** The run's `created_at`, bounding comment reads. */
  since: string;
  /** The Owner: the account behind `NIBFIN_GITHUB_TOKEN`. */
  owner: string;
  /** Open `request` Issues by exact title, the lowest number first. */
  open: Map<string, RequestIssue>;
  /**
   * Issues of any state that this run already wrote to (its run marker in the body or in a comment
   * since the run started), by title, with the legs marked on them. Read only for the titles the
   * caller passes, so a request a leg filed and Scope then closed is not filed again.
   */
  runIssues: Map<string, RunIssue[]>;
  /**
   * `request` Issues of every state by exact title, the highest number first. Read once, and only
   * when a covering lookup needs it (see `coveringIssues`).
   */
  requests?: Promise<Map<string, RequestIssue[]>>;
}

export interface RunIssue {
  issue: RequestIssue;
  /** Platforms whose leg marker this run wrote on the Issue, in its body or a comment. */
  legs: Set<string>;
}

export async function openRequests(gh: GitHub): Promise<Map<string, RequestIssue>> {
  const list = await gh.list<RequestIssue>(`/repos/${E2E_REPO}/issues?state=open&labels=${REQUEST_LABEL}`);
  const open = new Map<string, RequestIssue>();
  for (const issue of list) {
    if (issue.pull_request) continue;
    const seen = open.get(issue.title);
    if (!seen || issue.number < seen.number) open.set(issue.title, issue);
  }
  return open;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches this run's leg markers; the first group is the platform. */
const legPattern = (runId: string) =>
  new RegExp(`<!-- nibfin-e2e:run ${escapeRegExp(runId)} leg ([a-z0-9-]+) -->`, 'g');

/**
 * This run's Issues with one of `titles`: every Issue updated since the run started (pull requests
 * skipped) whose body, or a comment since the run started, carries the run marker.
 */
export async function runIssues(
  gh: GitHub,
  runId: string,
  since: string,
  titles: readonly string[],
): Promise<Map<string, RunIssue[]>> {
  const out = new Map<string, RunIssue[]>();
  if (!titles.length) return out;
  const wanted = new Set(titles);
  const marker = runMarker(runId);
  const leg = legPattern(runId);
  const bound = encodeURIComponent(since);
  for (const issue of await gh.list<RequestIssue>(`/repos/${E2E_REPO}/issues?state=all&since=${bound}`)) {
    if (issue.pull_request || !wanted.has(issue.title)) continue;
    const comments = await gh.list<{ body?: string | null }>(
      `/repos/${E2E_REPO}/issues/${issue.number}/comments?since=${bound}`,
    );
    const ours = [issue.body ?? '', ...comments.map((c) => c.body ?? '')].filter((t) => t.includes(marker));
    if (!ours.length) continue;
    const legs = new Set(ours.flatMap((t) => [...t.matchAll(leg)].map((m) => m[1] as string)));
    out.set(issue.title, [...(out.get(issue.title) ?? []), { issue, legs }]);
  }
  return out;
}

/**
 * Reads what filing needs once. `titles` are the subjects about to be filed; this run's Issues
 * with those titles are looked up in every state (see `runIssues`). Without titles nothing more
 * is read.
 */
export async function filingContext(
  gh: GitHub,
  runId: string,
  since: string,
  titles: readonly string[] = [],
): Promise<FilingContext> {
  const { data: me } = await gh.rest<{ login?: string }>('GET', '/user');
  if (!me.login) throw new Error('GitHub GET /user returned no login');
  return {
    gh,
    runId,
    since,
    owner: me.login,
    open: await openRequests(gh),
    runIssues: await runIssues(gh, runId, since, titles),
  };
}

const labelNames = (issue: RequestIssue) =>
  (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? '')));

export async function readIssue(ctx: FilingContext, number: number, repo = E2E_REPO): Promise<RequestIssue> {
  return (await ctx.gh.rest<RequestIssue>('GET', `/repos/${repo}/issues/${number}`)).data;
}

/** What a read-back found wrong; empty when the Issue is the open, labelled, assigned request. */
export function readBackProblems(issue: RequestIssue, title: string, owner: string): string[] {
  const problems: string[] = [];
  if (issue.title !== title) problems.push(`title is ${JSON.stringify(issue.title)}`);
  if (issue.state !== 'open') problems.push(`state is ${issue.state}`);
  if (!labelNames(issue).includes(REQUEST_LABEL)) problems.push(`label ${REQUEST_LABEL} is missing`);
  if (!(issue.assignees ?? []).some((a) => a.login === owner)) problems.push(`${owner} is not assigned`);
  return problems;
}

/**
 * Puts the run marker first, caps the text, then adds one leg marker per platform the text
 * contains (after the cap, so a long body never loses them).
 */
export function withMarker(ctx: FilingContext, text: string, platforms: readonly string[] = []): string {
  const body = `${runMarker(ctx.runId)}\n${text}`;
  const capped = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n\n… (truncated)` : body;
  return platforms.length ? `${capped}\n\n${platforms.map((p) => legMarker(ctx.runId, p)).join('\n')}` : capped;
}

export interface Subject {
  title: string;
  /** Body of a new request. */
  body: string;
  /** Comment on an open request with the same title; defaults to the body. */
  comment?: string;
  /**
   * For a failure built from leg results: the platforms of its occurrences and the text for any
   * subset of them. Filing then writes only the legs this run has not yet marked on an Issue
   * with this title, in any state.
   */
  legs?: { platforms: string[]; render(platforms: readonly string[]): string };
}

/**
 * Comments on the open request unless this run already did; returns the re-read Issue.
 * Comment reads are bounded by the run's start.
 */
export async function commentOnce(
  ctx: FilingContext,
  issue: RequestIssue,
  comment: string,
): Promise<{ decision: 'commented' | 'already commented'; issue: RequestIssue }> {
  const marker = runMarker(ctx.runId);
  const comments = await ctx.gh.list<{ body?: string | null }>(
    `/repos/${E2E_REPO}/issues/${issue.number}/comments?since=${encodeURIComponent(ctx.since)}`,
  );
  let decision: 'commented' | 'already commented' = 'already commented';
  if (!comments.some((c) => (c.body ?? '').includes(marker))) {
    await ctx.gh.rest('POST', `/repos/${E2E_REPO}/issues/${issue.number}/comments`, { body: withMarker(ctx, comment) });
    decision = 'commented';
  }
  return { decision, issue: await readIssue(ctx, issue.number) };
}

async function create(
  ctx: FilingContext,
  title: string,
  text: string,
  platforms: readonly string[] = [],
): Promise<RequestIssue> {
  const { data } = await ctx.gh.rest<RequestIssue>('POST', `/repos/${E2E_REPO}/issues`, {
    title,
    body: withMarker(ctx, text, platforms),
    labels: [REQUEST_LABEL],
    assignees: [ctx.owner],
  });
  const issue = await readIssue(ctx, data.number);
  ctx.open.set(title, issue);
  return issue;
}

function result(
  issue: RequestIssue,
  subject: Subject,
  owner: string,
  decision: Filed['decision'],
  reason: string,
): Filed {
  const problems = readBackProblems(issue, subject.title, owner);
  if (problems.length) {
    return {
      title: subject.title,
      decision: 'failed',
      number: issue.number,
      url: issue.html_url,
      reason: `read-back after "${decision}": ${problems.join('; ')}`,
    };
  }
  return { title: subject.title, decision, number: issue.number, url: issue.html_url, reason };
}

/**
 * "Already filed" for an Issue this run wrote to: read back when it is open, reported as closed
 * (without the open-state check) when Scope closed it meanwhile.
 */
async function alreadyFiled(ctx: FilingContext, subject: Subject, number: number, what: string): Promise<Filed> {
  const issue = await readIssue(ctx, number);
  if (issue.state !== 'open') {
    return {
      title: subject.title,
      decision: 'already filed',
      number,
      url: issue.html_url,
      reason: `this run filed ${what} on #${number}, which is closed`,
    };
  }
  return result(issue, subject, ctx.owner, 'already filed', `this run filed ${what} on #${number}`);
}

/** The title prefix of the requests a covering Issue may stand in for (Proposal R8.20). */
export const SCENARIO_FAILED = 'Scenario failed: ';
/** The labels that make an open Issue on an Origin chain a covering Issue. */
export const COVER_LABELS: readonly string[] = ['scope', REQUEST_LABEL];
/** How many `Origin:` links a covering lookup follows from an earlier request. */
export const MAX_ORIGIN_HOPS = 4;
/** How many timelines one covering lookup reads at most. */
export const MAX_TIMELINE_READS = 40;

const OWNER = (E2E_REPO.split('/')[0] as string).toLowerCase();
const FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** One `Origin:` line of an Issue body, trimmed; the group is the Issue it names. */
export const ORIGIN_LINE = /^Origin: (https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+)$/;

/**
 * The first paragraph of a covering comment: which earlier request the Origin chain leads from and
 * which title the comment stands in for (Proposal R8.20). The failure history reads it back.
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

const issueUrl = (repo: string, number: number) => `https://github.com/${repo}/issues/${number}`.toLowerCase();
const issueRef = (repo: string, number: number) => `${repo}#${number}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface TimelineEvent {
  event?: string;
  source?: {
    type?: string;
    issue?: RequestIssue & { repository?: { full_name?: string; private?: boolean; owner?: { login?: string } } };
  };
}

/** An open `scope` or `request` Issue whose Origin chain leads to an earlier request. */
interface Cover {
  repo: string;
  issue: RequestIssue;
  /** The earlier request with the subject's title the chain started from. */
  root: RequestIssue;
  /** Every Issue on the chain, from the earlier request to this one. */
  chain: string[];
}

type CoverLookup = { covers: Cover[]; bounded?: string } | { unreadable: string };

/** `request` Issues of every state by title, read on first use and kept on the context. */
function earlierRequests(ctx: FilingContext): Promise<Map<string, RequestIssue[]>> {
  ctx.requests ??= ctx.gh
    .list<RequestIssue>(`/repos/${E2E_REPO}/issues?state=all&labels=${REQUEST_LABEL}`)
    .then((list) => {
      const out = new Map<string, RequestIssue[]>();
      for (const issue of list) {
        if (issue.pull_request) continue;
        out.set(issue.title, [...(out.get(issue.title) ?? []), issue]);
      }
      for (const issues of out.values()) issues.sort((a, b) => b.number - a.number);
      return out;
    });
  return ctx.requests;
}

/**
 * The Issue a cross-reference event points at, when that Issue names `parent` on an `Origin:`
 * line of its own and lies in a public repository of the nibfin-e2e Owner. Issue bodies are
 * untrusted: the Origin URL is only compared, and the repository name is validated before it
 * becomes part of a request path.
 */
function originChild(event: TimelineEvent, parent: string): { repo: string; issue: RequestIssue } | undefined {
  const issue = event.source?.issue;
  if (event.event !== 'cross-referenced' || event.source?.type !== 'issue' || !issue || issue.pull_request) return;
  const repository = issue.repository;
  const repo = repository?.full_name ?? '';
  if (repository?.private !== false || (repository.owner?.login ?? '').toLowerCase() !== OWNER) return;
  if (!FULL_NAME.test(repo) || !Number.isSafeInteger(issue.number) || issue.number <= 0) return;
  const named = (issue.body ?? '')
    .split('\n')
    .some((line) => ORIGIN_LINE.exec(line.trim())?.[1]?.toLowerCase() === parent);
  return named ? { repo, issue } : undefined;
}

/**
 * Open `scope` or `request` Issues whose `Origin:` lines lead, through as many Issues as the
 * bounds allow, to an earlier nibfin-e2e request with exactly this title in any state
 * (Proposal R8.20). The walk reads each Issue's cross-reference timeline events, so it does not
 * depend on search. Closed Issues on a chain are walked through, since a closed duplicate can
 * lead to an open Issue. Any read error ends the lookup and names the Issue and the call.
 */
async function coveringIssues(ctx: FilingContext, title: string): Promise<CoverLookup> {
  let roots: RequestIssue[];
  try {
    roots = (await earlierRequests(ctx)).get(title) ?? [];
  } catch (error) {
    return { unreadable: `earlier requests: ${errorText(error)}` };
  }
  interface Node {
    repo: string;
    number: number;
    root: RequestIssue;
    chain: string[];
  }
  const queue: Node[] = roots.map((root) => ({
    repo: E2E_REPO,
    number: root.number,
    root,
    chain: [issueRef(E2E_REPO, root.number)],
  }));
  const visited = new Set(queue.map((n) => issueUrl(n.repo, n.number)));
  const covers: Cover[] = [];
  let bounded: string | undefined;
  let reads = 0;
  for (let node = queue.shift(); node; node = queue.shift()) {
    if (node.chain.length > MAX_ORIGIN_HOPS) {
      bounded ??= `Origin chains were not followed past ${MAX_ORIGIN_HOPS} links`;
      continue;
    }
    if (reads >= MAX_TIMELINE_READS) {
      bounded = `the lookup stopped after ${MAX_TIMELINE_READS} timeline reads`;
      break;
    }
    reads++;
    let events: TimelineEvent[];
    try {
      events = await ctx.gh.list<TimelineEvent>(`/repos/${node.repo}/issues/${node.number}/timeline`);
    } catch (error) {
      return { unreadable: `${issueRef(node.repo, node.number)}: ${errorText(error)}` };
    }
    const parent = issueUrl(node.repo, node.number);
    for (const event of events) {
      const child = originChild(event, parent);
      if (!child) continue;
      const url = issueUrl(child.repo, child.issue.number);
      if (visited.has(url)) continue;
      visited.add(url);
      const next = {
        repo: child.repo,
        number: child.issue.number,
        root: node.root,
        chain: [...node.chain, issueRef(child.repo, child.issue.number)],
      };
      if (child.issue.state === 'open' && labelNames(child.issue).some((l) => COVER_LABELS.includes(l))) {
        covers.push({ repo: child.repo, issue: child.issue, root: node.root, chain: next.chain });
      }
      queue.push(next);
    }
  }
  const rank = (c: Cover) => (c.repo.toLowerCase() === E2E_REPO ? 0 : 1);
  covers.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) ||
      a.issue.number - b.issue.number,
  );
  return { covers, ...(bounded ? { bounded } : {}) };
}

const coverName = (cover: Cover, issue = cover.issue) => {
  const labels = labelNames(issue).filter((l) => COVER_LABELS.includes(l));
  return `${issueRef(cover.repo, issue.number)}${labels.length ? ` (${labels.join(', ')})` : ''}`;
};

const chainText = (cover: Cover) =>
  `whose Origin chain (${cover.chain.join(' → ')}) leads to the earlier request #${cover.root.number}`;

/** What a covering Issue's read-back found wrong; empty when it is still an open `scope` or `request` Issue. */
function coverProblems(issue: RequestIssue): string[] {
  const problems: string[] = [];
  if (issue.state !== 'open') problems.push(`state is ${issue.state}`);
  if (!labelNames(issue).some((l) => COVER_LABELS.includes(l))) problems.push(`label scope or request is missing`);
  return problems;
}

/** This run's leg markers in a covering Issue's comments since the run started. */
async function coverLegsMarked(ctx: FilingContext, cover: Cover): Promise<{ legs: Set<string>; ours: string[] }> {
  const comments = await ctx.gh.list<{ body?: string | null }>(
    `/repos/${cover.repo}/issues/${cover.issue.number}/comments?since=${encodeURIComponent(ctx.since)}`,
  );
  const marker = runMarker(ctx.runId);
  const ours = comments.map((c) => c.body ?? '').filter((t) => t.includes(marker));
  return { ours, legs: new Set(ours.flatMap((t) => [...t.matchAll(legPattern(ctx.runId))].map((m) => m[1] as string))) };
}

/**
 * Comments the legs of `missing` that no covering Issue carries yet on the first covering
 * Issue, then reads it back. Returns the decision, or the legs to file as a new request and why:
 * when a read or the comment write fails, or the Issue was closed meanwhile, so that no failure
 * is dropped.
 */
async function coverLegs(
  ctx: FilingContext,
  subject: Subject,
  legs: NonNullable<Subject['legs']>,
  missing: readonly string[],
  covers: Cover[],
  before: string,
): Promise<{ filed: Filed } | { file: string[]; why: string }> {
  const marked: { cover: Cover; legs: Set<string> }[] = [];
  for (const cover of covers) {
    try {
      marked.push({ cover, legs: (await coverLegsMarked(ctx, cover)).legs });
    } catch (error) {
      return {
        file: [...missing],
        why: `the comments of covering ${issueRef(cover.repo, cover.issue.number)} could not be read (${errorText(error)}); `,
      };
    }
  }
  const stillMissing = missing.filter((p) => !marked.some((m) => m.legs.has(p)));
  const failed = (cover: Cover, issue: RequestIssue, decision: string, problems: string[]): Filed => ({
    title: subject.title,
    decision: 'failed',
    number: issue.number,
    url: issue.html_url,
    reason: `read-back of covering ${issueRef(cover.repo, issue.number)} after "${decision}": ${problems.join('; ')}`,
  });

  if (!stillMissing.length) {
    const cover = (marked.find((m) => missing.some((p) => m.legs.has(p))) ?? marked[0])?.cover as Cover;
    const issue = await readIssue(ctx, cover.issue.number, cover.repo);
    const problems = coverProblems(issue).filter((p) => !p.startsWith('state is'));
    if (problems.length) return { filed: failed(cover, issue, 'already commented', problems) };
    const closed = issue.state === 'open' ? '' : `, which is closed`;
    return {
      filed: {
        title: subject.title,
        decision: 'already commented',
        number: issue.number,
        url: issue.html_url,
        reason: `${before}this run commented ${missing.join(', ')} on ${coverName(cover, issue)}${closed}, ${chainText(cover)}`,
      },
    };
  }

  const cover = covers[0] as Cover;
  const intro = coverIntro(cover.root.html_url, cover.chain, subject.title);
  try {
    await ctx.gh.rest('POST', `/repos/${cover.repo}/issues/${cover.issue.number}/comments`, {
      body: withMarker(ctx, intro + legs.render(stillMissing), stillMissing),
    });
  } catch (error) {
    return {
      file: stillMissing,
      why: `commenting on covering ${coverName(cover)} failed (${errorText(error)}); `,
    };
  }
  const issue = await readIssue(ctx, cover.issue.number, cover.repo);
  const problems = coverProblems(issue);
  if (issue.state !== 'open') {
    return { file: stillMissing, why: `covering ${issueRef(cover.repo, issue.number)} was closed while this run commented; ` };
  }
  const written = await coverLegsMarked(ctx, cover);
  const absent = stillMissing.filter((p) => !written.legs.has(p));
  if (!written.ours.length) problems.push('no comment carries the run marker');
  if (absent.length) problems.push(`no comment carries the leg marker of ${absent.join(', ')}`);
  if (problems.length) return { filed: failed(cover, issue, 'commented', problems) };
  return {
    filed: {
      title: subject.title,
      decision: 'commented',
      number: issue.number,
      url: issue.html_url,
      reason: `${before}commented on ${coverName(cover, issue)}, ${chainText(cover)}, for ${stillMissing.join(', ')}`,
    },
  };
}

/**
 * Where `fileLegs` would file a new request: for a `Scenario failed` subject, first looks for a
 * covering Issue and comments there instead (Proposal R8.20). Without one, or when the lookup or
 * the comment cannot be completed, files the request as before and says why in the reason.
 */
async function fileOrCover(
  ctx: FilingContext,
  subject: Subject,
  legs: NonNullable<Subject['legs']>,
  missing: readonly string[],
  before: string,
): Promise<Filed> {
  let file = [...missing];
  let why = '';
  if (subject.title.startsWith(SCENARIO_FAILED)) {
    const lookup = await coveringIssues(ctx, subject.title);
    if ('unreadable' in lookup) {
      why = `the Origin chain could not be read (${lookup.unreadable}); `;
    } else {
      const bounded = lookup.bounded ? `${lookup.bounded}; ` : '';
      if (lookup.covers.length) {
        const done = await coverLegs(ctx, subject, legs, missing, lookup.covers, `${before}${bounded}`);
        if ('filed' in done) return done.filed;
        file = done.file;
        why = `${bounded}${done.why}`;
      } else {
        why = bounded;
      }
    }
  }
  const created = await create(ctx, subject.title, legs.render(file), file);
  return result(created, subject, ctx.owner, 'created', `${before}${why}filed ${file.join(', ')}`);
}

/** Files only the legs of `subject` that no Issue of this run with its title carries yet. */
async function fileLegs(ctx: FilingContext, subject: Subject, legs: NonNullable<Subject['legs']>): Promise<Filed> {
  const own = ctx.runIssues.get(subject.title) ?? [];
  const marked = new Set(own.flatMap((r) => [...r.legs]));
  const missing = legs.platforms.filter((p) => !marked.has(p));
  if (!missing.length) {
    const target = own.find((r) => r.issue.state === 'open') ?? own[0];
    if (target) return alreadyFiled(ctx, subject, target.issue.number, `every leg (${legs.platforms.join(', ')})`);
  }
  const text = legs.render(missing);
  const open = ctx.open.get(subject.title);
  if (open) {
    await ctx.gh.rest('POST', `/repos/${E2E_REPO}/issues/${open.number}/comments`, {
      body: withMarker(ctx, text, missing),
    });
    const issue = await readIssue(ctx, open.number);
    if (issue.state === 'open')
      return result(
        issue,
        subject,
        ctx.owner,
        'commented',
        `reused open request #${open.number} for ${missing.join(', ')}`,
      );
    ctx.open.delete(subject.title);
    return fileOrCover(ctx, subject, legs, missing, `#${open.number} was closed while this run commented; `);
  }
  const before = own.length ? `this run's #${own.map((r) => r.issue.number).join(', #')} is closed; ` : '';
  return fileOrCover(ctx, subject, legs, missing, `${before}no open request with this title; `);
}

/**
 * Files one subject: reuses the open `request` with the same title by commenting once per
 * run, otherwise creates it with the label and the Owner as assignee in one call, then
 * reads it back. Safe to redo: a re-run attempt of the same run recognizes its marker, and an
 * Issue this run already filed under the title stays the filing even after it was closed.
 * A subject with `legs` is filed per leg (see `fileLegs`).
 */
export async function fileSubject(ctx: FilingContext, subject: Subject): Promise<Filed> {
  try {
    if (subject.legs) return await fileLegs(ctx, subject, subject.legs);
    const open = ctx.open.get(subject.title);
    if (open && (open.body ?? '').includes(runMarker(ctx.runId))) {
      return result(
        await readIssue(ctx, open.number),
        subject,
        ctx.owner,
        'already filed',
        `this run filed #${open.number}`,
      );
    }
    const closed = (ctx.runIssues.get(subject.title) ?? []).find((r) => r.issue.state !== 'open');
    if (closed) return await alreadyFiled(ctx, subject, closed.issue.number, 'this subject');
    if (open) {
      const done = await commentOnce(ctx, open, subject.comment ?? subject.body);
      if (done.issue.state === 'open') {
        return result(done.issue, subject, ctx.owner, done.decision, `reused open request #${open.number}`);
      }
      ctx.open.delete(subject.title);
      const issue = await create(ctx, subject.title, subject.body);
      return result(
        issue,
        subject,
        ctx.owner,
        'created',
        `#${open.number} was closed while this run commented; filed a new request`,
      );
    }
    const issue = await create(ctx, subject.title, subject.body);
    return result(issue, subject, ctx.owner, 'created', 'no open request with this title');
  } catch (error) {
    return { title: subject.title, decision: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
