// Proposal R14.21 and R14.22: the data the MCP tool `view_hosts` returns, judged against three fixture
// Jobs of the execution sandbox that end in success, failure and `ISSUE_CLOSED` (R4.64). They run on the
// test-only `scripted` provider (R8.26). Only the data is judged, never the in-chat card (R8.15).
import { isDeepStrictEqual } from 'node:util';
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { closeWhileRunning, stoppedRecord } from '../dashboard/issue-closed.ts';
import type { StoppedRunHost } from '../dashboard/issue-closed.ts';
import { Check, message, outcomeOf, precondition, redact, withNote } from '../lib/check.ts';
import { addLabel, close } from '../lib/fixture.ts';
import { finishHold, slotProblem, startHold } from '../lib/hold.ts';
import { readHostStatus } from '../lib/host-status.ts';
import { kitFor } from '../lib/issue-kit.ts';
import type { Kit as IssueKit } from '../lib/issue-kit.ts';
import { describeJob, readFinishedJobs } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import { issueQueue } from '../lib/issue-queue.ts';
import { createMcpClient } from '../lib/mcp.ts';
import type { McpToolAnswer } from '../lib/mcp.ts';
import { runnerHostOf } from '../lib/runners.ts';
import { withScript } from '../lib/script.ts';
import { remoteWait } from '../lib/waits.ts';
import { hideOutput, hideRepos } from '../management/status-view-checks.ts';
import type { RepoNames } from '../management/status-view-checks.ts';
import {
  PAGE_SIZE,
  fixtureProblems,
  objects,
  pageProblems,
  recentProblems,
  recordFieldProblems,
  repoListedProblem,
  shapeProblems,
  summaryProblems,
  totalsProblems,
  walkProblems,
} from './hosts-checks.ts';
import type { Filters, FixtureAnswer, FixtureRef, RestIssue, ResultClass, RuleProblem } from './hosts-checks.ts';
import { failedResult } from './status-checks.ts';

const MIN = 60_000;
/** How long the failed fixture's scripted Shape may take to be recorded as failed. */
const FAILED_MS = 15 * MIN;
/** The delay of the success fixture's Shape; no other fixture uses this length, so its title is its own. */
const SUCCESS_SECONDS = 90;
/** How long the Worker may take to list the record of a job after its container ended. */
const RECORD_MS = 5 * MIN;
const QUIET_MS = 10 * MIN;
/** The wait after the fallback closed the failed fixture, for its running job to end. */
const FALLBACK_MS = 5 * MIN;
const READ_MS = 30_000;
/** How long the quiet state must hold, so a rerun not yet dispatched is not taken for the end. */
const QUIET_HOLD_MS = MIN;
/** How often the views are read, or a list's cursor walked, while the summary changes between the first and last call. */
const ATTEMPTS = 3;
/** The most record problems one rule lists, as every record of the installation is judged. */
const MAX_RECORD_PROBLEMS = 10;

const BODY = 'A hosts fixture of the release gate. It asks for no work.';
const FAILED_BODY = withScript(BODY, { 'shape-author': { fail: { code: 'AGENT_RUN_FAILED' } } });

type Json = Record<string, unknown>;

interface Fixture extends FixtureRef {
  /** The result of its record. */
  code: string;
}

/** The answers of one list: its first page and those read by following its cursor. */
interface Listing {
  key: string;
  call: string;
  filters: Filters;
  pages: Json[];
}

/** The answer's data, or why the tool gave none, quoted. */
function dataOf(a: McpToolAnswer): Json | string {
  if (a.error) return `returned the JSON-RPC error ${a.error.code}: ${redact(a.error.message).slice(0, 200)}`;
  if (a.isError) return `returned a refusal: ${redact(a.text).slice(0, 200)}`;
  return a.structuredContent ?? `returned no structuredContent: ${a.start}`;
}

/**
 * Waits until no job of the `filed` fixtures runs, is held or is listed by the Worker as queued or
 * running, and no new record of them appears, and all of that still so `QUIET_HOLD_MS` later. Work
 * of other Issues does not count; a job list that cannot rule out work of a fixture does. Returns
 * undefined then, or after `deadline` what was last seen, with the names `repos` hides masked.
 */
export async function quiet(
  ctx: RunContext,
  runner: Pick<StoppedRunHost, 'exec' | 'ghNibfin' | 'now' | 'sleep'>,
  kit: IssueKit,
  repos: RepoNames,
  filed: number[],
  since: number,
  deadline: number,
): Promise<string | undefined> {
  const repo = ctx.sandbox.execution;
  const end = runner.now() + deadline;
  let held: { at: number; records: number } | undefined;
  let last: string;
  for (;;) {
    throwIfAborted(ctx.signal);
    try {
      const s = await kit.obs.fresh();
      const jobs = s.jobs.filter((j) => j.repo === repo && filed.includes(j.issue));
      const records = (await readFinishedJobs(runner, [repo], since)).filter((j) => j.repo === repo && filed.includes(j.issue)).length;
      const busy = jobs.filter((j) => j.state !== 'done');
      const queue = issueQueue(s, filed.map((n) => ({ repo, n })), repos);
      last = `jobs: ${busy.map(describeJob).join(', ') || 'none running or held'}; ${queue.text}`;
      if (busy.length || queue.own.length || queue.unknown !== undefined) held = undefined;
      else if (held?.records !== records) held = { at: runner.now(), records };
      if (held && runner.now() - held.at >= QUIET_HOLD_MS) return undefined;
    } catch (error) {
      throwIfAborted(ctx.signal);
      held = undefined;
      last = message(error);
    }
    if (runner.now() >= end) return hideRepos(last, repos);
    await runner.sleep(READ_MS);
  }
}

export function mcpHosts(host: HostServices): Scenario {
  return {
    id: 'mcp-hosts',
    rules: ['R14.21', 'R14.22'],
    platforms: ['linux'],
    requires: ['nibfin'],
    limitMs: 50 * MIN,
    async run(ctx) {
      let token: string;
      try {
        token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
      } catch (error) {
        return precondition(message(error));
      }
      const client = createMcpClient({ fetch: host.fetch, workerUrl: STAGING_WORKER_URL, token, signal: ctx.signal });
      const c = new Check();

      // Before any write, so a Worker that refuses the token leaves the sandbox as it was.
      let names: string[];
      try {
        await client.initialize();
        names = (await client.listTools()).map((t) => t.name);
      } catch (error) {
        throwIfAborted(ctx.signal);
        return precondition(`the MCP session did not open (mcp-auth judges R14.27): ${message(error)}`);
      }
      if (!names.includes('view_hosts')) {
        c.fail('R14.22', `POST /mcp tools/list does not name view_hosts; it names ${names.join(', ') || 'no tool'}`);
        return c.outcome('');
      }

      const { execution: repo, peer } = ctx.sandbox;
      const owner = repo.split('/')[0] as string;
      // The Worker also knows the owner's other repositories, whose names must not reach a report.
      const repos: RepoNames = { owner, nameable: new Set([repo, peer].map((r) => r.toLowerCase())), seen: new Set() };
      const raw = runnerHostOf(ctx);
      const runner: StoppedRunHost = {
        ...raw,
        ghNibfin: async (args) => hideOutput(await raw.ghNibfin(args), repos),
        log: (m) => raw.log(hideRepos(m, repos)),
        secrets: () => ctx.secretValues(),
      };
      const kit = kitFor(ctx);
      const since = runner.now() - MIN;
      const notReached: string[] = [];
      const fixtures: Fixture[] = [];
      /** Every fixture Issue filed, judged or not. */
      const filed: number[] = [];
      let failedIssue: number | undefined;

      const attempt = async (what: string, body: () => Promise<void>) => {
        try {
          await body();
        } catch (error) {
          throwIfAborted(ctx.signal);
          notReached.push(`the ${what} fixture could not be set up: ${message(error)}`);
        }
      };
      const shapeRecord = (issue: number, deadline: number, holds: (j: IssueJob) => boolean) => {
        let last = 'no record of it was read';
        return remoteWait(runner, `the Worker's record of the Shape job of ${repo}#${issue}`, deadline, READ_MS / 2, async () => {
          try {
            const jobs = await readFinishedJobs(runner, [repo], since);
            return jobs.find((j) => j.repo === repo && j.issue === issue && j.stage === 'shape' && holds(j));
          } catch (error) {
            throwIfAborted(ctx.signal);
            last = message(error);
            return undefined;
          }
        }).catch((error: unknown) => {
          throwIfAborted(ctx.signal);
          throw new Error(`${message(error)}; last read: ${last}`, { cause: error });
        });
      };

      let slots: string | undefined;
      try {
        slots = slotProblem(await readHostStatus(runner.ghNibfin));
      } catch (error) {
        throwIfAborted(ctx.signal);
        slots = `the host status was not read: ${message(error)}`;
      }
      if (slots) notReached.push(`no fixture Job was run: ${slots}`);
      else {
        await attempt('failed', async () => {
          const issue = await kit.file(repo, {
            scenario: 'mcp-hosts',
            title: 'hosts fixture failed',
            body: FAILED_BODY,
            labels: ['scope'],
            assignees: [await ctx.ownerLogin()],
          });
          ctx.defer(() => close(runner, repo, issue.number));
          filed.push(issue.number);
          failedIssue = issue.number;
          try {
            const record = await shapeRecord(issue.number, FAILED_MS, (j) => failedResult(j.result));
            fixtures.push({ result: 'failed', repo, issue: issue.number, code: String(record.result) });
          } finally {
            // A paused Issue gets no repair stage, so no further automatic rerun is routed.
            await addLabel(runner, repo, issue.number, 'pause');
          }
        });
        await attempt('success', async () => {
          const hold = await startHold(runner, repo, SUCCESS_SECONDS);
          ctx.defer(() => close(runner, repo, hold.issue));
          filed.push(hold.issue);
          await finishHold(runner, hold);
          const record = await shapeRecord(hold.issue, RECORD_MS, (j) => j.id === undefined || j.id === hold.jobId);
          if (record.result !== 'success') throw new Error(`its Shape job was recorded as ${record.result ?? 'no result'}`);
          fixtures.push({ result: 'success', repo, issue: hold.issue, code: 'success' });
        });
        await attempt('ISSUE_CLOSED', async () => {
          const run = await closeWhileRunning(runner, repo, ctx.defer);
          filed.push(run.hold.issue);
          await stoppedRecord(runner, run);
          fixtures.push({ result: 'ISSUE_CLOSED', repo, issue: run.hold.issue, code: 'ISSUE_CLOSED' });
        });
      }

      const untilQuiet = (deadline: number) => quiet(ctx, runner, kit, repos, filed, since, deadline);
      let fallback: string | undefined;
      let closedByFallback = false;
      if (filed.length) {
        const busy = await untilQuiet(QUIET_MS);
        if (busy !== undefined) {
          const seen = `still seen then: ${redact(busy)}`;
          if (failedIssue === undefined) fallback = `the fixtures were not quiet after ${QUIET_MS / MIN} min; ${seen}`;
          else {
            try {
              await close(runner, repo, failedIssue);
              closedByFallback = true;
              fallback = `the fallback closed the failed fixture ${repo}#${failedIssue} after ${QUIET_MS / MIN} min; ${seen}`;
              const after = await untilQuiet(FALLBACK_MS);
              if (after !== undefined) fallback += `; still not quiet ${FALLBACK_MS / MIN} min after that: ${redact(after)}`;
            } catch (error) {
              throwIfAborted(ctx.signal);
              fallback = `the fallback could not close the failed fixture ${repo}#${failedIssue}: ${message(error)}; ${seen}`;
            }
          }
        }
      }

      const fail = (rule: string, call: string, problems: string[]) => {
        for (const p of problems) c.fail(rule, `${call}: ${p}`);
      };
      const recordProblems = new Map<string, RuleProblem & { call: string }>();
      let unread = false;
      /** Judges one page: its records' filters and order, and every record's Issue fields. */
      const judgePage = (call: string, filters: Filters, data: Json, first: boolean) => {
        fail('R14.22', call, pageProblems(data, filters, first));
        for (const r of [...objects(data.recent), ...objects(data.records)]) {
          if (r.issueStateError !== undefined) unread = true;
          for (const p of recordFieldProblems(r)) if (!recordProblems.has(p.problem)) recordProblems.set(p.problem, { ...p, call });
        }
      };
      const view = async (key: string, filters: Filters & { cursor?: string }) => {
        const args = { org: owner, ...filters };
        const call = `view_hosts ${JSON.stringify(args)}`;
        let data: Json | string;
        let thrown = false;
        try {
          data = dataOf(await client.callTool('view_hosts', args));
        } catch (error) {
          throwIfAborted(ctx.signal);
          thrown = true;
          data = message(error);
        }
        if (typeof data === 'string') {
          // A call that threw judged nothing; an answer without data is the product's.
          c.that(false, 'R14.22', `${call}: ${data}`, thrown);
          return undefined;
        }
        const shown = hideOutput({ stdout: JSON.stringify(data), stderr: '' }, repos).stdout;
        ctx.sample?.(`mcp-hosts-${key}`, call, shown);
        return { key, call, filters, pages: [data] };
      };

      const codes = new Map(fixtures.map((f) => [f.result, f.code]));
      const wanted: [string, Filters][] = [
        ['repo', { repo }],
        ['shape', { jobStage: 'shape' }],
        ['success', { result: 'success' }],
        ['failed', { result: 'failed' }],
        ['closed', { result: 'ISSUE_CLOSED' }],
        ...(codes.has('failed') ? [['code', { result: codes.get('failed') }] as [string, Filters]] : []),
        ...fixtures.map((f): [string, Filters] => [`fixture-${f.result}`, { repo, jobStage: 'shape', result: f.code }]),
      ];
      let listings = new Map<string, Listing>();
      let first: Listing | undefined;
      let again: Listing | undefined;
      let stable = false;
      for (let i = 0; i < ATTEMPTS && !stable; i++) {
        listings = new Map();
        first = await view('view', {});
        for (const [key, filters] of wanted) {
          const listing = await view(key, filters);
          if (listing) listings.set(key, listing);
        }
        again = await view('view-again', {});
        if (!first || !again) break;
        stable = isDeepStrictEqual(first.pages[0]?.summary, again.pages[0]?.summary);
      }

      const rest = new Map<Fixture, RestIssue>();
      for (const f of fixtures) {
        try {
          rest.set(f, (await ctx.github.rest<RestIssue>('GET', `/repos/${repo}/issues/${f.issue}`)).data);
        } catch (error) {
          throwIfAborted(ctx.signal);
          notReached.push(`the state of the ${f.result} fixture ${repo}#${f.issue} was not read from GitHub: ${message(error)}`);
        }
      }

      let cursorNote: string | undefined;
      let walkNote: string | undefined;
      if (first) {
        const head = first.pages[0] as Json;
        const all = [first, ...listings.values(), ...(again ? [again] : [])];
        const shape = shapeProblems(head);
        fail('R14.22', first.call, shape.problems);
        notReached.push(...shape.notReached);
        const listed = repoListedProblem(head, repo);
        if (listed) c.fail('R14.22', `${first.call}: ${listed}`);
        fail('R14.22', first.call, recentProblems(head));
        fail('R14.21', first.call, summaryProblems(head));
        for (const l of all) judgePage(l.call, l.filters, l.pages[0] as Json, true);
        if (stable) {
          for (const l of all.slice(1))
            if (!isDeepStrictEqual(l.pages[0]?.summary, head.summary))
              c.fail('R14.22', `${l.call}: has summary ${JSON.stringify(l.pages[0]?.summary)}, but unfiltered it is ${JSON.stringify(head.summary)}`);
          const totals: Partial<Record<'unfiltered' | ResultClass, unknown>> = { unfiltered: head.recordsTotal };
          for (const [key, result] of [['success', 'success'], ['failed', 'failed'], ['closed', 'ISSUE_CLOSED']] as const) {
            const l = listings.get(key);
            if (l) totals[result] = l.pages[0]?.recordsTotal;
          }
          fail('R14.21', 'view_hosts', totalsProblems(totals, head.summary));
        } else if (again)
          notReached.push(
            `that the summary ignores filters and matches the filtered totals was not checked: it changed during each of ` +
              `${ATTEMPTS} tries, last from ${JSON.stringify(head.summary)} to ${JSON.stringify(again.pages[0]?.summary)}`,
          );

        /** Reads further pages of a list until `found` holds or it ends; true when it ended. */
        const follow = async (l: Listing, found: () => boolean = () => false): Promise<boolean> => {
          const bound = Math.ceil(Number(l.pages[0]?.recordsTotal) / PAGE_SIZE) + 1;
          for (;;) {
            const next = l.pages.at(-1)?.next;
            if (typeof next !== 'string') return true;
            if (found() || !(l.pages.length < bound)) return false;
            const page = await view(`${l.key}-page`, { ...l.filters, cursor: next });
            if (!page) return false;
            judgePage(page.call, l.filters, page.pages[0] as Json, false);
            l.pages.push(page.pages[0] as Json);
          }
        };

        const paged = [first, listings.get('success'), ...listings.values()].find((l) => l?.pages[0]?.next !== undefined);
        if (paged) {
          // Other Jobs add records at any time, so the count is compared only on a walk the summary held still over.
          for (let i = 0; i < ATTEMPTS; i++) {
            if (i > 0) {
              const reread = await view(paged.key, paged.filters);
              if (!reread) break;
              judgePage(reread.call, paged.filters, reread.pages[0] as Json, true);
              paged.pages = reread.pages;
            }
            const before = paged.pages[0]?.summary;
            await follow(paged);
            const after = await view('view-after-walk', {});
            const changed = !after || !isDeepStrictEqual(after.pages[0]?.summary, before);
            const walk = walkProblems(paged.pages, changed);
            fail('R14.22', paged.call, walk.problems);
            if (after && changed && i === ATTEMPTS - 1)
              walkNote =
                `${paged.call}: the walked count was not compared with recordsTotal: the summary changed during each of ` +
                `${ATTEMPTS} walks, last from ${JSON.stringify(before)} to ${JSON.stringify(after.pages[0]?.summary)}`;
            // A walk with a problem is reported from the try that found it, so no later try hides it.
            if (walk.problems.length || !changed || !after) break;
          }
        } else {
          const largest = Math.max(0, ...all.map((l) => Number(l.pages[0]?.recordsTotal) || 0));
          cursorNote = `following a page cursor was not exercised: the largest matching total was ${largest} (≤ ${PAGE_SIZE})`;
        }

        const expected: Record<ResultClass, { listed: string[]; absent: string[] }> = {
          success: { listed: ['success', 'fixture-success'], absent: ['view', 'view-again'] },
          failed: { listed: ['view', 'failed', 'code', 'fixture-failed'], absent: [] },
          ISSUE_CLOSED: { listed: ['view', 'closed', 'fixture-ISSUE_CLOSED'], absent: ['failed'] },
        };
        for (const f of fixtures) {
          const issue = rest.get(f);
          if (!issue) continue;
          const answers: FixtureAnswer[] = [];
          const records = (l: Listing) => l.pages.flatMap((p) => objects(p.records));
          const has = (l: Listing) =>
            records(l).some((r) => r.issue === f.issue && String(r.repo).toLowerCase() === repo.toLowerCase() && r.result === f.code);
          for (const key of [...expected[f.result].listed, ...expected[f.result].absent]) {
            const l = key === 'view' ? first : key === 'view-again' ? again : listings.get(key);
            if (!l) continue;
            const wantsIt = expected[f.result].listed.includes(key);
            // The second unfiltered call is only there for its summary and first page.
            const whole = key === 'view-again' ? true : await follow(l, () => wantsIt && has(l));
            answers.push({ call: l.call, records: records(l), listed: wantsIt, whole });
          }
          const judged = fixtureProblems(answers, f, issue);
          notReached.push(...judged.notReached);
          // The state each fixture was left in; another one means someone else changed it during the run.
          const state = f.result === 'ISSUE_CLOSED' || (f.result === 'failed' && closedByFallback) ? 'closed' : 'open';
          const changed = issue.state !== state || (f.result === 'ISSUE_CLOSED' && issue.state_reason !== 'not_planned');
          if (changed)
            notReached.push(
              `the ${f.result} fixture ${repo}#${f.issue} changed during the run: ${issue.state} (${issue.state_reason ?? 'no reason'})`,
            );
          for (const p of judged.problems) {
            // A change between the view and the read of GitHub would look like a wrong state.
            if (changed && p.rule === 'R14.21') notReached.push(p.problem);
            else c.fail(p.rule, p.problem);
          }
        }
      }

      for (const rule of ['R14.21', 'R14.22'] as const) {
        const of = [...recordProblems.values()].filter((p) => p.rule === rule);
        for (const p of of.slice(0, MAX_RECORD_PROBLEMS)) c.fail(rule, `${p.call}: ${p.problem}`);
        if (of.length > MAX_RECORD_PROBLEMS) c.fail(rule, `${of.length - MAX_RECORD_PROBLEMS} more record problem(s) of this kind`);
      }

      let outcome = outcomeOf(
        c,
        notReached,
        'view_hosts returns the stations, queue, jobs and Repositories; its summary counts success, failed and ' +
          'ISSUE_CLOSED apart and does not change under filters; the default list has no success; every filter returns ' +
          'only matching records, newest first; every Issue record has its URL and its state or an unread mark; the ' +
          'fixtures are listed where their result belongs with the state GitHub gives their Issues',
      );
      const notes = [
        cursorNote,
        walkNote,
        fallback,
        first && !unread ? "R14.21's unread mark was not exercised: every Issue state was read" : undefined,
      ].filter((n) => n !== undefined);
      if (notes.length) outcome = withNote(outcome, notes.join('; '));
      return { ...outcome, reason: hideRepos(outcome.reason, repos) };
    },
  };
}
