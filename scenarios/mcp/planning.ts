// Proposal R14.18: what the staging Worker's `/mcp` owns of planning in a chat. `scope_guide` answers the
// Scope skill and the Shape Investigation section of the Worker's build; `publish_plan` refuses a manifest
// that fails one of its checks; `publish_apply` publishes a valid one, each Issue with `Plan: <id>`, and a
// rerun finds those Issues again. The published automatic Issue stays blocked by the manual one, so no Job
// starts. The model's Plan and the client's confirmation are not judged (R8.15).
import { throwIfAborted } from '../../src/abort.ts';
import { NIBFIN_CORE_SLUG, STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, redact, withNote } from '../lib/check.ts';
import { close } from '../lib/fixture.ts';
import { readFile } from '../lib/github.ts';
import { kitFor } from '../lib/issue-kit.ts';
import { createKit } from '../lib/kit.ts';
import { createMcpClient } from '../lib/mcp.ts';
import type { McpTool, McpToolAnswer } from '../lib/mcp.ts';
import { remoteReads } from '../lib/waits.ts';
import { hideRepos } from '../management/status-view-checks.ts';
import type { RepoNames } from '../management/status-view-checks.ts';
import { answerQuote, quote } from './issue-card-checks.ts';
import {
  UNASSIGNABLE_LOGIN,
  assigneeCase,
  blockerCase,
  cycleCase,
  duplicateCase,
  guideProblems,
  listProblems,
  manifestFor,
  numberOf,
  planIdOf,
  previewProblems,
  publishedProblems,
  readBackProblems,
  refusalProblems,
  repositoryCase,
  rerunProblems,
  sectionsCase,
  unregisteredCandidate,
  urlsOf,
} from './planning-checks.ts';
import type {
  GuideFiles,
  IssueRead,
  ListedIssue,
  Manifest,
  OwnerRepo,
  PublishedReads,
  RefusalCase,
} from './planning-checks.ts';

const ID = 'mcp-planning';
const MIN = 60_000;
/** How long GitHub's reads may lag a write before the read is judged. */
const LAG_MS = 30_000;
const LAG_READ_MS = 3_000;
/** The most `publish_apply` calls of one publication: the first and four after a `partial` answer. */
const APPLY_CALLS = 5;
const BODY = 'A fixture of the release gate for the MCP publish tools. It asks for no work.';
const MODEL_NOTE =
  "the model's feasibility and Plan work, the PLAN_READY conclusion and the client's confirmation are not " +
  'judged (R14.18, R8.15)';
const PARTIAL_NOTE = 'a publication failing part-way is not exercised: no deterministic trigger exists';
const READ_TOOLS_NOTE = "the read tools' own answers are not judged; only that they are listed read-only";

type Json = Record<string, unknown>;
type OwnIssue = ListedIssue & IssueRead;

export function mcpPlanning(host: HostServices): Scenario {
  return {
    id: 'mcp-planning',
    rules: ['R14.18'],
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
      // The Worker and GitHub also name the owner's other repositories, which must not reach a report.
      const repos: RepoNames = {
        owner: repo.split('/')[0] as string,
        nameable: new Set([repo, peer].map((r) => r.toLowerCase())),
        seen: new Set(),
      };
      const sample = (name: string, source: string, text: string) =>
        ctx.sample?.(`${ID}-${name}`, hideRepos(source, repos), hideRepos(text, repos));
      const names = tools.map((t) => t.name);
      sample('tools', 'tools/list', JSON.stringify(names));

      const c = new Check();
      const notReached: string[] = [];
      let sawPartial = false;
      const summary =
        "scope_guide answers the Scope skill of the Worker's build; publish_plan refuses each invalid manifest; " +
        'publish_apply publishes the valid one with its plan id, as GitHub then reads, and a rerun finds those Issues';
      const done = () => {
        const notes = [MODEL_NOTE, ...(sawPartial ? [] : [PARTIAL_NOTE]), READ_TOOLS_NOTE];
        const out = withNote(outcomeOf(c, notReached, summary), notes.join('; '));
        return { ...out, reason: hideRepos(out.reason, repos) };
      };
      for (const p of listProblems(tools)) c.fail('R14.18', p);

      const unreached = (what: string, error: unknown) => {
        throwIfAborted(ctx.signal);
        notReached.push(`${what}: ${message(error)}`);
      };
      const fail = (what: string, problems: string[]) => {
        for (const p of problems) c.fail('R14.18', `${what}: ${p}`);
      };
      /** One tool call, its data sampled; a throw is a failure that names the call. */
      const call = async (name: string, what: string, tool: string, args: Json) => {
        try {
          const a = await client.callTool(tool, args);
          if (a.structuredContent && tool !== 'scope_guide') sample(name, what, JSON.stringify(a.structuredContent));
          return a;
        } catch (error) {
          throwIfAborted(ctx.signal);
          c.unjudged('R14.18', `${what}: ${message(error)}`);
          return undefined;
        }
      };

      // ---- the guide ----
      const guide = async () => {
        if (!names.includes('scope_guide')) {
          notReached.push('the guide was not read: tools/list does not name scope_guide');
          return;
        }
        const answer = await call('guide', 'scope_guide', 'scope_guide', {});
        if (!answer) return;
        const data = answer.structuredContent ?? {};
        const length = (v: unknown) => (typeof v === 'string' ? v.length : null);
        // Only the build and the lengths: the texts are long and are compared here.
        sample(
          'guide',
          'scope_guide',
          JSON.stringify({
            build: data.build,
            scope_skill: length(data.scope_skill),
            shape_investigation: length(data.shape_investigation),
            writing_rules: length(data.writing_rules),
            chat_steps: length(data.chat_steps),
          }),
        );
        let files: GuideFiles | undefined;
        const build = data.build;
        if (typeof build === 'string' && /^[0-9a-f]{40}$/.test(build)) {
          try {
            const read = async (path: string) => {
              const file = await readFile(ctx.github, NIBFIN_CORE_SLUG, path, build);
              if (!file) throw new Error(`${NIBFIN_CORE_SLUG} has no ${path} at ${build}`);
              return file.text;
            };
            files = { scope: await read('skills/scope/SKILL.md'), shape: await read('skills/shape/SKILL.md') };
          } catch (error) {
            unreached('the guide was not compared with nibfin-core at its build', error);
          }
        } else if (!answer.isError && !answer.error) {
          notReached.push(`the guide was not compared with nibfin-core: its build is ${quote(build)}, not a commit`);
        }
        fail('scope_guide', guideProblems(answer, files));
      };
      await guide();

      if (!names.includes('publish_plan')) {
        notReached.push('the refusals and the publication were not run: tools/list does not name publish_plan');
        return done();
      }

      const base = createKit(host, ctx);
      const k = kitFor(ctx);
      const owner = await ctx.ownerLogin();
      const valid = manifestFor({ plan: `e2e-${ID}-${k.tag}`, repo, owner, tag: k.tag });
      const titles = valid.issues.map((i) => i.title);

      const issueOf = async (n: number) => (await ctx.github.rest<IssueRead>('GET', `/repos/${repo}/issues/${n}`)).data;
      const labelsOf = (i: IssueRead) => i.labels.map((l) => l.name);
      /** The newest page of the owner's Issues in the execution sandbox. */
      const ownIssues = async (state: 'open' | 'all'): Promise<OwnIssue[]> => {
        const { data } = await ctx.github.rest<OwnIssue[]>(
          'GET',
          `/repos/${repo}/issues?creator=${encodeURIComponent(owner)}&state=${state}&sort=created&direction=desc&per_page=100`,
        );
        return data.filter((i) => !i.pull_request);
      };

      // ---- the fixtures ----
      const hold = await k.file(repo, { scenario: ID, title: 'Planned blocker fixture', body: BODY, labels: ['pause'] });
      const holdName = `${repo}#${hold.number} (hold)`;
      ctx.defer(() => close(base, repo, hold.number));
      // A publication that throws or is unconfirmed may not name what it created, so the plan line finds it.
      ctx.defer(async () => {
        const mine = (await ownIssues('open')).filter((i) => planIdOf(i.body) === valid.plan);
        const scoped = (i: OwnIssue) => labelsOf(i).includes('scope');
        for (const i of [...mine.filter(scoped), ...mine.filter((x) => !scoped(x))]) await close(base, repo, i.number);
      });

      /** The owner's repository to plan into that the Worker has not registered; why not, else. */
      const unregistered = async (): Promise<string | undefined> => {
        const skip = (why: string) => {
          notReached.push(`the unregistered Repository refusal was not run: ${why}`);
          return undefined;
        };
        try {
          if (!names.includes('view_hosts')) return skip('tools/list does not name view_hosts');
          const owned = await ctx.github.list<OwnerRepo>('/user/repos?affiliation=owner');
          const view = await client.callTool('view_hosts', { org: repos.owner });
          const data = view.structuredContent;
          if (view.isError || !data) return skip(`view_hosts answered ${answerQuote(view)}`);
          sample('hosts', 'view_hosts', JSON.stringify(data));
          if (data.reposError !== undefined) return skip(`view_hosts has reposError ${quote(data.reposError)}`);
          if (!Array.isArray(data.repos)) return skip(`view_hosts has repos ${quote(data.repos)}`);
          const registered = data.repos.flatMap((r) => {
            const name = (r as Json | null)?.repo;
            return typeof name === 'string' ? [name] : [];
          });
          return (
            unregisteredCandidate(owned, registered, [repo, peer]) ??
            skip('the owner has no other writable repository with Issues that is unregistered')
          );
        } catch (error) {
          throwIfAborted(ctx.signal);
          return skip(message(error));
        }
      };

      // ---- the refusals: each one read-only call ----
      const refuse = async ({ name, manifest, expected }: RefusalCase, fixture?: string) => {
        const what = `publish_plan, ${name} case${fixture ? ` with ${fixture}` : ''}`;
        const answer = await call(`refusal-${name}`, what, 'publish_plan', { manifest });
        if (!answer) return;
        const verdict = refusalProblems(answer, expected);
        fail(what, verdict.problems);
        for (const why of verdict.notReached) notReached.push(`the ${name} refusal was not reached: ${why}`);
      };

      const candidate = await unregistered();
      await refuse(sectionsCase(valid));
      try {
        const assignable = await ctx.github.rest('GET', `/repos/${repo}/assignees/${UNASSIGNABLE_LOGIN}`, undefined, [404]);
        if (assignable.status === 404) await refuse(assigneeCase(valid));
        else notReached.push(`the assignee refusal was not run: ${UNASSIGNABLE_LOGIN} can be assigned in ${repo}`);
      } catch (error) {
        unreached(`whether ${UNASSIGNABLE_LOGIN} can be assigned in ${repo} was not read`, error);
      }
      if (candidate !== undefined) await refuse(repositoryCase(valid, candidate));
      await refuse(cycleCase(valid));
      try {
        const read = await issueOf(hold.number);
        if (read.state === 'open' && labelsOf(read).includes('pause'))
          await refuse(blockerCase(valid, `${repo}#${hold.number}`), holdName);
        else
          notReached.push(
            `the blocker refusal was not run: ${holdName} changed during the run: it is ${read.state} with labels ` +
              `[${labelsOf(read).join(', ')}]`,
          );
      } catch (error) {
        unreached(`${holdName} was not read from GitHub`, error);
      }

      // ---- publication, the rerun and the duplicate ----
      if (!names.includes('publish_apply')) {
        notReached.push('the publication was not run: tools/list does not name publish_apply');
        return done();
      }
      const published: number[] = [];
      /** Defers the close of each Issue an answer names. Cleanups run newest first: `b` before `a`. */
      const keep = (answer: McpToolAnswer) => {
        for (const url of urlsOf(answer).values()) {
          const n = numberOf(url, repo);
          if (n === undefined || published.includes(n)) continue;
          published.push(n);
          ctx.defer(() => close(base, repo, n));
        }
      };
      const titled = async () => (await ownIssues('all')).filter((i) => titles.includes(i.title));
      const present = (issues: OwnIssue[]) => issues.map((i) => `${repo}#${i.number} "${i.title}"`).join(', ');

      const publication = async () => {
        const args = { manifest: valid };
        const before = await titled();
        if (before.length) {
          notReached.push(`the publication was not run: ${present(before)} already has a planned title`);
          return;
        }
        const preview = await call('preview', 'publish_plan, valid manifest', 'publish_plan', args);
        if (!preview) return;
        fail('publish_plan, valid manifest', previewProblems(preview, valid));
        const written = await titled();
        if (written.length) fail('publish_plan, valid manifest', [`wrote ${present(written)}: a preview writes nothing`]);
        const hash = preview.structuredContent?.hash;
        if (typeof hash !== 'string') {
          notReached.push('publish_apply was not called: the preview gave no hash');
          return;
        }

        const apply = { ...args, hash };
        let answer: McpToolAnswer | undefined;
        for (let n = 1; n <= APPLY_CALLS; n++) {
          answer = await call(`apply-${n}`, 'publish_apply, valid manifest', 'publish_apply', apply);
          if (!answer) return;
          keep(answer);
          if (answer.structuredContent?.state !== 'partial') break;
          sawPartial = true;
          const left = answer.structuredContent.left;
          if (!Array.isArray(left) || !left.length)
            fail('publish_apply, valid manifest', [`answered partial with left ${quote(left)}`]);
        }
        if (!answer) return;
        const problems = publishedProblems(answer, valid.plan, repo);
        fail('publish_apply, valid manifest', problems);
        const urls = urlsOf(answer);
        const a = numberOf(urls.get('a'), repo);
        const b = numberOf(urls.get('b'), repo);
        if (answer.structuredContent?.state !== 'published' || a === undefined || b === undefined) {
          notReached.push('the read-back, the rerun and the duplicate refusal were not run: the plan was not published');
          return;
        }
        await afterPublication(valid, hash, urls, a, b);
      };

      /** The read-back of the published Issues, then the rerun and the duplicate refusal. */
      const afterPublication = async (manifest: Manifest, hash: string, urls: Map<string, string>, a: number, b: number) => {
        const read = async (): Promise<PublishedReads> => ({
          a: await issueOf(a),
          b: await issueOf(b),
          blockedBy: await ctx.github.list(`/repos/${repo}/issues/${b}/dependencies/blocked_by`),
        });
        const reads = await remoteReads(
          base,
          LAG_MS,
          LAG_READ_MS,
          read,
          (r) => !readBackProblems(r, manifest, urls).length,
        );
        const first = (reads.at(-1) as (typeof reads)[number]).value;
        const closed = [first.a, first.b].filter((i) => i.state !== 'open');
        if (closed.length) {
          notReached.push(
            `the read-back, the rerun and the duplicate refusal were not run: ${closed.map((i) => `${repo}#${i.number}`).join(' and ')} ` +
              'was closed during the run',
          );
          return;
        }
        fail('GitHub after publish_apply', readBackProblems(first, manifest, urls));

        /** Whether `a` and `b` are still as first read; a change by someone else stops what needs them. */
        const unchanged = async (what: string) => {
          const moved: string[] = [];
          for (const was of [first.a, first.b]) {
            const now = await issueOf(was.number);
            const same = [...labelsOf(now)].sort().join() === [...labelsOf(was)].sort().join();
            if (now.state !== 'open' || !same)
              moved.push(`${repo}#${now.number} is ${now.state} with labels [${labelsOf(now).join(', ')}]`);
          }
          if (moved.length) notReached.push(`${what} was not judged: ${moved.join('; ')}, changed during the run`);
          return !moved.length;
        };

        const rerun = async () => {
          const preview = await call('rerun-plan', 'publish_plan, rerun', 'publish_plan', { manifest });
          const applied = await call('rerun-apply', 'publish_apply, rerun', 'publish_apply', { manifest, hash });
          if (applied) keep(applied);
          // A manual Issue never gets `scope`, so this label is the rerun's own write.
          if (!labelsOf(first.a).includes('scope') && labelsOf(await issueOf(a)).includes('scope'))
            fail('the rerun', [`added scope to ${repo}#${a} (a), a manual Issue`]);
          else if (!(await unchanged('the rerun'))) return;
          if (preview && applied)
            fail('the rerun', rerunProblems(preview, applied, { manifest, hash, urls }, await ownIssues('all')));
        };
        if (await unchanged('the rerun')) await rerun();

        const now = await issueOf(a);
        if (now.state === 'open') await refuse(duplicateCase(manifest, first.a.html_url), `${repo}#${a} (a)`);
        else notReached.push(`the duplicate refusal was not run: ${repo}#${a} (a) was closed during the run`);
      };

      try {
        await publication();
      } catch (error) {
        unreached('the publication was not read from GitHub', error);
      }

      for (const n of [...published].reverse().concat(hold.number)) {
        try {
          await close(base, repo, n);
        } catch (error) {
          ctx.log(redact(`${ID}: could not close ${repo}#${n}: ${message(error)}`));
        }
      }
      return done();
    },
  };
}
