// Proposal R14.32: without an Authorization header the staging Worker's /mcp answers the handshake,
// tools/list (the same tools as signed in) and the doc tools, and answers 401 with the sign-in metadata
// URL to everything else; an invalid token gets 401 on every method. The scenario only reads, and the
// calls it expects to be refused would change nothing if the Worker took them.
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, message, precondition, withNote } from '../lib/check.ts';
import { McpAnswerError, createMcpClient, initializeMessage } from '../lib/mcp.ts';
import type { McpAnswer, McpMessage, McpTool, McpToolAnswer } from '../lib/mcp.ts';
import { compareTools, judgeInvalid, judgeOpen, judgeRefused } from './anonymous-checks.ts';
import type { Finding } from './anonymous-checks.ts';
import { invalidUserToken } from './auth.ts';
import { siteRoot } from './docs-usage-checks.ts';

const RULE = 'R14.32';
const EXPIRED_NOTE = "the expired-token part of R14.32 is not exercised: the gate's App user token does not expire";
const LINKS_NOTE = 'the two tool lists differed only in card links, which are not judged';
/** Searched without sign-in; the documentation is sure to name the product. */
const QUERY = 'nibfin';

const toolCall = (name: string, args: Record<string, unknown>): McpMessage => ({
  method: 'tools/call',
  params: { name, arguments: args },
});

export function mcpAnonymous(host: Pick<HostServices, 'env' | 'fetch'>): Scenario {
  return {
    id: 'mcp-anonymous',
    rules: [RULE],
    platforms: ['linux'],
    async run(ctx) {
      let token: string;
      try {
        token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
      } catch (error) {
        return precondition(message(error));
      }
      const options = { fetch: host.fetch, workerUrl: STAGING_WORKER_URL, signal: ctx.signal };
      const anonymous = createMcpClient({ ...options, token: null });
      const signedIn = createMcpClient({ ...options, token });
      const c = new Check();
      const statuses: string[] = [];
      const notes = [EXPIRED_NOTE];

      const record = (finding: Finding | undefined) => {
        if (!finding) return;
        if (finding.judged) c.fail(RULE, finding.problem);
        else c.unjudged(RULE, finding.problem);
      };
      /** A thrown call: an answer it carries is judged; anything else shows nothing about the rule. */
      const thrown = (what: string, error: unknown, judge: (a: McpAnswer) => Finding | undefined = judgeOpen) => {
        throwIfAborted(ctx.signal);
        const finding = error instanceof McpAnswerError ? judge(error.answer) : undefined;
        if (finding) record(finding);
        else c.unjudged(RULE, `${what}: ${message(error)}`);
      };
      /** One POST, judged; `bearer` is the invalid token of the calls that carry one. */
      const post = async (msg: McpMessage, judge: (a: McpAnswer) => Finding | undefined, bearer?: string) => {
        const who = bearer === undefined ? 'without sign-in' : 'with an invalid token';
        try {
          const a = await anonymous.post(msg, bearer === undefined ? {} : { bearer });
          statuses.push(`${a.call} ${who}: ${a.status}${a.wwwAuthenticate === undefined ? '' : ` ${a.wwwAuthenticate}`}`);
          record(judge(a));
        } catch (error) {
          thrown(who, error, judge);
        }
      };

      // ---- the handshake ----
      try {
        await anonymous.initialize();
      } catch (error) {
        thrown('the handshake without sign-in', error);
        // The notification was not sent, so it is sent here to be judged too.
        if (error instanceof McpAnswerError && error.answer.call === 'POST /mcp initialize')
          await post({ method: 'notifications/initialized' }, judgeOpen);
      }
      await post({ method: 'ping' }, judgeOpen);

      // ---- the tool list ----
      let open: McpTool[] | undefined;
      try {
        open = await anonymous.listTools();
      } catch (error) {
        thrown('tools/list without sign-in', error);
      }
      if (open) {
        ctx.sample?.('mcp-anonymous-tools', 'POST /mcp tools/list without sign-in', open.map((t) => t.name).join('\n'));
        try {
          await signedIn.initialize();
          const { problems, linksOnly } = compareTools(open, await signedIn.listTools());
          for (const p of problems) c.fail(RULE, p);
          if (linksOnly) notes.push(LINKS_NOTE);
        } catch (error) {
          throwIfAborted(ctx.signal);
          c.unjudged(RULE, `the signed-in tool list to compare with was not read: ${message(error)}`);
        }
      }

      // ---- the doc tools ----
      /** A doc tool without sign-in; its result when it is one, judged else. */
      const docs = async (name: string, args: Record<string, unknown>): Promise<McpToolAnswer | undefined> => {
        try {
          const a = await anonymous.callTool(name, args);
          if (a.error) record(judgeOpen({ call: a.call, status: a.status, start: a.start, empty: false, reply: { error: a.error } }));
          // A refusal by the tool does not show that sign-in was required; its content is mcp-docs-usage's.
          else if (a.isError) c.unjudged(RULE, `${a.call} without sign-in returned a tool refusal: ${a.start}`);
          else return a;
        } catch (error) {
          thrown(`${name} without sign-in`, error);
        }
        return undefined;
      };
      let path = siteRoot;
      const search = await docs('docs_search', { query: QUERY });
      if (search) {
        const results = search.structuredContent?.results;
        if (!Array.isArray(results) || !results.length)
          c.unjudged(RULE, `${search.call} without sign-in returned no list of results: ${search.start}`);
        else {
          const url = (results[0] as { url?: unknown } | null)?.url;
          if (typeof url === 'string') path = url.split('#')[0] as string;
        }
      }
      const read = await docs('docs_read', { path });
      const content = read?.structuredContent?.content;
      if (read && (typeof content !== 'string' || !content))
        c.unjudged(RULE, `${read.call} without sign-in returned no page content: ${read.start}`);

      // ---- what needs sign-in ----
      const refused = (a: McpAnswer) => judgeRefused(a, STAGING_WORKER_URL);
      await post(toolCall('whoami', {}), refused);
      await post({ method: 'resources/list' }, refused);

      // ---- an invalid token ----
      const bearer = invalidUserToken();
      for (const msg of [
        initializeMessage(),
        { method: 'notifications/initialized' },
        { method: 'ping' },
        { method: 'tools/list' },
        toolCall('docs_search', { query: QUERY }),
        toolCall('docs_read', { path }),
      ])
        await post(msg, judgeInvalid, bearer);

      ctx.sample?.('mcp-anonymous-statuses', 'POST /mcp', statuses.join('\n'));
      return withNote(
        c.outcome(
          'without sign-in, /mcp answers initialize, ping, the same tools/list as signed in and the doc tools, and ' +
            'gives 401 with the sign-in metadata URL to whoami and resources/list; an invalid token gets 401',
        ),
        notes.join('; '),
      );
    },
  };
}
