/*
 * The trial of the MCP tools in the full run with real AI (Proposal R8.48): a real Claude, in the
 * Nibfin image with the Claude login and no tool but the staging Worker's, does a few fixed tasks and
 * reports what misled it. It reaches the Worker through a forwarder that blocks every write and keeps
 * the test owner's token on this side (Proposal R8.49).
 */
import { message, redact } from '../../scenarios/lib/check.ts';
import { redact as redactSecrets } from '../../scenarios/lib/checks.ts';
import { hideRepos } from '../../scenarios/management/status-view-checks.ts';
import type { RepoNames } from '../../scenarios/management/status-view-checks.ts';
import { throwIfAborted, untilAborted } from '../abort.ts';
import { CLAUDE_VOLUME, IMAGE_NAME, STAGING_WORKER_URL, requireEnv } from '../host/config.ts';
import type { Running } from '../host/exec.ts';
import { hasClaudeLogin } from '../host/login.ts';
import type { HostServices } from '../host/services.ts';
import type { RunContext } from '../types.ts';
import { noFeedback, parseFeedback } from './feedback.ts';
import type { Mask, McpFeedback } from './feedback.ts';
import { startForwarder } from './forwarder.ts';
import { trialPrompt } from './tasks.ts';

/** The time the trial may take before the run cuts it off. */
export const TRIAL_LIMIT_MS = 12 * 60_000;
/** When Podman ends the container by itself, should the harness be gone: a little after the limit. */
const CONTAINER_TIMEOUT_MS = TRIAL_LIMIT_MS + 60_000;
export const TRIAL_CONTAINER = 'nibfin-e2e-mcp-trial';
const SERVER = 'nibfin';
/** The CLI's own tool, which only ends the session and cannot be removed. */
const END_TOOL = 'EndConversation';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** How much of the end of the CLI's output a reason quotes. */
const TAIL = 400;

/** Gives the feedback, or why there is none. */
export type Trial = (ctx: RunContext) => Promise<McpFeedback>;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The `podman run` of the CLI: the user mapping of a Job, the login volume and no other, and no secret. */
export function trialArgv(digest: string, url: string, prompt: string): string[] {
  const env = [
    'CLAUDE_CONFIG_DIR=/nibfin/home',
    // Keep out the built-in artifacts server, the connectors of claude.ai and any memory file.
    'CLAUDE_CODE_DISABLE_ARTIFACT=1',
    'ENABLE_CLAUDEAI_MCP_SERVERS=false',
    'CLAUDE_CODE_DISABLE_CLAUDE_MDS=1',
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
  ];
  return [
    'podman', 'run', '--rm', '--name', TRIAL_CONTAINER,
    '--userns=keep-id:uid=1000,gid=1000',
    // The forwarder listens on the loopback interface only.
    '--network=host',
    `--timeout=${CONTAINER_TIMEOUT_MS / 1000}`,
    '-v', `${CLAUDE_VOLUME}:/nibfin/home`,
    ...env.flatMap((e) => ['-e', e]),
    `ghcr.io/${IMAGE_NAME}@${digest}`,
    // `--safe-mode`, `--bare` and options that skip the user settings would lose the server or the login.
    'claude', '-p', prompt,
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', JSON.stringify({ mcpServers: { [SERVER]: { type: 'http', url } } }),
    '--allowedTools', `mcp__${SERVER}`,
    '--disable-slash-commands',
    '--no-session-persistence',
    '--output-format', 'stream-json', '--verbose',
  ];
}

/** The JSON objects among the lines of the CLI's stream. */
function eventsOf(lines: string[]): Json[] {
  return lines.flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return isObject(value) ? [value] : [];
    } catch {
      return [];
    }
  });
}

const isInit = (e: Json) => e.type === 'system' && e.subtype === 'init';
const isResult = (e: Json) => e.type === 'result';

/** Why the session the `init` event describes has more than the trial's server; undefined when it does not. */
function initProblem(init: Json): string | undefined {
  const { tools, mcp_servers: servers } = init;
  if (!Array.isArray(tools) || !Array.isArray(servers)) return 'the CLI did not say which tools and MCP servers it has';
  const others = tools.filter((t) => typeof t !== 'string' || (t !== END_TOOL && !t.startsWith(`mcp__${SERVER}__`)));
  if (others.length) return `the CLI offered other tools, so it was stopped: ${others.join(', ')}`;
  const foreign = servers.map((s) => (isObject(s) ? String(s.name) : String(s))).filter((name) => name !== SERVER);
  if (foreign.length) return `the CLI had other MCP servers, so it was stopped: ${foreign.join(', ')}`;
  return undefined;
}

/** The JSON object in the final text, which may stand in a code fence or among other words. */
function objectIn(text: string): unknown {
  const fenced = [...text.matchAll(/```[a-z]*\s*\n([\s\S]*?)```/gi)].map((m) => m[1] as string);
  for (const candidate of [text, ...fenced, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (isObject(value)) return value;
    } catch {
      // The next candidate may hold it.
    }
  }
  return undefined;
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A name starts after anything a name cannot hold, or after an escape that ends in a letter or digit
// (`%2F` of a URL, `\n` and `\u000a` of JSON text, which a reason quotes as the CLI printed it).
const NAME_START = String.raw`(?:(?<![A-Za-z0-9._-])|(?<=%[0-9a-f]{2}|\\[nrtbf]|\\u[0-9a-f]{4}))`;

/** Replaces the bare names of other repositories, compared as whole names and without case. */
function bareNameHider(names: string[]): (text: string) => string {
  if (!names.length) return (text) => text;
  // Longest first, so a name that starts another one does not win over it.
  const any = [...names].sort((a, b) => b.length - a.length).map(literal).join('|');
  const pattern = new RegExp(`${NAME_START}(?:${any})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, 'gi');
  return (text) => text.replace(pattern, 'another-repository');
}

/** Hides, after `secrets`, the names of every listed repository but the two sandboxes. */
function repoMask(secrets: (text: string) => string, sandboxes: string[], listed: string[]): (text: string) => string {
  const own = sandboxes.map((r) => r.toLowerCase());
  const names: RepoNames = {
    owner: (own[0] as string).split('/')[0] as string,
    nameable: new Set(own),
    seen: new Set(listed.map((r) => r.toLowerCase())),
  };
  const bare = (r: string) => r.split('/')[1] as string;
  const kept = new Set(own.map(bare));
  const hideBare = bareNameHider([...new Set(listed.map((r) => bare(r.toLowerCase())))].filter((n) => n && !kept.has(n)));
  return (text) => hideBare(hideRepos(secrets(text), names));
}

export function mcpTrial(host: Pick<HostServices, 'env' | 'fetch'>): Trial {
  return async (ctx) => {
    const values = ctx.secretValues();
    let mask = (text: string) => redactSecrets(redact(text), values);
    const none = (why: string) => noFeedback(why, (text) => mask(text));

    try {
      const token = requireEnv(host.env, 'E2E_APP_USER_TOKEN');
      if (!(await hasClaudeLogin(ctx.exec))) return none(`there is no Claude login in the volume ${CLAUDE_VOLUME}`);
      const digest = ctx.facts('nibfin')?.imageDigest;
      if (typeof digest !== 'string' || !DIGEST.test(digest)) return none('the run has no Nibfin image digest');

      let listed: { full_name: string }[];
      try {
        listed = await untilAborted(ctx.github.list<{ full_name: string }>('/user/repos'), ctx.signal);
      } catch (error) {
        return none(`the account's repositories could not be read, so their names could not be hidden: ${message(error)}`);
      }
      const { execution, peer } = ctx.sandbox;
      mask = repoMask(mask, [execution, peer], listed.map((r) => String(r.full_name)));

      const forwarder = await startForwarder({ fetch: host.fetch, workerUrl: STAGING_WORKER_URL, token, signal: ctx.signal });
      let child: Running | undefined;
      // Safe to call again. The signal to the child and the start of `podman rm` happen at once, because
      // after an interruption the process exits right away.
      const stop = async (): Promise<void> => {
        const ended = child?.stop();
        const removed = ctx.exec(['podman', 'rm', '--force', '--time', '0', '--ignore', TRIAL_CONTAINER]);
        await Promise.allSettled([ended, removed, forwarder.close()]);
      };
      const onAbort = () => void stop();
      // Runs after the child's own cleanup, and so also removes a container created during an earlier stop.
      ctx.defer(stop);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      try {
        throwIfAborted(ctx.signal);
        child = ctx.start(trialArgv(digest, forwarder.url, trialPrompt(execution)));

        // Reads until the result event or the end of the container, and checks the session as soon as it is told.
        for (let seen = 0; ;) {
          const next = new RegExp(`^(?:[^\\n]*\\n){${seen + 1}}`);
          const more = await untilAborted(
            child.waitFor(next, CONTAINER_TIMEOUT_MS).then(
              () => true,
              () => false,
            ),
            ctx.signal,
          );
          if (!more) break;
          const lines = child.output().split('\n').slice(0, -1);
          seen = lines.length;
          const events = eventsOf(lines);
          const init = events.find(isInit);
          const problem = init && initProblem(init);
          if (problem) return none(problem);
          if (events.some(isResult)) break;
        }

        const ended = await child.stop();
        const events = eventsOf(ended.stdout.split('\n'));
        const init = events.find(isInit);
        const result = events.find(isResult);
        const problem = init && initProblem(init);
        if (problem) return none(problem);
        if (!init || !result) {
          const output = mask(`${ended.stdout}\n${ended.stderr}`.trim()).slice(-TAIL);
          return none(`the CLI ended (exit ${ended.code}) without ${init ? 'a result' : 'saying what it started with'}: ${output}`);
        }
        const text = typeof result.result === 'string' ? result.result : '';
        if (result.is_error === true || result.subtype !== 'success')
          return none(`the CLI ended with an error (${String(result.subtype)}): ${text}`);
        if (!forwarder.forwarded()) return none(`Claude called no tool; it answered: ${text}`);

        const answer = objectIn(text);
        const tools = new Set(forwarder.toolNames);
        const keep: Mask = (value, field) => (field === 'tool' && tools.has(value) ? value : mask(value));
        // Only the two lists: the answer cannot give a reason or a count of its own.
        const report = isObject(answer)
          ? parseFeedback({ findings: answer.findings, unfinished: answer.unfinished }, keep)
          : undefined;
        return report ?? none(`Claude's answer was not in the asked form: ${text}`);
      } finally {
        ctx.signal.removeEventListener('abort', onAbort);
        await stop();
      }
    } catch (error) {
      return none(message(error));
    }
  };
}
