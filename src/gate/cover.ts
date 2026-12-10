import { E2E_REPO, REQUEST_LABEL } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import { COVER_LABELS, ORIGIN_LINE } from './file.ts';

/**
 * The covering lookup (Proposal R8.20): finds an open `scope` or `request` Issue whose `Origin:`
 * lines lead to an earlier request with the same title, to be commented on instead of filing
 * again. It only reads.
 */

/** How many `Origin:` links one lookup follows from an earlier request. */
export const MAX_ORIGIN_HOPS = 4;
/** How many timelines one lookup reads at most. */
export const MAX_TIMELINE_READS = 40;

const FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

interface ListedIssue {
  number: number;
  title?: string;
  state?: string;
  body?: string | null;
  html_url?: string;
  labels?: (string | { name?: string })[];
  pull_request?: unknown;
}

interface TimelineEvent {
  event?: string;
  source?: {
    type?: string;
    issue?: ListedIssue & { repository?: { full_name?: string; private?: boolean; owner?: { login?: string } } };
  };
}

export interface Cover {
  repo: string;
  number: number;
  /** The earlier request with the title the chain started from. */
  rootUrl: string;
  /** Every Issue on the chain as `owner/repo#number`, from the earlier request to the cover. */
  chain: string[];
}

export type CoverLookup = { cover?: Cover; bounded?: string } | { unreadable: string };

/** What the lookups of one report share: the `request` Issues, read on first use. */
export interface CoverShared {
  requests?: Promise<ListedIssue[]>;
}

const ownerOf = (repo: string) => (repo.split('/')[0] as string).toLowerCase();
const issueUrl = (repo: string, number: number) => `https://github.com/${repo}/issues/${number}`.toLowerCase();
const issueRef = (repo: string, number: number) => `${repo}#${number}`;
const labelNames = (issue: ListedIssue) => (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? '')));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Issue a cross-reference event points at, when that Issue names `parent` on an `Origin:`
 * line of its own and lies in a public repository of `owner` (lower case). Issue bodies are
 * untrusted: the Origin URL is only compared, and the repository name is validated before it
 * becomes part of a request path, a comment target or a request's text.
 */
function originChild(event: TimelineEvent, parent: string, owner: string): { repo: string; issue: ListedIssue } | undefined {
  const issue = event.source?.issue;
  if (event.event !== 'cross-referenced' || event.source?.type !== 'issue' || !issue || issue.pull_request) return;
  const repository = issue.repository;
  const repo = repository?.full_name ?? '';
  if (repository?.private !== false || (repository.owner?.login ?? '').toLowerCase() !== owner) return;
  // A `.` or `..` part would change the API path it goes into.
  if (!FULL_NAME.test(repo) || repo.split('/').some((part) => part === '.' || part === '..')) return;
  if (!Number.isSafeInteger(issue.number) || issue.number <= 0) return;
  const named = (issue.body ?? '')
    .split('\n')
    .some((line) => ORIGIN_LINE.exec(line.trim())?.[1]?.toLowerCase() === parent);
  return named ? { repo, issue } : undefined;
}

/**
 * The open Issue to comment on for a failure titled `title`. There is none while a request with
 * that title is still open, since Nibfin Plus reuses it. Otherwise the walk starts at the earlier
 * requests of this repository with exactly that title, newest first, and reads each Issue's
 * cross-reference timeline, so it does not depend on search. Closed Issues on a chain are walked
 * through, since a closed duplicate can lead to an open Issue. Of several covers, one in this
 * repository wins, then the lowest repository name and number. Any read error ends the lookup and
 * names the Issue and the call.
 */
export async function coveringIssue(gh: GitHub, title: string, shared: CoverShared): Promise<CoverLookup> {
  let roots: ListedIssue[];
  try {
    shared.requests ??= gh.list<ListedIssue>(`/repos/${E2E_REPO}/issues?state=all&labels=${REQUEST_LABEL}`);
    roots = (await shared.requests)
      .filter((i) => !i.pull_request && i.title === title)
      .sort((a, b) => b.number - a.number);
  } catch (error) {
    return { unreadable: `earlier requests: ${errorText(error)}` };
  }
  if (roots.some((i) => i.state === 'open')) return {};

  interface Node {
    repo: string;
    number: number;
    rootUrl: string;
    chain: string[];
  }
  const queue: Node[] = roots.map((root) => ({
    repo: E2E_REPO,
    number: root.number,
    rootUrl: root.html_url ?? `https://github.com/${E2E_REPO}/issues/${root.number}`,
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
      events = await gh.list<TimelineEvent>(`/repos/${node.repo}/issues/${node.number}/timeline`);
    } catch (error) {
      return { unreadable: `${issueRef(node.repo, node.number)}: ${errorText(error)}` };
    }
    const parent = issueUrl(node.repo, node.number);
    for (const event of events) {
      const child = originChild(event, parent, ownerOf(E2E_REPO));
      if (!child) continue;
      const url = issueUrl(child.repo, child.issue.number);
      if (visited.has(url)) continue;
      visited.add(url);
      const next: Node = {
        repo: child.repo,
        number: child.issue.number,
        rootUrl: node.rootUrl,
        chain: [...node.chain, issueRef(child.repo, child.issue.number)],
      };
      if (child.issue.state === 'open' && labelNames(child.issue).some((l) => COVER_LABELS.includes(l))) {
        covers.push(next);
      }
      queue.push(next);
    }
  }
  const rank = (c: Cover) => (c.repo.toLowerCase() === E2E_REPO.toLowerCase() ? 0 : 1);
  covers.sort(
    (a, b) => rank(a) - rank(b) || a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.number - b.number,
  );
  return { ...(covers[0] ? { cover: covers[0] } : {}), ...(bounded ? { bounded } : {}) };
}
