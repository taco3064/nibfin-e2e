// Proposal R14.24 and R14.25: the staging Worker's MCP doc tools and token usage tools. A search for a
// heading word of the public website's `llms-full.txt` answers that section, and reading its page gives
// the file's text. `usage_summary` refuses a period over 7 days and answers one of exactly 7 days; the
// usage-marked comment the test owner writes on a paused fixture Issue is counted nowhere (R4.60).
// A second, scripted fixture Issue makes Core write a usage comment the summary counts, so the counted-Issue
// check is judged on a freshly reset sandbox (the scripted run leaves zero tokens; no AI runs).
// The tools' guidance to the model is not judged (R14.26, R8.15).
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, redact, withNote } from '../lib/check.ts';
import { close, issueState } from '../lib/fixture.ts';
import { slotProblem } from '../lib/hold.ts';
import { readHostStatus } from '../lib/host-status.ts';
import { kitFor } from '../lib/issue-kit.ts';
import { createKit } from '../lib/kit.ts';
import type { Kit } from '../lib/kit.ts';
import { createMcpClient } from '../lib/mcp.ts';
import type { McpTool, McpToolAnswer } from '../lib/mcp.ts';
import { remoteReads, remoteWait } from '../lib/waits.ts';
import { hideRepos } from '../management/status-view-checks.ts';
import type { RepoNames } from '../management/status-view-checks.ts';
import {
  DOCS_TOOLS,
  USAGE_TOOLS,
  coreUsageComment,
  countedFixtureBody,
  docsFileUrl,
  forgedUsageComment,
  issueEmptyProblems,
  issueUsageProblems,
  listProblems,
  parseDocsFile,
  queryFor,
  readProblems,
  refusedPeriodProblems,
  searchProblems,
  siteRoot,
  summaryProblems,
} from './docs-usage-checks.ts';
import type { DocsFile, DocsQuery, DocsVerdict, SummaryExpected, TopIssue, UsageCommentRead } from './docs-usage-checks.ts';
import { quote } from './issue-card-checks.ts';

const ID = 'mcp-docs-usage';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** The Worker keeps its copy of the docs file for 300 s, so a site deploy may show late. */
const DOCS_LAG_MS = 6 * MIN;
const DOCS_READ_MS = 30_000;
const FETCH_MS = 60_000;
/** The most `usage_summary` calls that follow an incomplete answer's cursor. */
const CURSOR_CALLS = 3;
/** Searched when the public file cannot give a word. */
const ANY_WORD = 'nibfin';
/** How long after filing the counted fixture Core's usage comment is waited for, and how often it is read. */
const COUNTED_WAIT_MS = 8 * MIN;
const COUNTED_READ_MS = 15_000;
const BODY = 'A fixture of the release gate for the MCP token usage tools. It asks for no work.';
const MODEL_NOTE = "the tool descriptions' guidance to the model is not judged (R14.26)";
const NO_CURSOR_NOTE = 'the over-limit cursor is not exercised: no deterministic trigger exists';
const CURSOR_NOTE = 'the over-limit cursor was exercised: a summary answered incomplete';

type Json = Record<string, unknown>;

/** `clock` replaces the wait's time source; tests only. */
export function mcpDocsUsage(host: HostServices, clock: Partial<Pick<Kit, 'now' | 'sleep'>> = {}): Scenario {
  return {
    id: 'mcp-docs-usage',
    rules: ['R14.24', 'R14.25'],
    platforms: ['linux'],
    requires: ['nibfin'],
    limitMs: 12 * MIN,
    async run(ctx: RunContext) {
      let token: string;
      try {
        token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
      } catch (error) {
        return precondition(message(error));
      }
      const client = createMcpClient({ fetch: host.fetch, workerUrl: STAGING_WORKER_URL, token, signal: ctx.signal });

      // Before any write, so a Worker that refuses the token leaves the sandbox as it was.
      let tools: McpTool[];
      try {
        await client.initialize();
        tools = await client.listTools();
      } catch (error) {
        throwIfAborted(ctx.signal);
        return precondition(`the MCP session did not open (mcp-auth judges R14.27): ${message(error)}`);
      }

      const { execution: repo, peer } = ctx.sandbox;
      // The Worker may name the owner's other repositories, which must not reach a report.
      const repos: RepoNames = {
        owner: repo.split('/')[0] as string,
        nameable: new Set([repo, peer].map((r) => r.toLowerCase())),
        seen: new Set(),
      };
      const sample = (name: string, source: string, data: unknown) =>
        ctx.sample?.(`${ID}-${name}`, source, hideRepos(JSON.stringify(data), repos));
      const names = tools.map((t) => t.name);
      sample('tools', 'tools/list', names);

      const c = new Check();
      const notReached: string[] = [];
      let sawPartial = false;
      for (const p of listProblems(tools, DOCS_TOOLS)) c.fail('R14.24', p);
      for (const p of listProblems(tools, USAGE_TOOLS)) c.fail('R14.25', p);
      const listed = (tool: string, part: string) => {
        if (names.includes(tool)) return true;
        notReached.push(`${part} was not run: tools/list does not name ${tool}`);
        return false;
      };
      /** One tool call; a throw is a failure of the rule that names the call. */
      const call = async (rule: string, tool: string, args: Json): Promise<McpToolAnswer | undefined> => {
        try {
          return await client.callTool(tool, args);
        } catch (error) {
          throwIfAborted(ctx.signal);
          c.unjudged(rule, `${tool} ${quote(args)}: ${message(error)}`);
          return undefined;
        }
      };
      const fail = (rule: string, tool: string, args: Json, problems: string[]) => {
        for (const p of problems) c.fail(rule, `${tool} ${quote(args)}: ${p}`);
      };

      const base = { ...createKit(host, ctx), ...clock };

      // ---- the counted fixture: a scripted Job whose usage comment the summary counts ----
      // Filed first so its Job runs while the docs are compared.
      let counted: { number: number; url: string; filedAt: number } | undefined;
      if (names.includes('usage_summary') && names.includes('issue_usage')) {
        try {
          const slots = slotProblem(await readHostStatus(base.ghNibfin));
          if (slots) notReached.push(`a counted Issue's usage was not judged: the counted fixture needs every Runner slot on scripted (${slots})`);
          else {
            const issue = await kitFor(ctx).file(repo, {
              scenario: ID,
              title: 'Counted usage fixture',
              body: countedFixtureBody(),
              labels: ['scope'],
              assignees: [await ctx.ownerLogin()],
            });
            ctx.defer(() => close(base, repo, issue.number));
            counted = { number: issue.number, url: issue.html_url, filedAt: base.now() };
          }
        } catch (error) {
          throwIfAborted(ctx.signal);
          notReached.push(`a counted Issue's usage was not judged: the counted fixture was not filed: ${message(error)}`);
        }
      }

      // ---- the docs ----
      /** The public docs file, read without any credential; why not, else. */
      const publicDocs = async (): Promise<{ text: string; parsed: DocsFile } | { why: string }> => {
        try {
          const res = await host.fetch(docsFileUrl, { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(FETCH_MS)]) });
          if (!res.ok) return { why: `${docsFileUrl} answered ${res.status}` };
          const text = await res.text();
          const parsed = parseDocsFile(text);
          return parsed.pages.length ? { text, parsed } : { why: `${docsFileUrl} holds no page` };
        } catch (error) {
          throwIfAborted(ctx.signal);
          return { why: `${docsFileUrl} could not be read: ${message(error)}` };
        }
      };

      /** One search and one read, both held against the public file as it is read now. */
      const docsRound = async () => {
        const skipped: string[] = [];
        const judged: { tool: string; args: Json; verdict: DocsVerdict }[] = [];
        const file = await publicDocs();
        let parsed: DocsFile | undefined;
        let expected: DocsQuery | undefined;
        if ('why' in file) skipped.push(`the docs were not compared with the public file: ${file.why}`);
        else {
          parsed = file.parsed;
          expected = queryFor(file.text, parsed);
          if (!expected) skipped.push('the search was not compared: the public file has no anchored heading with a word');
        }

        let found: string | undefined;
        let offSite = false;
        if (names.includes('docs_search')) {
          const args = { query: expected?.word ?? ANY_WORD };
          const answer = await call('R14.24', 'docs_search', args);
          if (answer) {
            judged.push({ tool: 'docs_search', args, verdict: searchProblems(answer, expected, parsed) });
            const results = answer.structuredContent?.results;
            const list = Array.isArray(results) ? (results as (Json | null)[]) : [];
            sample('search', 'docs_search', {
              query: args.query,
              results: list.map((r) => ({ url: r?.url, title: r?.title, heading: r?.heading })),
            });
            const urls = list.flatMap((r) => (typeof r?.url === 'string' ? [r.url] : []));
            offSite = urls.some((u) => !u.startsWith(siteRoot));
            found = urls[0]?.split('#')[0];
          }
        }

        // A Worker whose docs are another site's has other pages, so its own first result is read.
        const compared = offSite ? undefined : parsed?.pages.find((p) => p.url === expected?.page);
        const path = compared?.url ?? found;
        if (names.includes('docs_read')) {
          if (path === undefined) skipped.push('the page was not read: neither the public file nor the search names one');
          else {
            const args = { path };
            const answer = await call('R14.24', 'docs_read', args);
            if (answer) {
              judged.push({ tool: 'docs_read', args, verdict: readProblems(answer, compared) });
              const d = answer.structuredContent ?? {};
              sample('read', 'docs_read', {
                url: d.url,
                title: d.title,
                total_lines: d.total_lines,
                content_length: typeof d.content === 'string' ? d.content.length : null,
              });
              if (offSite && parsed) skipped.push(`the page read was not compared with the public file: the results are off ${siteRoot}`);
            }
          }
        }
        return { judged, skipped };
      };

      listed('docs_search', 'the docs search');
      listed('docs_read', 'the page read');
      if (DOCS_TOOLS.some((t) => names.includes(t))) {
        const rounds = await remoteReads(base, DOCS_LAG_MS, DOCS_READ_MS, docsRound, (r) =>
          r.judged.every((j) => !j.verdict.differs),
        );
        const last = (rounds.at(-1) as (typeof rounds)[number]).value;
        notReached.push(...last.skipped);
        for (const { tool, args, verdict } of last.judged) {
          fail('R14.24', tool, args, verdict.problems);
          notReached.push(...verdict.notReached);
        }
      }

      // ---- the usage ----
      const summaryListed = listed('usage_summary', 'the period refusal and the summary');
      const issueListed = listed('issue_usage', "one Issue's usage");
      const forged = forgedUsageComment(kitFor(ctx).tag);
      let fixture: { number: number; url: string } | undefined;
      let commentUrl: string | undefined;
      if (summaryListed || issueListed) {
        try {
          const issue = await kitFor(ctx).file(repo, { scenario: ID, title: 'Usage fixture', body: BODY, labels: ['pause'] });
          ctx.defer(() => close(base, repo, issue.number));
          fixture = { number: issue.number, url: issue.html_url };
          const { data } = await ctx.github.rest<{ html_url: string }>(
            'POST',
            `/repos/${repo}/issues/${issue.number}/comments`,
            { body: forged.body },
          );
          commentUrl = data.html_url;
        } catch (error) {
          throwIfAborted(ctx.signal);
          notReached.push(`the forged usage comment was not written: ${message(error)}`);
        }
      }

      // Wait for Core's usage comment on the counted fixture, so the summary has an Issue to count.
      let coreComment: { url: string; updatedAt: string } | undefined;
      if (counted && summaryListed) {
        const at = counted;
        let closed = false;
        try {
          const found = await remoteWait(
            base,
            `Core's usage comment on ${repo}#${at.number}`,
            Math.max(0, at.filedAt + COUNTED_WAIT_MS - base.now()),
            COUNTED_READ_MS,
            async () => {
              const read = coreUsageComment(await base.github.list<UsageCommentRead>(`/repos/${repo}/issues/${at.number}/comments`));
              if (read) return read;
              const { data } = await ctx.github.rest<{ state: string }>('GET', `/repos/${repo}/issues/${at.number}`);
              if (data.state !== 'open') {
                closed = true;
                return { url: '', updatedAt: '' };
              }
              return undefined;
            },
          );
          if (closed)
            notReached.push(`a counted Issue's usage was not judged: ${repo}#${at.number} was closed before Core wrote its usage comment`);
          else coreComment = found;
        } catch (error) {
          throwIfAborted(ctx.signal);
          notReached.push(
            `a counted Issue's usage was not judged: Core wrote no usage comment on ${repo}#${at.number} within ` +
              `${COUNTED_WAIT_MS / MIN} min of filing it (${message(error)}); ${await issueState(base, repo, at.number)}`,
          );
        }
      }

      let top: TopIssue | undefined;
      let summaryAt = 0;
      let lastComplete: boolean | undefined;
      if (summaryListed) {
        const untilMs = base.now() + MIN;
        const until = new Date(untilMs).toISOString();

        const over = { repo, since: new Date(untilMs - 7 * DAY - 1_000).toISOString(), until };
        const refused = await call('R14.25', 'usage_summary', over);
        if (refused) fail('R14.25', 'usage_summary', over, refusedPeriodProblems(refused));

        const expected: SummaryExpected = {
          repo,
          since: new Date(untilMs - 7 * DAY).toISOString(),
          until,
          ...(fixture && commentUrl !== undefined
            ? { forged: { provider: forged.provider, model: forged.model, issueUrl: fixture.url } }
            : {}),
        };
        let args: Json = { repo, since: expected.since, until };
        summaryAt = base.now();
        for (let n = 0; n <= CURSOR_CALLS; n++) {
          const answer = await call('R14.25', 'usage_summary', args);
          if (!answer) break;
          const d = answer.structuredContent ?? {};
          sample(`summary-${n + 1}`, 'usage_summary', d);
          fail('R14.25', 'usage_summary', args, summaryProblems(answer, expected));
          const first = Array.isArray(d.top_tokens) ? (d.top_tokens[0] as TopIssue | undefined) : undefined;
          if (first && typeof first.url === 'string') top ??= first;
          lastComplete = d.complete !== false;
          if (d.complete !== false || typeof d.next_cursor !== 'string') break;
          sawPartial = true;
          args = { repo, cursor: d.next_cursor };
        }
      }

      if (issueListed) {
        if (fixture && commentUrl !== undefined) {
          const args = { repo, issue: fixture.number };
          const answer = await call('R14.25', 'issue_usage', args);
          if (answer) {
            sample('issue', 'issue_usage', answer.structuredContent ?? {});
            try {
              const { data } = await ctx.github.rest<{ state: string; labels: { name: string }[] }>(
                'GET',
                `/repos/${repo}/issues/${fixture.number}`,
              );
              const labels = data.labels.map((l) => l.name);
              if (data.state !== 'open' || !labels.includes('pause'))
                notReached.push(
                  `the fixture's usage was not judged: ${repo}#${fixture.number} is ${data.state} with labels ` +
                    `[${labels.join(', ')}], changed during the run`,
                );
              else fail('R14.25', 'issue_usage', args, issueEmptyProblems(answer, fixture, commentUrl));
            } catch (error) {
              throwIfAborted(ctx.signal);
              notReached.push(`${repo}#${fixture.number} was not read from GitHub: ${message(error)}`);
            }
          }
        }
        if (!top) {
          if (!summaryListed)
            notReached.push("a counted Issue's usage was not judged: usage_summary is not listed, so no counted Issue was named");
          else if (coreComment && lastComplete === true)
            c.fail(
              'R14.25',
              `usage_summary counted no Issue in the period although the usage comment Core updated on ${counted?.url} ` +
                `(updated ${coreComment.updatedAt}) lies in it`,
            );
          else if (coreComment && lastComplete === false)
            notReached.push(
              `a counted Issue's usage was not judged: the summary stayed incomplete after ${CURSOR_CALLS} cursor calls and named no Issue`,
            );
          // Otherwise the counted fixture's own entry above says why there was none, or a failed call is already judged.
        } else {
          const args = { repo, issue: top.number };
          const answer = await call('R14.25', 'issue_usage', args);
          if (answer) {
            sample('issue-counted', 'issue_usage', answer.structuredContent ?? {});
            const verdict = issueUsageProblems(answer, top, summaryAt);
            fail('R14.25', 'issue_usage', args, verdict.problems);
            notReached.push(...verdict.notReached);
          }
        }
      }

      for (const f of [fixture, counted]) {
        if (!f) continue;
        try {
          await close(base, repo, f.number);
        } catch (error) {
          ctx.log(redact(`${ID}: could not close ${repo}#${f.number}: ${message(error)}`));
        }
      }
      const out = withNote(
        outcomeOf(
          c,
          notReached,
          "docs_search finds a section of the public docs and docs_read returns its page's text; usage_summary " +
            'refuses a period over 7 days and answers 7 days in token counts; the forged usage comment is not counted',
        ),
        [MODEL_NOTE, sawPartial ? CURSOR_NOTE : NO_CURSOR_NOTE].join('; '),
      );
      return { ...out, reason: hideRepos(out.reason, repos) };
    },
  };
}
