// Proposal R14.20: the data behind the MCP App's Issue card and the answer it writes, through the
// staging Worker's `/mcp`. The card reads `view_repo` and answers a waiting choice through the
// `exclusion` tool (preview, then `yes` with its `ref`); the `answer` tool refuses an Issue that has
// an exclusion record, which a waiting choice always has. The `exclusion` read must name the Issue's
// state as `view_repo` does (R14.41). The fixtures' Jobs run on the test-only
// `scripted` provider (R8.26). Only the data is judged, never the in-chat card (R8.15).
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { DECISION_OPTIONS, awaitDecisionStop, decisionBody, decisionFixture, decisionScript } from '../dashboard/decision.ts';
import { awaitRecord, issueRead } from '../dashboard/resolution.ts';
import { Check, message, outcomeOf, precondition, redact, withNote } from '../lib/check.ts';
import { close } from '../lib/fixture.ts';
import { slotProblem } from '../lib/hold.ts';
import { readHostStatus } from '../lib/host-status.ts';
import { DEADLINE, kitFor } from '../lib/issue-kit.ts';
import { describeJob, readFinishedJobs } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import type { Comment, Issue } from '../lib/analysis.ts';
import { createKit } from '../lib/kit.ts';
import { createMcpClient } from '../lib/mcp.ts';
import type { McpToolAnswer } from '../lib/mcp.ts';
import { isFinishedRecord, pendingAddedAt } from '../lib/resolution.ts';
import { remoteReads, remoteWait } from '../lib/waits.ts';
import {
  answerProblems,
  answerQuote,
  autoReadProblems,
  autoRefusalProblems,
  autoViewProblems,
  blockerCountProblems,
  cardProblems,
  chooseReadProblems,
  chooseViewProblems,
  exclusionStateProblems,
  issueOf,
  jobProblems,
  previewProblems,
  unchangedProblems,
} from './issue-card-checks.ts';
import type { Blockers, CardFixture, Decision, RestFixture, Running } from './issue-card-checks.ts';

const ID = 'mcp-issue-card';
const MIN = 60_000;
/** How long the 自動排除中 fixture's scripted repair is held, a length no other fixture uses. */
const AUTO_DELAY_SECONDS = 1200;
/** The time kept after a record wait for the reads, the answers and the clean-up. */
const RESERVE_MS = 15 * MIN;
const RECORD_READ_MS = 20_000;
/** How long `view_repo` may take to show the fixtures as GitHub has them. */
const VIEW_MS = 3 * MIN;
const VIEW_READ_MS = 15_000;
/** How long the fixtures' Jobs may take to stop once their Issues are closed. */
const QUIET_MS = 5 * MIN;
const BODY = 'An Issue card fixture of the release gate. It asks for no work.';
const NOTES =
  '需要你處理 is not exercised here: its content-only display shares the NOT_WAITING_FOR_CHOICE refusal with ' +
  '自動排除中, and the R9.55 fixture needs an invalid .nibfin/settings.json on main; the below-write refusal ' +
  '(R9.56) is not exercised: the gate has only the test account (R8.32)';

type Json = Record<string, unknown>;

/** A 等你選擇 or 自動排除中 fixture, with when its `pending` was added and, once finished, its record. */
type Stopped = CardFixture & { pendingAt: number; record?: string };

/** The answer's data, or why the tool gave none, quoted. */
function dataOf(a: McpToolAnswer): Json | string {
  if (a.error || a.isError) return `returned ${answerQuote(a)}`;
  return a.structuredContent ?? `returned no structuredContent: ${a.start}`;
}

export function mcpIssueCard(host: HostServices): Scenario {
  return {
    id: 'mcp-issue-card',
    rules: ['R14.20', 'R14.41'],
    platforms: ['linux'],
    requires: ['nibfin'],
    limitMs: 60 * MIN,
    async run(ctx: RunContext) {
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
      const unlisted = ['view_repo', 'exclusion'].filter((t) => !names.includes(t));
      if (unlisted.length) {
        c.fail('R14.20', `POST /mcp tools/list does not name ${unlisted.join(' and ')}; it names ${names.join(', ') || 'no tool'}`);
        return c.outcome('');
      }

      const repo = ctx.sandbox.execution;
      const base = createKit(host, ctx);
      const k = kitFor(ctx);
      let slots: string | undefined;
      try {
        slots = slotProblem(await readHostStatus(base.ghNibfin));
      } catch (error) {
        throwIfAborted(ctx.signal);
        slots = `the host status was not read: ${message(error)}`;
      }
      if (slots) return precondition(`no fixture was filed: ${slots}`);

      const since = base.now() - MIN;
      const owner = await ctx.ownerLogin();
      const notReached: string[] = [];
      const filed: number[] = [];
      const nameOf = (f: CardFixture) => `${f.repo}#${f.number} (${f.role})`;
      const unreached = (what: string, error: unknown) => {
        throwIfAborted(ctx.signal);
        notReached.push(`${what}: ${message(error)}`);
      };
      const file = async (spec: Parameters<typeof k.file>[1]): Promise<Issue> => {
        const issue = await k.file(repo, spec);
        ctx.defer(() => close(base, repo, issue.number));
        filed.push(issue.number);
        return issue;
      };
      const plain = (title: string, labels: string[]) =>
        file({ scenario: ID, title, body: BODY, labels, assignees: [owner] });

      // The blocked fixture: paused, so no Job runs, with one open and one closed blocker.
      const open = await plain('MCP card: open blocker', []);
      const closed = await plain('MCP card: closed blocker', []);
      await close(base, repo, closed.number);
      const blocked: CardFixture = {
        repo,
        number: (await plain('MCP card: blocked', ['scope', 'pause'])).number,
        role: 'blocked',
      };
      let blockers: Blockers | undefined;
      try {
        const path = `/repos/${repo}/issues/${blocked.number}/dependencies/blocked_by`;
        for (const b of [open, closed]) await ctx.github.rest('POST', path, { issue_id: b.id });
        const have = await ctx.github.list<{ id: number }>(path);
        const missing = [open, closed].filter((b) => !have.some((h) => h.id === b.id));
        if (missing.length)
          throw new Error(`it reads back without Blocked by ${missing.map((b) => `#${b.number}`).join(', ')}`);
        blockers = { open: open.number, closed: closed.number };
      } catch (error) {
        unreached(`the open blocker count of ${nameOf(blocked)} was not checked against its two blockers`, error);
      }

      /** Files a product-decision fixture and waits until it has `pending`. */
      const fileStopped = async (role: string, title: string, body: string) =>
        ({ repo, role, number: (await file({ ...(await decisionFixture(k, ID)), title, body })).number });
      const stopped = async (f: CardFixture): Promise<Stopped> => {
        await awaitDecisionStop(k, f.number, k.show(repo, f.number));
        return { ...f, pendingAt: await pendingAddedAt(k.gh, repo, f.number) };
      };
      const waitMs = () =>
        ctx.workEndsAt === undefined ? DEADLINE.stage : Math.max(0, Math.min(DEADLINE.stage, ctx.workEndsAt - base.now() - RESERVE_MS));

      const choosing = [
        await fileStopped('choose-option', 'MCP card: choose by option', decisionBody(k.slug('card-option'))),
        await fileStopped('choose-words', 'MCP card: choose in own words', decisionBody(k.slug('card-words'))),
      ];
      const choose: Stopped[] = [];
      for (const filedOne of choosing) {
        try {
          const f = await stopped(filedOne);
          const got = await awaitRecord(issueRead(k, f.number, f.pendingAt), f.number, f.pendingAt, {
            what: `a finished resolution record on #${f.number}`,
            deadlineMs: waitMs(),
            intervalMs: RECORD_READ_MS,
            signal: ctx.signal,
          });
          if (!got.record.options.length)
            throw new Error(`its finished record ${got.record.url} gives no options: ${redact(got.record.body).slice(0, 300)}`);
          choose.push({ ...f, record: got.record.url });
        } catch (error) {
          unreached(`the ${filedOne.role} fixture ${repo}#${filedOne.number} did not reach a waiting choice`, error);
          await k.pauseOpen(repo, [filedOne.number]);
        }
      }

      // Filed only now, so it does not compete with the two above for a station.
      let auto: Stopped | undefined;
      const slug = k.slug('card-auto');
      const script = decisionScript(slug);
      const autoFiled = await fileStopped(
        'auto',
        'MCP card: repair held',
        decisionBody(slug, { ...script, repair: { ...script.repair, delay: AUTO_DELAY_SECONDS } }),
      );
      try {
        const f = await stopped(autoFiled);
        const read = issueRead(k, f.number, f.pendingAt);
        const got = await remoteWait(base, `a resolution record on #${f.number}`, waitMs(), RECORD_READ_MS, async () => {
          const r = await read();
          return r.record || r.state !== 'open' || !r.labels.includes('pending') ? r : undefined;
        });
        if (!got.record || got.state !== 'open' || !got.labels.includes('pending'))
          throw new Error(`it is ${got.state} with labels [${got.labels.join(', ')}]`);
        if (isFinishedRecord(got.record)) throw new Error(`its record ${got.record.url} was already finished`);
        auto = f;
      } catch (error) {
        unreached(`the auto fixture ${repo}#${autoFiled.number} was not seen in 自動排除中`, error);
        await k.pauseOpen(repo, [autoFiled.number]);
      }

      const restOf = async (n: number, withBlockers = false): Promise<RestFixture> => {
        const path = `/repos/${repo}/issues/${n}`;
        const { data } = await ctx.github.rest<Issue>('GET', path);
        const comments = await ctx.github.list<Comment>(`${path}/comments`);
        const blockedByList = withBlockers
          ? await ctx.github.list<{ number: number; state: string }>(`${path}/dependencies/blocked_by`)
          : undefined;
        return {
          state: data.state,
          title: data.title,
          html_url: data.html_url,
          labels: data.labels.map((l) => l.name),
          comments: comments.map((x) => ({ id: x.id, body: x.body ?? '', author: x.user?.login ?? '' })),
          ...(blockedByList ? { blockedBy: blockedByList } : {}),
        };
      };
      /** Why a stopped fixture is no longer open with `pending` and without `pause`, or undefined. */
      const changedOf = (rest: RestFixture) =>
        rest.state === 'open' && rest.labels.includes('pending') && !rest.labels.includes('pause')
          ? undefined
          : `it is ${rest.state} with labels [${rest.labels.join(', ')}]`;
      const recordFinished = async (f: Stopped) => {
        const { record } = await issueRead(k, f.number, f.pendingAt)();
        return record !== undefined && isFinishedRecord(record);
      };

      const callOf = (tool: string, args: Json) => `${tool} ${JSON.stringify(args)}`;
      const call = async (sample: string, tool: string, args: Json) => {
        const a = await client.callTool(tool, args);
        if (a.structuredContent) ctx.sample?.(`${ID}-${sample}`, callOf(tool, args), JSON.stringify(a.structuredContent));
        return a;
      };
      const fail = (tool: string, args: Json, problems: string[], rule = 'R14.20') => {
        for (const p of problems) c.fail(rule, `${callOf(tool, args)}: ${p}`);
      };

      /** Runs one fixture's tool calls; a throw is a failure that names the fixture, and the rest still runs. */
      const onFixture = async (f: CardFixture, fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (error) {
          throwIfAborted(ctx.signal);
          c.unjudged('R14.20', `${nameOf(f)}: ${message(error)}`);
        }
      };

      // ---- the card's data ----
      const judged: (CardFixture & { pendingAt?: number })[] = [blocked, ...choose, ...(auto ? [auto] : [])];
      const records = async (): Promise<IssueJob[] | undefined> => {
        try {
          return await readFinishedJobs(base, [repo], since);
        } catch (error) {
          unreached("the Worker's records were not read", error);
          return undefined;
        }
      };
      const running = async (): Promise<Map<number, Running> | undefined> => {
        try {
          const s = await k.obs.fresh();
          return new Map(filed.map((n) => [n, s.jobs.find((j) => k.jobsOf(repo, n)(j) && j.state === 'running')?.stage]));
        } catch (error) {
          unreached('the running jobs were not read', error);
          return undefined;
        }
      };

      const before = await records();
      const liveBefore = await running();
      const viewArgs = { repo };
      let view: Json | undefined;
      await c.part('R14.20', async () => {
        const reads = await remoteReads(
          base,
          VIEW_MS,
          VIEW_READ_MS,
          () => client.callTool('view_repo', viewArgs),
          (a) => {
            const data = dataOf(a);
            if (typeof data === 'string') return true;
            const state = (f: CardFixture) => (issueOf(data, f.number)?.repair as Json | undefined)?.state;
            return (
              judged.every((f) => issueOf(data, f.number) !== undefined) &&
              choose.every((f) => state(f) === 'choose') &&
              (!auto || state(auto) === 'repairing')
            );
          },
        );
        const last = reads.at(-1)?.value;
        if (!last) return;
        const data = dataOf(last);
        if (typeof data === 'string') fail('view_repo', viewArgs, [data]);
        else {
          view = data;
          ctx.sample?.(`${ID}-view-repo`, callOf('view_repo', viewArgs), JSON.stringify(data));
        }
      });

      const reads = new Map<number, Json>();
      for (const f of [...choose, ...(auto ? [auto] : [])]) {
        const args = { repo, issue: f.number };
        await onFixture(f, async () => {
          const data = dataOf(await call(`read-${f.role}`, 'exclusion', args));
          if (typeof data === 'string') fail('exclusion', args, [`${nameOf(f)} ${data}`]);
          else reads.set(f.number, data);
        });
      }

      /** The fixtures GitHub still shows as they were set up. */
      const rest = new Map<number, RestFixture>();
      for (const f of judged) {
        try {
          const got = await restOf(f.number, f === blocked && blockers !== undefined);
          let changed: string | undefined;
          if (f === blocked) {
            const same = got.state === 'open' && [...got.labels].sort().join() === 'pause,scope';
            if (!same) changed = `it is ${got.state} with labels [${got.labels.join(', ')}]`;
          } else changed = changedOf(got);
          if (changed === undefined && f === auto && (await recordFinished(auto)))
            changed = 'its record finished before the views were read';
          if (changed === undefined) rest.set(f.number, got);
          else notReached.push(`${nameOf(f)} changed during the run: ${changed}`);
        } catch (error) {
          unreached(`${nameOf(f)} was not read from GitHub`, error);
        }
      }
      const after = await records();
      const liveAfter = await running();

      if (view) {
        fail('view_repo', viewArgs, blockerCountProblems(view));
        for (const f of judged) {
          const got = rest.get(f.number);
          if (!got) continue;
          fail('view_repo', viewArgs, cardProblems(view, f, got, f === blocked ? blockers : undefined));
          if (f === blocked) continue;
          if (before && after && liveBefore && liveAfter) {
            const of = (list: IssueJob[]) => list.filter(k.jobsOf(repo, f.number));
            const live = { before: liveBefore.get(f.number), after: liveAfter.get(f.number) };
            const j = jobProblems(view, f, of(before), of(after), live, f === auto);
            fail('view_repo', viewArgs, j.problems);
            notReached.push(...j.notReached);
          }
        }
        for (const f of choose)
          if (rest.has(f.number)) fail('view_repo', viewArgs, chooseViewProblems(view, f, f.record as string));
        if (auto && rest.has(auto.number)) fail('view_repo', viewArgs, autoViewProblems(view, auto));
      }
      for (const f of choose) {
        const read = reads.get(f.number);
        if (!read || !rest.has(f.number)) continue;
        fail('exclusion', { repo, issue: f.number }, exclusionStateProblems(read, f, 'choose'), 'R14.41');
        fail('exclusion', { repo, issue: f.number }, chooseReadProblems(read, f));
      }

      // ---- 自動排除中 cannot be answered ----
      if (auto && rest.has(auto.number)) {
        const f = auto;
        const read = reads.get(f.number);
        if (read) {
          fail('exclusion', { repo, issue: f.number }, exclusionStateProblems(read, f, 'repairing'), 'R14.41');
          fail('exclusion', { repo, issue: f.number }, autoReadProblems(read, f));
        }
        const args = { repo, issue: f.number, option: 1 };
        await onFixture(f, async () => {
          const was = await restOf(f.number);
          const changed = changedOf(was);
          if (changed !== undefined) {
            notReached.push(`${nameOf(f)} changed during the run: ${changed}`);
            return;
          }
          const a = await call('auto-answer', 'exclusion', args);
          const now = await restOf(f.number);
          if (await recordFinished(f)) {
            notReached.push(`${nameOf(f)}: its record finished before the answer was refused; got ${answerQuote(a)}`);
            return;
          }
          fail('exclusion', args, autoRefusalProblems(a, f));
          fail('exclusion', args, unchangedProblems(was, now).map((p) => `${nameOf(f)} ${p}`));
        });
      }
      // Closing it stops its held repair job.
      try {
        await close(base, repo, autoFiled.number);
      } catch (error) {
        unreached(`the auto fixture ${repo}#${autoFiled.number} was not closed`, error);
      }

      // ---- answering a waiting choice ----
      const answer = async (f: Stopped, decision: Decision) => {
        const args = { repo, issue: f.number, ...decision };
        const say = (tool: Json, problems: string[]) => fail('exclusion', tool, problems.map((p) => `${nameOf(f)} ${p}`));
        const was = await restOf(f.number);
        const changed = changedOf(was);
        if (changed !== undefined) {
          notReached.push(`${nameOf(f)} was not answered, as it changed during the run: ${changed}`);
          return;
        }
        const preview = await call(`preview-${f.role}`, 'exclusion', args);
        const previewed = await restOf(f.number);
        // A change by someone else would look like the preview's own write or refusal.
        const meanwhile = previewed.state !== 'open' || previewed.labels.includes('pause');
        if (meanwhile) {
          notReached.push(`${nameOf(f)} changed during its preview, which gave ${answerQuote(preview)}`);
          return;
        }
        say(args, previewProblems(preview, decision));
        say(args, unchangedProblems(was, previewed));
        const ref = preview.structuredContent?.ref;
        if (preview.isError || typeof ref !== 'string' || !ref) return;
        const confirm = { ...args, ref, yes: true };
        const answered = await call(`answer-${f.role}`, 'exclusion', confirm);
        const now = await restOf(f.number);
        if (answered.isError && (now.state !== 'open' || now.labels.includes('pause'))) {
          notReached.push(`${nameOf(f)} changed before its answer, which gave ${answerQuote(answered)}`);
          return;
        }
        say(confirm, answerProblems(answered, decision, now, owner));
      };
      const decisions: Record<string, Decision> = {
        'choose-option': { option: DECISION_OPTIONS.findIndex((o) => o.recommended) + 1 },
        'choose-words': { reply: `nibfin-e2e ${k.tag}: decided in my own words, round exact halves to the nearest even integer.` },
      };
      for (const f of choose) {
        await onFixture(f, () => answer(f, decisions[f.role] as Decision));
        // The woken Issue goes no further than the Job already dispatched.
        await k.pauseOpen(repo, [f.number]);
      }

      // ---- leave no Job behind ----
      for (const n of filed) {
        try {
          await close(base, repo, n);
        } catch (error) {
          ctx.log(`${ID}: could not close ${repo}#${n}: ${message(error)}`);
        }
      }
      let seen = 'the jobs were not read';
      let leftover: string | undefined;
      try {
        await remoteWait(base, 'the fixtures to have no running or held job', QUIET_MS, VIEW_READ_MS, async () => {
          const s = await k.obs.fresh();
          const busy = s.jobs.filter((j) => j.repo === repo && filed.includes(j.issue) && j.state !== 'done');
          seen = busy.map(describeJob).join(', ');
          return busy.length ? undefined : true;
        });
      } catch (error) {
        throwIfAborted(ctx.signal);
        leftover = `jobs of the fixtures were still seen at the end: ${redact(seen)} (${message(error)})`;
      }

      return withNote(
        outcomeOf(
          c,
          notReached,
          "view_repo gives each fixture's title, link, stage, open blocker count and latest and running Job; the two waiting " +
            'choices list the scripted options with the first recommended and are answered through exclusion, by option and ' +
            'in own words, each writing the decision comment and removing pending as its read-back says; the Issue in ' +
            '自動排除中 is shown and refuses an answer',
        ),
        [NOTES, leftover].filter(Boolean).join('; '),
      );
    },
  };
}
