// Proposal R14.17, R14.19, R14.23 and R14.37–R14.40: the status data the MCP tools `view_person` and
// `view_repo` return for fixture Issues of the execution sandbox. The one fixture Job that must fail runs on
// the test-only `scripted` provider (R8.26). Only the data is judged, never the in-chat card (R8.15).
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, redact, withNote } from '../lib/check.ts';
import { close } from '../lib/fixture.ts';
import { slotProblem } from '../lib/hold.ts';
import { readHostStatus } from '../lib/host-status.ts';
import { kitFor } from '../lib/issue-kit.ts';
import { describeJob, readFinishedJobs } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import { issueQueue, sandboxNames } from '../lib/issue-queue.ts';
import { createKit } from '../lib/kit.ts';
import type { Kit } from '../lib/kit.ts';
import { createMcpClient } from '../lib/mcp.ts';
import type { McpToolAnswer } from '../lib/mcp.ts';
import { inPersonView } from '../lib/person-set.ts';
import { readStatusSchema } from '../lib/schema.ts';
import { withScript } from '../lib/script.ts';
import { remoteReads } from '../lib/waits.ts';
import { hideRepos } from '../management/status-view-checks.ts';
import {
  compatibleValidator,
  failedResult,
  fixtureStageProblems,
  issueProblems,
  issuesOf,
  localOnlyProblems,
  needsYouProblems,
  summaryProblems,
} from './status-checks.ts';
import type { Fixture, Judged, Need, Stage, View } from './status-checks.ts';
import { awaitSearch, fileManualFixtures, readManualState } from './manual-issues.ts';
import { manualIssueProblems, openBlockerProblems } from './manual-issues-checks.ts';
import { newestRecords } from './newest-record.ts';
import { jobRecordProblems, nextJobProblems } from './status-jobs-checks.ts';
import type { Around, StatusRead } from './status-jobs-checks.ts';

const MIN = 60_000;
/** How long the failed fixture's runs, its reruns and its repair job may take to end. */
const SETTLE_MS = 30 * MIN;
const SETTLE_READ_MS = 30_000;
/** How long the settled state must hold, so a rerun not yet dispatched is not taken for the end. */
const SETTLE_HOLD_MS = 2 * MIN;
/** How long GitHub's search, which the person view lists from, may take to return a new Issue. */
const SEARCH_MS = 3 * MIN;
const SEARCH_READ_MS = 15_000;
const NOTES =
  "R14.17's admin/member scope difference is not exercised: the gate has only the test account (R8.32); " +
  "R14.19's card UI and five-Issue cap are not judged (R8.15)";

interface Spec {
  key: string;
  labels: string[];
  stage: Stage;
  need?: Need;
}

const SPECS: Spec[] = [
  { key: 'none', labels: [], stage: null, need: 'control' },
  { key: 'request', labels: ['request', 'pause'], stage: 'scope' },
  { key: 'no-scope', labels: ['shaped', 'delivered'], stage: null, need: 'control' },
  { key: 'shape', labels: ['scope', 'pause'], stage: 'shape', need: 'pause' },
  { key: 'deliver', labels: ['scope', 'shaped', 'pause'], stage: 'deliver' },
  { key: 'done', labels: ['scope', 'shaped', 'delivered', 'pause'], stage: 'done' },
  { key: 'pending', labels: ['scope', 'pending'], stage: 'shape', need: 'pending' },
  { key: 'failed', labels: ['scope'], stage: 'shape', need: 'failed' },
];

const BODY = 'A status fixture of the release gate. It asks for no work.';
/** Every run of the Shape Author and of the repair agent fails, so the Issue ends stopped with `pending`. */
const FAILED_BODY = withScript(BODY, {
  'shape-author': { fail: { code: 'AGENT_RUN_FAILED' } },
  repair: { fail: { code: 'AGENT_RUN_FAILED' } },
});

/** A filed fixture with the labels it should still carry when the views are judged. */
type Filed = Fixture & { labels: string[] };

/**
 * Waits until the failed fixture has stopped: open with `pending`, no job of it running or held,
 * no queued or running job of it listed by the Worker on any host and its newest record, successful
 * `route` jobs left out, a failed one, and still so `SETTLE_HOLD_MS` later. Work of other Issues does not count; a job list that
 * cannot rule out work of the fixture does. Returns the records then read, or why not.
 */
export async function settle(
  ctx: RunContext,
  host: Kit,
  f: Filed,
  since: number,
): Promise<{ records: IssueJob[] } | { why: string }> {
  const kit = kitFor(ctx);
  const names = sandboxNames(ctx.sandbox);
  const end = host.now() + SETTLE_MS;
  let stoppedAt: number | undefined;
  let last = 'nothing was read';
  const why = (what: string) => ({ why: hideRepos(`${what}; last read: ${redact(last)}`, names) });
  for (;;) {
    throwIfAborted(ctx.signal);
    try {
      const s = await kit.obs.fresh();
      const issue = kit.issue(s, f.repo, f.number);
      const labels = kit.labels(s, f.repo, f.number);
      const jobs = s.jobs.filter(kit.jobsOf(f.repo, f.number));
      const records = (await readFinishedJobs(host, [f.repo], since)).filter(
        (j) => j.repo === f.repo && j.issue === f.number,
      );
      const [record] = newestRecords(records);
      const queue = issueQueue(s, [{ repo: f.repo, n: f.number }], names);
      last =
        `${issue ? issue.state : 'not listed'}, labels [${labels.join(', ')}]; ` +
        `jobs: ${jobs.map(describeJob).join(', ') || 'none'}; records: ${records.map(describeJob).join(', ') || 'none'}; ` +
        queue.text;
      if (issue?.state === 'closed') return why('it was closed');
      if (labels.includes('pause')) return why('it got pause, which the scenario did not add');
      const stopped =
        issue?.state === 'open' &&
        labels.includes('pending') &&
        !jobs.some((j) => j.state !== 'done') &&
        !queue.own.length &&
        queue.unknown === undefined &&
        failedResult(record?.result);
      stoppedAt = stopped ? (stoppedAt ?? host.now()) : undefined;
      if (stoppedAt !== undefined && host.now() - stoppedAt >= SETTLE_HOLD_MS) return { records };
    } catch (error) {
      throwIfAborted(ctx.signal);
      stoppedAt = undefined;
      last = message(error);
    }
    if (host.now() >= end) return why(`it had not stopped with a failed job after ${SETTLE_MS / MIN} min`);
    await host.sleep(SETTLE_READ_MS);
  }
}

const objects = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object') : [];

/** The repositories an answer names, so that texts can hide those that are not the sandboxes. */
export function reposOf(data: Record<string, unknown>): string[] {
  const summary = objects([data.summary])[0];
  const issues = [...objects(data.issues), ...objects(data.repos).flatMap((r) => objects(r.issues))];
  const blockers = issues.flatMap((i) => objects(i.blockedBy));
  return [data.repos, data.manualIssues, data.liveJobs, data.nibfinRepos, summary?.issues, summary?.repeated, blockers]
    .flatMap(objects)
    .flatMap((x) => (typeof x.repo === 'string' ? [x.repo.toLowerCase()] : []));
}

/** The answer's data, or why the tool gave none, quoted. */
function dataOf(a: McpToolAnswer): Record<string, unknown> | string {
  if (a.error) return `${a.call} returned the JSON-RPC error ${a.error.code}: ${redact(a.error.message).slice(0, 200)}`;
  if (a.isError) return `${a.call} returned a refusal: ${redact(a.text).slice(0, 200)}`;
  return a.structuredContent ?? `${a.call} returned no structuredContent: ${a.start}`;
}

export function mcpStatus(host: HostServices): Scenario {
  return {
    id: 'mcp-status',
    rules: ['R14.17', 'R14.19', 'R14.23', 'R14.37', 'R14.38', 'R14.39', 'R14.40'],
    platforms: ['linux'],
    requires: ['nibfin'],
    limitMs: 45 * MIN,
    async run(ctx) {
      let token: string;
      try {
        token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
      } catch (error) {
        return precondition(message(error));
      }
      const client = createMcpClient({ fetch: host.fetch, workerUrl: STAGING_WORKER_URL, token, signal: ctx.signal });
      const c = new Check();
      const notReached: string[] = [];

      // Before any write, so a Worker that refuses the token leaves the sandbox as it was.
      let names: string[];
      try {
        await client.initialize();
        names = (await client.listTools()).map((t) => t.name);
      } catch (error) {
        throwIfAborted(ctx.signal);
        return precondition(`the MCP session did not open (mcp-auth judges R14.27): ${message(error)}`);
      }
      const unlisted = ['view_person', 'view_repo'].filter((t) => !names.includes(t));
      if (unlisted.length) {
        c.fail('R14.17', `POST /mcp tools/list does not name ${unlisted.join(' and ')}; it names ${names.join(', ') || 'no tool'}`);
        return c.outcome('');
      }

      const repo = ctx.sandbox.execution;
      const base = createKit(host, ctx);
      const kit = kitFor(ctx);
      const since = base.now() - MIN;
      const owner = await ctx.ownerLogin();

      let specs = SPECS;
      const slots = slotProblem(await readHostStatus(base.ghNibfin));
      if (slots) {
        notReached.push(`the failed-job fixture was not filed: ${slots}`);
        specs = specs.filter((s) => s.need !== 'failed');
      }
      let fixtures: Filed[] = [];
      for (const s of specs) {
        const issue = await kit.file(repo, {
          scenario: 'mcp-status',
          title: `status fixture ${s.key}`,
          body: s.need === 'failed' ? FAILED_BODY : BODY,
          labels: s.labels,
          assignees: [owner],
        });
        ctx.defer(() => close(base, repo, issue.number));
        fixtures.push({ ...s, repo, number: issue.number });
      }
      // Filed before the wait below, so that GitHub's search index catches up meanwhile.
      const deliver = fixtures.find((f) => f.key === 'deliver')?.number;
      const manual = await fileManualFixtures(ctx, kit, base, repo, owner, deliver);
      notReached.push(...manual.notReached);

      let records: IssueJob[] = [];
      const failed = fixtures.find((f) => f.need === 'failed');
      if (failed) {
        const settled = await settle(ctx, base, failed, since);
        // The stopped Issue carries `pending`; one that did not settle is left out of every fixture check.
        if ('records' in settled) {
          records = settled.records;
          failed.labels = ['scope', 'pending'];
        } else {
          notReached.push(`the failed latest job of ${repo}#${failed.number} was not checked: ${settled.why}`);
          fixtures = fixtures.filter((f) => f !== failed);
        }
      }

      const search = await awaitSearch(base, ctx.github, repo, owner, manual, SEARCH_MS, SEARCH_READ_MS);
      notReached.push(...search.notReached);

      const sandboxes = sandboxNames(ctx.sandbox);
      const readStatus = async (): Promise<StatusRead> => {
        try {
          return await readHostStatus(base.ghNibfin);
        } catch (error) {
          throwIfAborted(ctx.signal);
          return message(error);
        }
      };
      const answers: { view: View; call: string; data: Record<string, unknown>; records: Around }[] = [];
      const keep = (view: View, name: string, a: McpToolAnswer, records: Around) => {
        const data = dataOf(a);
        if (typeof data === 'string') {
          c.fail('R14.17', data);
          return;
        }
        for (const r of reposOf(data)) sandboxes.seen.add(r);
        // Only the sandboxes' manual Issues are stored, so no title of another one is.
        const own = (m: Record<string, unknown>) => sandboxes.nameable.has(String(m.repo).toLowerCase());
        const sampled =
          view === 'PersonView' && Array.isArray(data.manualIssues)
            ? { ...data, manualIssues: objects(data.manualIssues).filter(own) }
            : data;
        ctx.sample?.(name, a.call, JSON.stringify(sampled));
        answers.push({ view, call: a.call, data, records });
      };
      await c.part('R14.17', async () => {
        const before = await readStatus();
        const answer = await client.callTool('view_repo', { repo });
        keep('RepoView', 'mcp-view-repo', answer, { before, after: await readStatus() });
      });
      await c.part('R14.17', async () => {
        const inView = fixtures.filter((f) => inPersonView(f.labels));
        let before: StatusRead = 'nothing was read';
        const reads = await remoteReads(
          base,
          SEARCH_MS,
          SEARCH_READ_MS,
          async () => {
            before = await readStatus();
            return client.callTool('view_person');
          },
          (a) => {
            const data = dataOf(a);
            if (typeof data === 'string') return true;
            const listed = issuesOf(data, 'PersonView');
            const byHand = Array.isArray(data.manualIssues) ? objects(data.manualIssues) : undefined;
            const manualListed = (n: number) =>
              byHand?.some((m) => String(m.repo).toLowerCase() === repo.toLowerCase() && m.number === n);
            return (
              inView.every((f) =>
                listed.some((i) => i.repo.toLowerCase() === f.repo.toLowerCase() && i.issue.number === f.number),
              ) &&
              (!byHand || [...search.found].every(manualListed))
            );
          },
        );
        const last = reads.at(-1);
        if (last) keep('PersonView', 'mcp-view-person', last.value, { before, after: await readStatus() });
      });

      // A fixture someone closed or relabelled meanwhile no longer is the condition its checks need.
      const unchanged: Filed[] = [];
      for (const f of fixtures) {
        const { data } = await ctx.github.rest<{ state: string; labels: { name: string }[] }>(
          'GET',
          `/repos/${f.repo}/issues/${f.number}`,
        );
        const labels = data.labels.map((l) => l.name);
        if (data.state === 'open' && [...labels].sort().join() === [...f.labels].sort().join()) unchanged.push(f);
        else
          notReached.push(
            `the ${f.key} fixture ${f.repo}#${f.number} changed during the run: ${data.state}, labels [${labels.join(', ')}]`,
          );
      }

      const plain = unchanged.filter((f) => f.key === 'none' || f.key === 'deliver');
      const byHand = await readManualState(ctx, repo, manual, search.found, plain);
      notReached.push(...byHand.notReached);
      const sandboxOwner = repo.split('/')[0] as string;
      const otherOwners = new Set<string>();
      let liveJob = false;

      for (const { view, call, data, records: around } of answers) {
        const fail = (rule: string, problems: string[]) => {
          for (const p of problems) c.fail(rule, `${call}: ${p}`);
        };
        const judged = (rule: string, j: Judged) => {
          fail(rule, j.problems);
          notReached.push(...j.notReached.map((n) => `${call}: ${n}`));
        };
        try {
          const validate = compatibleValidator(readStatusSchema(ctx.workPath('gh-nibfin')), view);
          fail('R14.17', validate(data).map((p) => `is not compatible with the R5.47 schema: ${p}`));
        } catch (error) {
          notReached.push(`${call}: not validated against the R5.47 schema: ${message(error)}`);
        }
        fail('R14.17', localOnlyProblems(data));
        for (const { repo: of, issue } of issuesOf(data, view)) {
          const key = unchanged.find((f) => f.repo.toLowerCase() === of.toLowerCase() && f.number === issue.number)?.key;
          fail('R14.23', issueProblems(issue).map((p) => `${of}#${String(issue.number)}${key ? ` (${key})` : ''} ${p}`));
        }
        // view_person lists only the Issues with `scope` or `request`; view_repo lists every one.
        const expected = view === 'PersonView' ? unchanged.filter((f) => inPersonView(f.labels)) : unchanged;
        judged('R14.23', fixtureStageProblems(data, view, expected));
        fail('R14.19', summaryProblems(data, view));
        judged('R14.19', needsYouProblems(data, view, expected, records));
        const hide = (texts: string[]) => texts.map((t) => hideRepos(redact(t), sandboxes));
        const next = nextJobProblems(data, view);
        liveJob ||= next.live;
        fail('R14.39', hide(next.problems));
        const past = jobRecordProblems(data, view, around, sandboxOwner);
        fail('R14.37', hide(past.repeated));
        fail('R14.40', hide(past.jobs));
        notReached.push(...hide(past.notReached.map((n) => `${call}: ${n}`)));
        for (const name of past.left) otherOwners.add(name.toLowerCase());
        if (view === 'PersonView') {
          const found = manualIssueProblems(data, byHand.expected, byHand.absent);
          judged('R14.38', { problems: hide(found.problems), notReached: hide(found.notReached) });
          const held = plain.find((f) => f.key === 'deliver');
          if (held && byHand.openBlocker !== undefined)
            fail('R14.40', hide(openBlockerProblems(data, held, byHand.openBlocker)));
        }
      }
      const notes = [NOTES];
      if (otherOwners.size)
        notes.push(`${otherOwners.size} Issue(s) of another owner, whose records this station cannot read, were not compared with them`);
      if (answers.length && !liveJob)
        notes.push('no listed Issue had a running or queued job, so only the "no next job" case of R14.39 was exercised');

      return withNote(
        outcomeOf(
          c,
          notReached,
          'view_person and view_repo return R5.47-compatible data without local image or memory data; every Issue has the ' +
            'stage its labels give and runs null; the summary counts agree with the Issues; each Issue has its next job and ' +
            'at most its newest finished job, and summary.repeated agrees with the Worker records; view_person lists the ' +
            'manual Issue fixtures apart and no closed blocker; the pause fixture is marked as paused, the pending and ' +
            'failed-job fixtures as needing the user and the controls as neither',
        ),
        notes.join('; '),
      );
    },
  };
}
