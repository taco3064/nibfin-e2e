// The manual Issue fixtures of mcp-status (Proposal R14.38). None has a label, so no Job starts:
// one that open Issues wait for, one with the three sections of a manual Issue and an open and a
// closed blocker, and the closed blocker, so that the counts show closed Issues are left out.
import { throwIfAborted } from '../../src/abort.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { RunContext } from '../../src/types.ts';
import type { Issue } from '../lib/analysis.ts';
import { message } from '../lib/check.ts';
import { close } from '../lib/fixture.ts';
import type { Kit as IssueKit } from '../lib/issue-kit.ts';
import type { Kit } from '../lib/kit.ts';
import { remoteReads } from '../lib/waits.ts';
import type { FixtureRef, ManualExpected } from './manual-issues-checks.ts';

const BODY = 'A manual Issue fixture of the release gate. It asks for no work.';
const SECTIONS_BODY = [
  BODY,
  '## What to do',
  'Nothing.',
  '## Why a person',
  'It is a fixture.',
  '## When done',
  'The gate closes it.',
].join('\n\n');

export interface ManualFixtures {
  /** Open Issues wait for it. */
  a?: Issue;
  /** Has the three sections and the blockers `a` and `c`. */
  b?: Issue;
  /** A blocker of `b` and the `deliver` fixture, blocked by `a`, then closed. */
  c?: Issue;
  notReached: string[];
}

/**
 * Files the fixtures and makes their native Blocked by edges, adding two to the `deliver` fixture.
 * A step that fails is reported as not reached and the others still run; what GitHub reads after
 * the view decides which fixtures are then judged.
 */
export async function fileManualFixtures(
  ctx: RunContext,
  kit: IssueKit,
  base: Kit,
  repo: string,
  owner: string,
  deliver: number | undefined,
): Promise<ManualFixtures> {
  const out: ManualFixtures = { notReached: [] };
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      throwIfAborted(ctx.signal);
      out.notReached.push(`${what}: ${message(error)}`);
    }
  };
  for (const [key, title, body] of [
    ['a', 'manual fixture blocking', BODY],
    ['b', 'manual fixture sections', SECTIONS_BODY],
    ['c', 'manual fixture closed blocker', BODY],
  ] as const)
    await step(`the ${title} was not filed`, async () => {
      const issue = await kit.file(repo, { scenario: 'mcp-status', title, body, assignees: [owner] });
      ctx.defer(() => close(base, repo, issue.number));
      out[key] = issue;
    });

  const { a, b, c } = out;
  const edges: [number | undefined, (Issue | undefined)[]][] = [
    [b?.number, [a, c]],
    [c?.number, [a]],
    [deliver, [a, c]],
  ];
  for (const [blocked, blockers] of edges) {
    if (blocked === undefined) continue;
    await step(`the blockers of ${repo}#${blocked} were not set up`, async () => {
      const path = `/repos/${repo}/issues/${blocked}/dependencies/blocked_by`;
      const given = blockers.filter((x) => x !== undefined);
      for (const x of given) await ctx.github.rest('POST', path, { issue_id: x.id });
      const have = await ctx.github.list<{ id: number }>(path);
      const missing = given.filter((x) => !have.some((h) => h.id === x.id));
      if (missing.length) throw new Error(`it reads back without Blocked by ${missing.map((x) => `#${x.number}`).join(', ')}`);
    });
  }
  if (c) await step(`the closed blocker ${repo}#${c.number} was not closed`, () => close(base, repo, c.number));
  return out;
}

/** The fixtures that `view_person` must list, with the counts they are set up to have. */
const EXPECTED = {
  a: { key: 'blocking', openBlockers: 0, blocking: 2, ready: true },
  b: { key: 'sections', openBlockers: 1, blocking: 0, ready: false },
} as const;

/**
 * Waits until GitHub's own search, which the person view lists manual Issues from and which can lag
 * behind a new Issue or edge, returns the fixtures; only its advanced search knows `is:blocking`.
 * Returns the numbers found, and why a fixture's listing is not reached.
 */
export async function awaitSearch(
  base: Kit,
  github: GitHub,
  repo: string,
  owner: string,
  fixtures: ManualFixtures,
  waitMs: number,
  readMs: number,
): Promise<{ found: Set<number>; notReached: string[] }> {
  const wanted = [fixtures.a, fixtures.b].filter((x) => x !== undefined);
  const found = new Set<number>();
  if (!wanted.length) return { found, notReached: [] };
  const q = `repo:${repo} is:issue is:open assignee:${owner} (is:blocking OR "Why a person" in:body)`;
  let why = `GitHub's search did not return it within ${waitMs / 60_000} min`;
  try {
    await remoteReads(
      base,
      waitMs,
      readMs,
      () => github.list<{ number: number }>(`/search/issues?advanced_search=true&q=${encodeURIComponent(q)}`, 'items'),
      (items) => {
        // The search can also return other Issues, which the person view need not list.
        for (const x of wanted) if (items.some((i) => i.number === x.number)) found.add(x.number);
        return wanted.every((x) => found.has(x.number));
      },
    );
  } catch (error) {
    throwIfAborted(base.signal);
    why = `GitHub's search failed: ${message(error)}`;
  }
  const notReached = wanted
    .filter((x) => !found.has(x.number))
    .map((x) => `the listing of the manual fixture ${repo}#${x.number} was not checked: ${why}`);
  return { found, notReached };
}

export interface ManualState {
  expected: ManualExpected[];
  /** The fixtures that must not be listed. */
  absent: FixtureRef[];
  /** The open blocker of the `deliver` fixture, when it still has that one and the closed one. */
  openBlocker?: number;
  notReached: string[];
}

/**
 * Reads the fixtures from GitHub after the view. One whose state, labels or open counts are no longer
 * as set up is not judged. `others` are unchanged fixtures that are no manual Issue.
 */
export async function readManualState(
  ctx: RunContext,
  repo: string,
  fixtures: ManualFixtures,
  searched: ReadonlySet<number>,
  others: readonly FixtureRef[],
): Promise<ManualState> {
  const out: ManualState = { expected: [], absent: [...others], notReached: [] };
  // Still open, the closed blocker would be a manual Issue itself, as open Issues wait for it.
  if (fixtures.c) {
    const { number } = fixtures.c;
    const name = `the closed blocker fixture ${repo}#${number}`;
    try {
      const { data } = await ctx.github.rest<Issue>('GET', `/repos/${repo}/issues/${number}`);
      if (data.state === 'closed') out.absent.push({ key: 'closed blocker', repo, number });
      else out.notReached.push(`${name} is not as set up: ${data.state}`);
    } catch (error) {
      throwIfAborted(ctx.signal);
      out.notReached.push(`${name} was not read from GitHub: ${message(error)}`);
    }
  }
  const edges = (n: number, kind: 'blocked_by' | 'blocking') =>
    ctx.github.list<{ number: number; state: string }>(`/repos/${repo}/issues/${n}/dependencies/${kind}`);
  const open = (list: { state: string }[]) => list.filter((i) => i.state === 'open').length;

  for (const [at, want] of Object.entries(EXPECTED) as ['a' | 'b', (typeof EXPECTED)['a' | 'b']][]) {
    const filed = fixtures[at];
    if (!filed) continue;
    const name = `the ${want.key} fixture ${repo}#${filed.number}`;
    try {
      const { data } = await ctx.github.rest<Issue>('GET', `/repos/${repo}/issues/${filed.number}`);
      const blockers = open(await edges(filed.number, 'blocked_by'));
      const blocking = open(await edges(filed.number, 'blocking'));
      if (data.state !== 'open' || data.labels.length || blockers !== want.openBlockers || blocking !== want.blocking) {
        out.notReached.push(
          `${name} is not as set up: ${data.state}, labels [${data.labels.map((l) => l.name).join(', ')}], ` +
            `${blockers} open blocker(s), ${blocking} open Issue(s) waiting`,
        );
        continue;
      }
      out.expected.push({
        ...want,
        repo,
        number: filed.number,
        title: data.title,
        url: data.html_url,
        searched: searched.has(filed.number),
      });
    } catch (error) {
      throwIfAborted(ctx.signal);
      out.notReached.push(`${name} was not read from GitHub: ${message(error)}`);
    }
  }

  const deliver = others.find((f) => f.key === 'deliver');
  const { a, c } = fixtures;
  if (deliver && a && c) {
    try {
      const have = (await edges(deliver.number, 'blocked_by')).map((i) => `${i.number} ${i.state}`).sort();
      if (have.join() === [`${a.number} open`, `${c.number} closed`].sort().join()) out.openBlocker = a.number;
      else out.notReached.push(`the blockers of the deliver fixture are not as set up: [${have.join(', ')}]`);
    } catch (error) {
      throwIfAborted(ctx.signal);
      out.notReached.push(`the blockers of the deliver fixture were not read from GitHub: ${message(error)}`);
    }
  }
  return out;
}
