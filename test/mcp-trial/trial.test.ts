// The trial's run of the CLI, with a fake container, Worker and GitHub (Proposal R8.48, R8.49).
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult, Running } from '../../src/host/exec.ts';
import type { FeedbackReport, McpFeedback } from '../../src/mcp-trial/feedback.ts';
import { TRIAL_CONTAINER, mcpTrial } from '../../src/mcp-trial/trial.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../fixtures.ts';
import { TOKEN, fakeWorker } from './fake.ts';

const DIGEST = `sha256:${'d'.repeat(64)}`;
const CLAUDE = 'sk-ant-oat-claudeclaudeclaude';

const init = (tools: string[] = ['mcp__nibfin__whoami', 'EndConversation'], servers = ['nibfin']) => ({
  type: 'system',
  subtype: 'init',
  tools,
  mcp_servers: servers.map((name) => ({ name, status: 'connected' })),
});
const finished = (text: string, more: Record<string, unknown> = {}) => ({
  result: text,
  subtype: 'success',
  is_error: false,
  type: 'result',
  ...more,
});

interface Script {
  events?: unknown[];
  /** Calls a tool through the forwarder before the events. */
  call?: boolean;
  /** The container never ends by itself. */
  hangs?: boolean;
  login?: boolean;
  env?: Record<string, string>;
  digest?: string;
  down?: boolean;
  list?: () => Promise<{ full_name: string }[]>;
}

/** A child that prints the script's events as lines of stdout, then ends. */
function container(argv: string[], script: Script, log: string[]): Running {
  let output = '';
  let closed = false;
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const w of [...waiters]) w();
  };
  void (async () => {
    const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1] as string) as {
      mcpServers: { nibfin: { url: string } };
    };
    if (script.call)
      await fetch(config.mcpServers.nibfin.url, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami' } }),
      });
    for (const e of script.events ?? []) output += `${JSON.stringify(e)}\n`;
    closed = !script.hangs;
    notify();
  })();
  return {
    output: () => output,
    waitFor: (pattern) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const m = pattern.exec(output);
          if (m) resolve(m);
          else if (closed) reject(new Error('closed'));
          else return;
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      }),
    stop: async () => {
      log.push('stop');
      closed = true;
      notify();
      return { code: 0, stdout: output, stderr: '' };
    },
  };
}

async function trial(script: Script, abort?: AbortController) {
  const worker = fakeWorker({ down: script.down });
  const log: string[] = [];
  const cleanups: (() => Promise<unknown>)[] = [];
  let argv: string[] = [];
  const exec = async (command: string[]): Promise<ExecResult> => {
    log.push(command.slice(0, 3).join(' '));
    const settings = script.login === false ? {} : { env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE } };
    const stdout = command[1] === 'run' ? `0 700\n0 600\n${JSON.stringify(settings)}` : '';
    return { code: 0, stdout, stderr: '' };
  };
  const ctx: RunContext = {
    ...fakeHostContext,
    sandbox: { execution: 'me/sandbox', peer: 'me/sandbox-peer' },
    signal: abort?.signal ?? new AbortController().signal,
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: true },
    log: () => {},
    facts: () => ({ imageDigest: script.digest ?? DIGEST }),
    upcoming: () => [],
    defer: (fn) => void cleanups.push(fn),
    secretValues: () => [TOKEN, CLAUDE],
    exec,
    github: {
      ...fakeHostContext.github,
      list: (script.list ??
        (async () => [
          { full_name: 'me/sandbox' },
          { full_name: 'me/sandbox-peer' },
          { full_name: 'me/Secret-App' },
          { full_name: 'other/hush.io' },
        ])) as never,
    },
    start: (command) => {
      argv = command;
      log.push('start');
      return container(command, script, log);
    },
  };
  const env = script.env ?? { E2E_APP_USER_TOKEN: TOKEN };
  const feedback: McpFeedback = await mcpTrial({ env, fetch: worker.fetch })(ctx);
  for (const fn of cleanups.reverse()) await fn();
  return { feedback, argv, log, worker };
}

const reasonOf = async (script: Script) => {
  const { feedback } = await trial(script);
  ok('reason' in feedback, JSON.stringify(feedback));
  return feedback.reason;
};

const answer = (value: unknown) => [init(), finished(JSON.stringify(value))];

test('the feedback is read from the final answer, and the CLI gets no secret and no other volume', async () => {
  const report = { findings: [{ tool: 'whoami', problem: 'unclear', expected: 'clear' }], unfinished: [] };
  const { feedback, argv, log } = await trial({
    call: true,
    events: [init(), finished(`Here it is:\n\`\`\`json\n${JSON.stringify({ ...report, reason: 'ignored', omitted: 9 })}\n\`\`\``)],
  });
  deepEqual(feedback, report);
  ok(!argv.join(' ').includes(TOKEN) && !argv.join(' ').includes(CLAUDE));
  deepEqual(argv.filter((_, i) => argv[i - 1] === '-v'), ['nibfin-home-claude:/nibfin/home']);
  ok(argv.includes(`ghcr.io/taco3064/nibfin@${DIGEST}`));
  equal(argv[argv.indexOf('--tools') + 1], '');
  ok(argv.includes('--strict-mcp-config') && !argv.includes('--safe-mode'));
  ok(argv.includes(`--name`) && argv.includes(TRIAL_CONTAINER) && argv.includes('--network=host'));
  ok(log.includes('podman rm --force'));
});

test('secrets and the names of other repositories are hidden, the sandboxes and tool names stay', async () => {
  const problem = `me/Secret-App and SECRET-APP and other/hush.io and hush.io. me/sandbox, sandbox-peer, secret-apps ${TOKEN}`;
  const { feedback } = await trial({
    call: true,
    events: answer({ findings: [{ tool: 'whoami', problem, expected: CLAUDE }], unfinished: [{ task: 'secret-app', why: 'w' }] }),
  });
  const report = feedback as FeedbackReport;
  const text = report.findings[0]?.problem ?? '';
  ok(!/secret-app(?!s)|hush/i.test(text), text);
  ok(!text.includes(TOKEN));
  match(text, /me\/sandbox, sandbox-peer, secret-apps/);
  equal(report.findings[0]?.tool, 'whoami');
  ok(!report.findings[0]?.expected.includes(CLAUDE));
  equal(report.unfinished[0]?.task, 'another-repository');
});

test('a name after an escape of the raw output is hidden in the reason that quotes it', async () => {
  const reason = await reasonOf({ events: [init(), { type: 'user', text: 'repos:\nsecret-app\tSecret-App %2Fhush.io' }] });
  match(reason, /without a result/);
  ok(!/secret-app|hush/i.test(reason), reason);
});

test('another tool or server stops the CLI, as does a stream that does not say what it has', async () => {
  const report = finished(JSON.stringify({ findings: [], unfinished: [] }));
  for (const [events, expected] of [
    [[init(['mcp__nibfin__whoami', 'Bash']), report], /other tools.*Bash/],
    [[init(undefined, ['nibfin', 'artifacts']), report], /other MCP servers.*artifacts/],
    [[report], /without saying what it started with/],
  ] as const) {
    match(await reasonOf({ call: true, events: [...events] }), expected);
  }
  // Stopped at the init event, without waiting for a container that goes on.
  const { log, feedback } = await trial({ events: [init(['Read'])], hangs: true });
  ok('reason' in feedback);
  ok(log.includes('stop'));
});

test('an ending without a usable answer gives a reason', async () => {
  match(await reasonOf({ events: [init()] }), /without a result/);
  match(await reasonOf({ call: true, events: [init(), finished('quota', { is_error: true })] }), /ended with an error.*quota/);
  match(await reasonOf({ call: true, events: [init(), finished('x', { subtype: 'error_max_turns' })] }), /error_max_turns/);
  match(await reasonOf({ events: answer({ findings: [], unfinished: [] }) }), /called no tool/);
  match(await reasonOf({ call: true, events: [init(), finished('all fine')] }), /not in the asked form: all fine/);
});

test('it is skipped with a reason when the token, the login, the digest, the repositories or the Worker is missing', async () => {
  match(await reasonOf({ env: {} }), /E2E_APP_USER_TOKEN/);
  match(await reasonOf({ login: false }), /no Claude login/);
  match(await reasonOf({ digest: 'none' }), /no Nibfin image digest/);
  match(
    await reasonOf({
      list: async () => {
        throw new Error('GitHub 500');
      },
    }),
    /names could not be hidden: GitHub 500/,
  );
  const { feedback, log } = await trial({ down: true });
  match((feedback as { reason: string }).reason, /503/);
  ok(!log.includes('start'));
});

test('an abort stops the container and removes it at once', async () => {
  const abort = new AbortController();
  const running = trial({ events: [init()], hangs: true }, abort);
  const poll = setInterval(() => abort.abort(new Error('time limit ran out')), 200);
  const { feedback, log } = await running;
  clearInterval(poll);
  match((feedback as { reason: string }).reason, /time limit ran out/);
  ok(log.indexOf('stop') > log.indexOf('start'));
  ok(log.includes('podman rm --force'));
});
