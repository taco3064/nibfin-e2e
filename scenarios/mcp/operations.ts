// Proposal R14.3: the staging Worker's `/mcp` lists a tool for each `gh nibfin` command and Dashboard
// operation; `pause` and `resume` apply at once without confirmation; and a changing tool, `request`,
// previews first, then applies after confirmation and reads back. The fixtures start no Job: none has
// `scope`, and the one that gets `request` keeps `pause`. Only the tools' data and their effects on
// GitHub are judged, never the client's confirmation UI (R8.15).
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import type { Issue } from '../lib/analysis.ts';
import { Check, message, outcomeOf, precondition, withNote } from '../lib/check.ts';
import { close } from '../lib/fixture.ts';
import { kitFor } from '../lib/issue-kit.ts';
import { createKit } from '../lib/kit.ts';
import { createMcpClient } from '../lib/mcp.ts';
import type { McpTool } from '../lib/mcp.ts';
import { remoteReads } from '../lib/waits.ts';
import { answerQuote } from './issue-card-checks.ts';
import {
  confirmGate,
  listProblems,
  nameOf,
  pauseProblems,
  requestAppliedProblems,
  requestPreviewProblems,
  requestUnchangedProblems,
} from './operations-checks.ts';
import type { FiledFixture, PauseRead, RequestRead } from './operations-checks.ts';

const ID = 'mcp-operations';
const MIN = 60_000;
/** How long GitHub's reads may lag a write before the read is judged. */
const LAG_MS = 30_000;
const LAG_READ_MS = 3_000;
const BODY = 'A fixture of the release gate for the MCP tools. It asks for no work.';
const NOTES = [
  'a new request Issue is not filed: it would start the Scope stage on the sandbox (R3.2); the request ' +
    "tool's reuse of an open Issue with the same title is judged instead",
  'no tool for the quality-review method (R14.30) or the interval metrics (R14.31) is checked: ' +
    'nibfin-core names none yet',
  "each other tool's own behaviour is judged by its own scenario",
].join('; ');

type Json = Record<string, unknown>;

export function mcpOperations(host: HostServices): Scenario {
  return {
    id: 'mcp-operations',
    rules: ['R14.3'],
    platforms: ['linux'],
    requires: ['nibfin'],
    limitMs: 15 * MIN,
    async run(ctx: RunContext) {
      let token: string;
      try {
        token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
      } catch (error) {
        return precondition(message(error));
      }
      const client = createMcpClient({ fetch: host.fetch, workerUrl: STAGING_WORKER_URL, token, signal: ctx.signal });
      const c = new Check();
      const notReached: string[] = [];
      const summary =
        'tools/list names a tool for each operation of R14.3; pause and resume apply in one call without a ' +
        'confirmation step, and request previews without writing, then applies after confirmation, each as GitHub ' +
        'then reads';
      const done = () => withNote(outcomeOf(c, notReached, summary), NOTES);

      // Before any write, so a Worker that refuses the token leaves the sandbox as it was.
      let tools: McpTool[];
      try {
        await client.initialize();
        tools = await client.listTools();
      } catch (error) {
        throwIfAborted(ctx.signal);
        return precondition(`the MCP session did not open (mcp-auth judges R14.27): ${message(error)}`);
      }
      const names = tools.map((t) => t.name);
      ctx.sample?.(`${ID}-tools`, 'tools/list', JSON.stringify(names));
      for (const p of listProblems(tools)) c.fail('R14.3', p);
      const unlisted = ['pause', 'resume', 'request'].filter((t) => !names.includes(t));
      if (unlisted.length) {
        notReached.push(`pause, resume and request were not called: tools/list does not name ${unlisted.join(', ')}`);
        return done();
      }

      const repo = ctx.sandbox.execution;
      const base = createKit(host, ctx);
      const k = kitFor(ctx);
      const owner = await ctx.ownerLogin();
      const filed: number[] = [];

      const unreached = (what: string, error: unknown) => {
        throwIfAborted(ctx.signal);
        notReached.push(`${what}: ${message(error)}`);
      };
      const file = async (role: string, title: string, labels: string[]): Promise<FiledFixture> => {
        const issue = await k.file(repo, { scenario: ID, title, body: BODY, labels });
        ctx.defer(() => close(base, repo, issue.number));
        filed.push(issue.number);
        return { repo, number: issue.number, title: issue.title, html_url: issue.html_url, role };
      };

      const callOf = (tool: string, args: Json) => `${tool} ${JSON.stringify(args)}`;
      const fail = (tool: string, args: Json, problems: string[]) => {
        for (const p of problems) c.fail('R14.3', `${callOf(tool, args)}: ${p}`);
      };
      /** One tool call, sampled; a throw is a failure that names the call and the fixtures. */
      const call = async (sample: string, tool: string, args: Json, fixtures: FiledFixture[]) => {
        try {
          const a = await client.callTool(tool, args);
          if (a.structuredContent)
            ctx.sample?.(`${ID}-${sample}`, callOf(tool, args), JSON.stringify(a.structuredContent));
          return a;
        } catch (error) {
          throwIfAborted(ctx.signal);
          c.unjudged('R14.3', `${callOf(tool, args)}: ${fixtures.map(nameOf).join(' and ')}: ${message(error)}`);
          return undefined;
        }
      };

      const issueOf = async (n: number) =>
        (await ctx.github.rest<Issue>('GET', `/repos/${repo}/issues/${n}`)).data;
      const labelsOf = (i: Issue) => i.labels.map((l) => l.name);
      /** GitHub's read of each fixture, re-read while `holds` rejects it; undefined when it was not read. */
      const readEach = async (
        fixtures: FiledFixture[],
        holds: (reads: Issue[]) => boolean,
      ): Promise<Issue[] | undefined> => {
        try {
          const reads = await remoteReads(
            base,
            LAG_MS,
            LAG_READ_MS,
            () => Promise.all(fixtures.map((f) => issueOf(f.number))),
            holds,
          );
          return reads.at(-1)?.value;
        } catch (error) {
          unreached(`${fixtures.map(nameOf).join(' and ')} was not read from GitHub`, error);
          return undefined;
        }
      };

      // ---- the fixtures: none has `scope` or `request`, so no Job runs ----
      const pauseA = await file('pause-a', 'MCP pause fixture', []);
      const pauseB = await file('pause-b', 'MCP resume fixture', ['pause', 'pending']);
      const requested = await file('request', 'MCP request fixture', ['pause']);

      const isAsSet = (i: Issue, labels: string[]) =>
        i.state === 'open' && [...labelsOf(i)].sort().join() === [...labels].sort().join();
      const changed = (f: FiledFixture, i: Issue) =>
        `${nameOf(f)} changed during the run: it is ${i.state} with labels [${labelsOf(i).join(', ')}]`;

      /**
       * One `pause` or `resume` call over `fixtures`, each of which must first read as `before` has it.
       * Returns what GitHub reads after the call, for the fixtures still open.
       */
      const change = async (
        tool: 'pause' | 'resume',
        fixtures: FiledFixture[],
        before: string[][],
        expected: { paused: boolean; pending: boolean },
      ): Promise<Issue[] | undefined> => {
        const args = { issues: fixtures.map((f) => ({ repo, issue: f.number })) };
        const was = await readEach(fixtures, (reads) => reads.every((i, n) => isAsSet(i, before[n] as string[])));
        if (!was) return undefined;
        const moved = fixtures.flatMap((f, n) =>
          isAsSet(was[n] as Issue, before[n] as string[]) ? [] : [changed(f, was[n] as Issue)],
        );
        if (moved.length) {
          notReached.push(`${tool} was not called: ${moved.join('; ')}`);
          return undefined;
        }
        const answer = await call(tool, tool, args, fixtures);
        if (!answer) return undefined;
        const now = await readEach(fixtures, (reads) =>
          reads.every(
            (i) => labelsOf(i).includes('pause') === expected.paused && labelsOf(i).includes('pending') === expected.pending,
          ),
        );
        if (!now) return undefined;
        const open: PauseRead[] = [];
        fixtures.forEach((fixture, n) => {
          const i = now[n] as Issue;
          if (i.state === 'open') open.push({ fixture, labels: labelsOf(i) });
          else notReached.push(changed(fixture, i));
        });
        if (open.length) fail(tool, args, pauseProblems(answer, expected, open));
        return now;
      };

      // ---- pause and resume apply at once ----
      const paused = await change('pause', [pauseA], [[]], { paused: true, pending: false });
      // pause-a is compared with what was read after `pause`, so only a later change stops `resume`.
      await change(
        'resume',
        [pauseA, pauseB],
        [paused ? labelsOf(paused[0] as Issue) : [], ['pause', 'pending']],
        { paused: false, pending: false },
      );

      // ---- request previews, then applies after confirmation ----
      const requestRead = async (holds: (r: RequestRead) => boolean): Promise<RequestRead | undefined> => {
        try {
          const reads = await remoteReads(
            base,
            LAG_MS,
            LAG_READ_MS,
            async (): Promise<RequestRead> => {
              const i = await issueOf(requested.number);
              const open = await ctx.github.list<Issue>(
                `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(owner)}&per_page=100`,
              );
              return {
                state: i.state,
                title: i.title,
                labels: labelsOf(i),
                assignees: i.assignees.map((a) => a.login),
                sameTitle: open.filter((o) => !o.pull_request && o.title === requested.title).map((o) => o.number),
              };
            },
            holds,
          );
          return reads.at(-1)?.value;
        } catch (error) {
          unreached(`${nameOf(requested)} was not read from GitHub`, error);
          return undefined;
        }
      };
      /** Why the request fixture can no longer be judged: it was closed or lost `pause`. */
      const lost = (r: RequestRead) =>
        r.state === 'open' && r.labels.includes('pause')
          ? undefined
          : `${nameOf(requested)} changed during the run: it is ${r.state} with labels [${r.labels.join(', ')}]`;

      /** Pauses at once, then closes, an Issue the confirmed `request` took instead of the fixture. */
      const retire = async (n: number) => {
        try {
          await k.addLabels(repo, n, ['pause']);
          await close(base, repo, n);
        } catch (error) {
          c.unjudged('R14.3', `${repo}#${n}, taken by request instead of ${nameOf(requested)}, was not paused and closed: ${message(error)}`);
        }
      };

      const request = async () => {
        const args = { repo, title: requested.title, body: BODY };
        // The list may lag the fixture's filing, and `request` looks for the fixture in it.
        const was = await requestRead((r) => r.sameTitle.includes(requested.number));
        if (!was) return;
        if (lost(was) !== undefined || was.labels.length !== 1 || was.assignees.length) {
          notReached.push(
            `request was not called: ${nameOf(requested)} changed during the run: it is ${was.state} with labels ` +
              `[${was.labels.join(', ')}] and Assignees [${was.assignees.join(', ')}]`,
          );
          return;
        }
        const preview = await call('request-preview', 'request', args, [requested]);
        if (!preview) return;
        const previewed = await requestRead(() => true);
        if (!previewed) return;
        const verdict = requestPreviewProblems(preview, requested, owner);
        fail('request', args, verdict.problems);
        const moved = lost(previewed);
        if (moved === undefined) fail('request', args, requestUnchangedProblems(was, previewed, requested));
        const gate = confirmGate(verdict, moved);
        if (gate.notReached !== undefined) notReached.push(`the confirmed request was not sent: ${gate.notReached}`);
        if (!gate.send) return;

        const confirm = { ...args, confirm: true };
        const answer = await call('request-apply', 'request', confirm, [requested]);
        const now = await requestRead(
          (r) => r.labels.includes('request') && r.assignees.length > 0 && r.sameTitle.includes(requested.number),
        );
        // The fixture may have been closed after the preview, so the confirm filed or took another Issue.
        const named = answer?.structuredContent?.issue;
        const others = new Set(now?.sameTitle);
        if (typeof named === 'number') others.add(named);
        others.delete(requested.number);
        for (const n of others) {
          fail('request', confirm, [
            `${repo}#${n} was taken instead of ${nameOf(requested)}; got ${answer ? answerQuote(answer) : 'no answer'}`,
          ]);
          await retire(n);
        }
        if (!answer || !now) return;
        const after = lost(now);
        if (after !== undefined) {
          notReached.push(after);
          return;
        }
        fail('request', confirm, requestAppliedProblems(answer, requested, now, owner));
      };
      await request();

      for (const n of filed) {
        try {
          await close(base, repo, n);
        } catch (error) {
          ctx.log(`${ID}: could not close ${repo}#${n}: ${message(error)}`);
        }
      }
      return done();
    },
  };
}
