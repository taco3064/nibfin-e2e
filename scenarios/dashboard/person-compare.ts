// Proposal R9.14: the sandbox Issues the person view draws, compared with what GitHub's search returns
// for it. The view lists from the search index, which lags behind the Issues, so a difference counts
// against the product only when the same Issue shows it in every one of a few separately refreshed reads.
import type { Page } from 'playwright-core';
import { message } from '../lib/check.ts';
import { inPersonView } from '../lib/person-set.ts';
import type { Issue } from './github.ts';
import { inPage } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

/** How many times the view is read at most, the first read included. */
const VIEW_READS = 3;
const REREAD_WAIT_MS = 15_000;
/** How long the Refresh button may take to become clickable, and again to end its read. */
const REFRESH_WAIT_MS = 90_000;
const REFRESH_POLL_MS = 500;
// "Refreshing…" is the same button while its read runs.
const REFRESH_BUTTON = /^refresh(ing)?\b/i;

/** The page's notes about its own list, each found by the wording it starts with. */
const NOTES = [
  { start: '^Issue search failed', says: 'the Issue search failed' },
  { start: '^Status could not be read', says: 'the status could not be read' },
  { start: '^Refresh failed', says: 'the refresh failed' },
  { start: '^Reading your Issues', says: 'the Issues are still being read' },
  { start: '^GitHub[\'’]s search returns at most 1,000 Issues', says: 'the list is truncated', truncated: true },
];

const ISSUE_LINKS = 'a[href^="https://github.com/"][href*="/issues/"]';

/** One read of the drawn list. */
export interface DrawnList {
  listed: Issue[];
  /** Why the list cannot be relied on at all. */
  unreliable: string[];
  /** Why an Issue absent from it may only have been cut off. */
  truncated: string[];
}

interface PageState {
  links: string;
  notes: string[];
}

async function pageState(page: Page, sandboxes: readonly string[]): Promise<PageState> {
  const hrefs = await page
    .locator(ISSUE_LINKS)
    .evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? ''));
  const inSandbox = hrefs.filter((h) =>
    sandboxes.some((r) => h.toLowerCase().startsWith(`https://github.com/${r.toLowerCase()}/issues/`)),
  );
  const notes = await page.locator('body *').evaluateAll(
    inPage((els, starts: string[], read) => {
      const found = new Set<number>();
      for (const e of els as ReadElement[]) {
        // An Issue's title is not the page's note, whatever it says.
        if (!read.ownText(e) || !read.shown(e) || e.closest('a[href*="/issues/"]')) continue;
        const text = read.text(e);
        starts.forEach((s, i) => {
          if (new RegExp(s).test(text)) found.add(i);
        });
      }
      return [...found].sort().map(String);
    }),
    NOTES.map((n) => n.start),
  );
  return { links: [...new Set(inSandbox)].sort().join(' '), notes };
}

/**
 * Reads the drawn list with `rendered`, between two reads of the page's sandbox Issue links and
 * notes, so a list that was redrawn meanwhile is not taken for one list.
 */
export async function readDrawnList(
  page: Page,
  sandboxes: readonly string[],
  rendered: () => Promise<Issue[]>,
): Promise<DrawnList> {
  const before = await pageState(page, sandboxes);
  const listed = await rendered();
  const after = await pageState(page, sandboxes);
  const notes = NOTES.filter((_, i) => [...before.notes, ...after.notes].includes(String(i)));
  const unreliable = notes.filter((n) => !n.truncated).map((n) => `the page says that ${n.says}`);
  if (before.links !== after.links || before.notes.join() !== after.notes.join())
    unreliable.push('the list changed while it was read');
  return { listed, unreliable, truncated: notes.filter((n) => n.truncated).map((n) => `the page says that ${n.says}`) };
}

/** Clicks the page's Refresh button and waits for its read to end; returns why that did not happen. */
export async function refreshList(page: Page, waitMs: number = REFRESH_WAIT_MS): Promise<string | undefined> {
  const button = page.getByRole('button', { name: REFRESH_BUTTON }).filter({ visible: true }).first();
  try {
    // The click itself waits until the button is enabled.
    await button.click({ timeout: waitMs });
  } catch {
    return `the Refresh button could not be clicked within ${waitMs / 1000} s`;
  }
  const end = Date.now() + waitMs;
  while (!(await button.isEnabled({ timeout: REFRESH_POLL_MS }).catch(() => false))) {
    if (Date.now() >= end) return `the refresh did not end within ${waitMs / 1000} s`;
    // Spaces out the reads of the button's state.
    await new Promise((r) => setTimeout(r, REFRESH_POLL_MS));
  }
  return undefined;
}

export interface CompareDeps {
  sandboxes: readonly string[];
  /** What the search returned before the first read. */
  searched: Issue[];
  search(): Promise<Issue[]>;
  read(): Promise<DrawnList>;
  issue(repo: string, number: number): Promise<Issue>;
  /** Returns why the refresh did not happen. */
  refresh(): Promise<string | undefined>;
  wait(ms: number): Promise<unknown>;
}

interface Difference {
  issue: string;
  side: 'missing' | 'extra';
  /** What the searches around the read returned for the Issue. */
  searches: string;
  /** Why this read cannot prove a fault; absent for a suspect difference. */
  unjudged?: string;
}

interface Compared {
  listed: Issue[];
  differences: Difference[];
  /** Why the read as a whole could not be compared. */
  unread: string[];
}

type Searched = Issue[] | { error: string };

const keyOf = (i: Pick<Issue, 'repo' | 'number'>) => `${i.repo.toLowerCase()}#${i.number}`;

const belongs = (i: Issue) => i.state === 'open' && inPersonView(i.labels);

const returned = (before: boolean | undefined, after: boolean | undefined) => {
  const say = (v: boolean | undefined) => (v === undefined ? 'failed' : v ? 'returned it' : 'did not return it');
  return `the search before the read ${say(before)}, the one after it ${say(after)}`;
};

async function compareRead(
  deps: CompareDeps,
  before: Searched,
  drawn: DrawnList,
  after: Searched,
  refreshProblem: string | undefined,
): Promise<Compared> {
  const inSandbox = (i: Issue) => deps.sandboxes.some((r) => r.toLowerCase() === i.repo.toLowerCase());
  const found = (s: Searched) => ('error' in s ? undefined : new Map(s.filter(inSandbox).map((i) => [keyOf(i), i])));
  const first = found(before);
  const last = found(after);
  const listed = new Map(drawn.listed.filter(inSandbox).map((i) => [keyOf(i), i]));
  const unread = [before, after].flatMap((s) => ('error' in s ? [`the Issue search failed: ${s.error}`] : []));
  const unreliable = [...drawn.unreliable, ...(refreshProblem === undefined ? [] : [refreshProblem])];
  const differences: Difference[] = [];
  const add = (i: Issue, side: Difference['side'], unjudged: string[]) =>
    differences.push({
      issue: `${i.repo}#${i.number}`,
      side,
      searches: returned(first?.has(keyOf(i)), last?.has(keyOf(i))),
      ...(unjudged.length ? { unjudged: unjudged.join(', ') } : {}),
    });

  for (const [key, i] of new Map([...(first ?? []), ...(last ?? [])])) {
    if (listed.has(key) || !belongs(await deps.issue(i.repo, i.number))) continue;
    const both = first?.has(key) && last?.has(key);
    add(i, 'missing', [
      ...(both ? [] : ['only one of the searches returned it']),
      ...unreliable,
      ...drawn.truncated,
    ]);
  }
  for (const [key, i] of listed) {
    if (belongs(i) || first?.has(key) || last?.has(key)) continue;
    add(i, 'extra', [...unread, ...unreliable]);
  }
  return { listed: drawn.listed, differences, unread };
}

const SIDES = {
  missing: 'missing from the view, although it is open with scope or request',
  extra: 'listed in the view, although it is closed or has neither label',
};

/**
 * Compares the drawn sandbox Issues with the search and returns the list of the last read. A
 * difference that is gone at a later read is no failure. After the last read, a difference proven
 * in every read fails R9.14; any other one left, proven or not, is a precondition not reached.
 */
export async function comparePersonView(deps: CompareDeps): Promise<Issue[]> {
  const search = () => deps.search().catch((error: unknown): Searched => ({ error: message(error) }));
  const reads: Compared[] = [];
  let before: Searched = deps.searched;
  let refreshProblem: string | undefined;
  for (;;) {
    const drawn = await deps.read();
    const compared = await compareRead(deps, before, drawn, await search(), refreshProblem);
    reads.push(compared);
    if (!compared.differences.length && !compared.unread.length) return compared.listed;
    if (reads.length === VIEW_READS) break;
    await deps.wait(REREAD_WAIT_MS);
    before = await search();
    refreshProblem = await deps.refresh();
  }

  const last = reads[reads.length - 1] as Compared;
  const proven = (d: Difference) =>
    reads.every((r) => r.differences.some((o) => o.issue === d.issue && o.side === d.side && o.unjudged === undefined));
  const text = (d: Difference) => `${d.issue} ${SIDES[d.side]}`;
  const faults = last.differences.filter(proven).map((d) => `${text(d)}, in all ${VIEW_READS} reads (${d.searches})`);
  const notReached = [
    ...last.differences
      .filter((d) => !proven(d))
      .map(
        (d) =>
          `${text(d)}, at read ${VIEW_READS} of ${VIEW_READS} (${d.searches}); not judged: ${d.unjudged ?? 'not proven in every read'}`,
      ),
    ...last.unread.map((why) => `read ${VIEW_READS} of ${VIEW_READS} of the person view was not compared: ${why}`),
  ];
  const skipped = notReached.length ? `precondition not reached: ${notReached.join('; ')}` : '';
  if (!faults.length) throw new Error(skipped);
  throw new Error(
    `R9.14: expected the person view to hold the open sandbox Issues with scope or request assigned to the user; ` +
      `observed ${faults.join('; ')}${skipped ? `; ${skipped}` : ''}`,
  );
}
