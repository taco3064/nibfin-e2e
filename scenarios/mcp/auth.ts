// Proposal R14.27: the Worker's /mcp takes the Nibfin App user token as a Bearer and answers 401 to an invalid one.
import { randomInt } from 'node:crypto';
import { NIBFIN_CORE_SLUG, STAGING_WORKER_URL, requireEnv } from '../../src/host/config.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, redact, withNote } from '../lib/check.ts';
import { createMcpClient, initializeMessage } from '../lib/mcp.ts';
import type { McpAnswer, McpToolAnswer } from '../lib/mcp.ts';

const RULE = 'R14.27';
const EXPIRED_NOTE = "the expired-token half of R14.27 is not exercised: the gate's App user token does not expire";
/** The tools the scenario calls, which `tools/list` must name. */
const CALLED_TOOLS = ['whoami', 'view_hosts'];
/** Fields of a `view_hosts` view that show a station, the queue or a record. */
const VIEW_FIELDS = ['stations', 'hosts', 'queue', 'jobs', 'summary', 'recent', 'records', 'repos'];

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The answer as a failure quotes it: the JSON-RPC error, the refusal's text or the start of the answer. */
function quoted(a: McpToolAnswer): string {
  if (a.error) return `the JSON-RPC error ${a.error.code}: ${redact(a.error.message).slice(0, 200)}`;
  if (a.isError) return `a refusal: ${redact(a.text).slice(0, 200)}`;
  return `a result: ${a.start}`;
}

export function judgeTools(names: string[]): string[] {
  const missing = CALLED_TOOLS.filter((t) => !names.includes(t));
  return missing.length ? [`tools/list does not name ${missing.join(' and ')}; it names ${names.join(', ') || 'no tool'}`] : [];
}

/** The accounts whose installations `whoami` says the token reaches; undefined when it gives no such list. */
export function reachedAccounts(a: McpToolAnswer): string[] | undefined {
  const installations = a.structuredContent?.installations;
  if (a.isError || !Array.isArray(installations)) return undefined;
  const logins = installations.map((i) => (i as { account?: { login?: unknown } } | null)?.account?.login);
  return logins.every((l): l is string => typeof l === 'string') ? logins : undefined;
}

export function judgeWhoami(a: McpToolAnswer, owner: string): string[] {
  if (a.isError) return [`${a.call} with the App user token returned ${quoted(a)}`];
  const problems: string[] = [];
  const login = a.structuredContent?.login;
  if (typeof login !== 'string' || !sameLogin(login, owner))
    problems.push(`${a.call} returned ${a.status} without the test account ${owner} as \`login\`: ${a.start}`);
  if (!reachedAccounts(a)?.some((account) => sameLogin(account, owner)))
    problems.push(`${a.call} returned ${a.status} without an installation on ${owner}: ${a.start}`);
  return problems;
}

/** Only the status is judged: the body of a 401 is the Worker's to choose. */
export function judgeUnauthorized(a: McpAnswer, bearer: string): string[] {
  return a.status === 401 ? [] : [`${a.call} with ${bearer} returned ${a.status}, not 401: ${a.start}`];
}

/** The refusal's code: from `structuredContent`, or else the start of its text. */
export function refusalCode(a: McpToolAnswer): string | undefined {
  if (a.error || !a.isError) return undefined;
  const code = a.structuredContent?.code;
  return typeof code === 'string' ? code : /^[A-Z][A-Z0-9_]*(?=:)/.exec(a.text)?.[0];
}

export function judgeNotInstalled(a: McpToolAnswer, account: string): string[] {
  const shown = VIEW_FIELDS.filter((f) => a.structuredContent?.[f] !== undefined);
  if (refusalCode(a) === 'NOT_INSTALLED' && !shown.length) return [];
  return [
    `${a.call} for ${account}, outside the token's installations, returned ${a.status} and ` +
      `${shown.length ? `showed ${shown.join(', ')} in ` : ''}${quoted(a)}; expected the NOT_INSTALLED refusal`,
  ];
}

/** A well-formed App user token that GitHub never gave out, new for each run. */
export function invalidUserToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return 'ghu_' + Array.from({ length: 36 }, () => alphabet[randomInt(alphabet.length)]).join('');
}

export function mcpAuth(host: Pick<HostServices, 'env' | 'fetch'>): Scenario {
  return {
    id: 'mcp-auth',
    rules: [RULE],
    platforms: ['linux'],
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
      const judged = (problems: string[]) => {
        for (const p of problems) c.fail(RULE, p);
      };
      const account = NIBFIN_CORE_SLUG.split('/')[0] as string;
      let owner = 'the test account';
      let reached: string[] | undefined;

      await c.part(RULE, async () => {
        await client.initialize();
        const names = (await client.listTools()).map((t) => t.name);
        ctx.sample?.('mcp-tools-list', 'POST /mcp tools/list', names.join('\n'));
        judged(judgeTools(names));
        const whoami = await client.callTool('whoami');
        ctx.sample?.('mcp-whoami', whoami.call, JSON.stringify(whoami.structuredContent ?? whoami.text));
        reached = reachedAccounts(whoami);
        owner = await ctx.ownerLogin();
        judged(judgeWhoami(whoami, owner));
      });

      for (const [name, bearer] of [
        ['a malformed Bearer', 'not a token'],
        ['an invalid App user token', invalidUserToken()],
      ] as const) {
        await c.part(RULE, async () => {
          judged(judgeUnauthorized(await client.post(initializeMessage(), { bearer }), name));
        });
      }

      const unchecked = `the refusal outside the installations (view_hosts for ${account}) was not checked`;
      if (!reached) notReached.push(`${unchecked}: whoami gave no list of installations`);
      else if (reached.some((login) => sameLogin(login, account)))
        notReached.push(`${unchecked}: the token reaches an installation on ${account}`);
      else
        await c.part(RULE, async () => {
          const view = await client.callTool('view_hosts', { org: account, repo: NIBFIN_CORE_SLUG });
          ctx.sample?.('mcp-view-hosts-refusal', view.call, refusalCode(view) ?? quoted(view));
          judged(judgeNotInstalled(view, account));
        });

      return withNote(
        outcomeOf(
          c,
          notReached,
          `with the App user token, /mcp answers initialize, tools/list and whoami, which names ${owner} and its installation; ` +
            `a malformed Bearer and an invalid App user token get 401; view_hosts for ${account} is refused with NOT_INSTALLED`,
        ),
        EXPIRED_NOTE,
      );
    },
  };
}
