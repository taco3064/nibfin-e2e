// Proposal R14.32: without an Authorization header the staging Worker's /mcp answers the handshake,
// tools/list (the same tools as signed in), the resources methods (the same data as signed in) and the
// doc tools. A method the server does not support gets method not found, signed in or not. Everything
// else gets 401 with the sign-in metadata URL, not marked invalid_token; an invalid token gets 401 on
// every method. The scenario only reads, and the calls it expects to be refused would change nothing if
// the Worker took them.
import { throwIfAborted } from '../../src/abort.ts';
import { STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, message, precondition, withNote } from '../lib/check.ts';
import { McpAnswerError, createMcpClient, initializeMessage } from '../lib/mcp.ts';
import type { McpAnswer, McpMessage, McpTool, McpToolAnswer } from '../lib/mcp.ts';
import {
  compareResource,
  compareTools,
  judgeInvalid,
  judgeOpen,
  judgeRefused,
  judgeResource,
  judgeUnsupported,
  listed,
} from './anonymous-checks.ts';
import type { Finding, ResourceField } from './anonymous-checks.ts';
import { invalidUserToken } from './auth.ts';
import { siteRoot } from './docs-usage-checks.ts';

const RULE = 'R14.32';
const EXPIRED_NOTE = "the expired-token part of R14.32 is not exercised: the gate's App user token does not expire";
const LINKS_NOTE = 'the two tool lists differed only in card links, which are not judged';
/** Searched without sign-in; the documentation is sure to name the product. */
const QUERY = 'nibfin';
/** A method no MCP server supports. It is no notification, so it is sent as a request with an id. */
const UNSUPPORTED = 'nibfin-e2e/unsupported';
/** Read when `resources/list` names no resource, to see that the method is open all the same. */
const NO_RESOURCE = 'ui://nibfin-e2e/none';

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
      const thrown = (what: string, error: unknown) => {
        throwIfAborted(ctx.signal);
        const finding = error instanceof McpAnswerError ? judgeOpen(error.answer) : undefined;
        if (finding) record(finding);
        else c.unjudged(RULE, `${what}: ${message(error)}`);
      };
      /** One POST through the client without a token; `bearer` is the invalid token of the calls that carry one. */
      const send = async (msg: McpMessage, bearer?: string): Promise<McpAnswer | undefined> => {
        const who = bearer === undefined ? 'without sign-in' : 'with an invalid token';
        try {
          const a = await anonymous.post(msg, bearer === undefined ? {} : { bearer });
          statuses.push(`${a.call} ${who}: ${a.status}${a.wwwAuthenticate === undefined ? '' : ` ${a.wwwAuthenticate}`}`);
          return a;
        } catch (error) {
          thrown(who, error);
          return undefined;
        }
      };
      /** One such POST, judged. */
      const post = async (msg: McpMessage, judge: (a: McpAnswer) => Finding | undefined, bearer?: string) => {
        const a = await send(msg, bearer);
        if (a) record(judge(a));
      };
      let session: Promise<unknown> | undefined;
      /** The signed-in client, initialized on first need; every check that needs it gets the same failure. */
      const withToken = async () => {
        await (session ??= signedIn.initialize());
        return signedIn;
      };
      /** A signed-in call that did not answer: it shows nothing about the rule. */
      const notRead = (what: string, error: unknown) => {
        throwIfAborted(ctx.signal);
        c.unjudged(RULE, `${what} was not read: ${message(error)}`);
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
          const { problems, linksOnly } = compareTools(open, await (await withToken()).listTools());
          for (const p of problems) c.fail(RULE, p);
          if (linksOnly) notes.push(LINKS_NOTE);
        } catch (error) {
          notRead('the signed-in tool list to compare with', error);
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

      // ---- the resources ----
      /**
       * A resources method without sign-in and then signed in; returns what it listed without sign-in.
       * A difference is compared once more at once, because a single failed fetch or a new publication
       * of the view between the two reads breaks no rule.
       */
      const resource = async (msg: McpMessage, field: ResourceField): Promise<unknown[] | undefined> => {
        let items: unknown[] | undefined;
        for (let attempt = 1; ; attempt++) {
          const a = await send(msg);
          if (!a) return items;
          items = listed(a, field);
          const finding = judgeResource(a, field);
          if (finding) {
            record(finding);
            return items;
          }
          let compared: ReturnType<typeof compareResource>;
          try {
            compared = compareResource(a, await (await withToken()).post(msg), field);
          } catch (error) {
            notRead(`the signed-in ${msg.method} to compare with`, error);
            return items;
          }
          if (compared === 'refused') {
            const too = a.reply?.error ? ' too' : '';
            notes.push(`the contents of ${msg.method} were not compared: the signed-in call was refused${too}`);
          } else if (compared?.judged && attempt === 1) continue;
          else record(compared);
          return items;
        }
      };
      const resources = await resource({ method: 'resources/list' }, 'resources');
      await resource({ method: 'resources/templates/list' }, 'resourceTemplates');
      const named = (resources?.[0] as { uri?: unknown } | null | undefined)?.uri;
      const readResource = { method: 'resources/read', params: { uri: typeof named === 'string' ? named : NO_RESOURCE } };
      await resource(readResource, 'contents');

      // ---- an unsupported method ----
      await post({ method: UNSUPPORTED }, (a) => judgeUnsupported(a, false));
      try {
        record(judgeUnsupported(await (await withToken()).post({ method: UNSUPPORTED }), true));
      } catch (error) {
        notRead(`the signed-in ${UNSUPPORTED}`, error);
      }

      // ---- what needs sign-in ----
      await post(toolCall('whoami', {}), (a) => judgeRefused(a, STAGING_WORKER_URL));

      // ---- an invalid token ----
      const bearer = invalidUserToken();
      for (const msg of [
        initializeMessage(),
        { method: 'notifications/initialized' },
        { method: 'ping' },
        { method: 'tools/list' },
        toolCall('docs_search', { query: QUERY }),
        toolCall('docs_read', { path }),
        { method: 'resources/list' },
        { method: 'resources/templates/list' },
        readResource,
        { method: UNSUPPORTED },
      ])
        await post(msg, judgeInvalid, bearer);

      ctx.sample?.('mcp-anonymous-statuses', 'POST /mcp', statuses.join('\n'));
      return withNote(
        c.outcome(
          'without sign-in, /mcp answers initialize, ping, the same tools/list as signed in, the resources methods ' +
            'as signed in and the doc tools, and gives 401 with the sign-in metadata URL, not marked invalid_token, ' +
            'to whoami; an unsupported method gets method not found, signed in or not; an invalid token gets 401',
        ),
        notes.join('; '),
      );
    },
  };
}
