/*
 * Stops the run when Cloudflare's quota is used up (Proposal R8.40): from then on every call that
 * reaches the staging Worker fails for that one cause. Every `gh nibfin` run and staging Worker
 * request goes through the wrappers here, which read the raw output before any caller rewrites it,
 * recognise only the forms `gh nibfin` and the Worker produce, and abort one process-wide signal on
 * the first report. The wrappers never change or consume what the wrapped call returns.
 */
import { redact } from '../scenarios/lib/check.ts';
import { redact as redactSecrets } from '../scenarios/lib/checks.ts';
import { STAGING_WORKER_URL } from './host/config.ts';
import type { Exec, Start } from './host/exec.ts';

/** The record of a quota stop, as result.json keeps it. */
export interface QuotaStop {
  source: 'gh nibfin' | 'staging Worker';
  /** The command (at most two arguments) or the method and path that reported it first. */
  where: string;
  /** The reported message, redacted, its first line, capped. */
  message: string;
  /** When the quota recovers, as reported. */
  recovery: string;
  seenAt: string;
  /** The provisioning steps, scenarios and teardowns in flight at the report; `run` fills it. */
  during: string[];
  reason: string;
}

/** What one report says, before it is redacted and recorded. */
export interface QuotaReport {
  message: string;
  recovery: string;
}

/** The abort reason of the quota signal. */
export class QuotaError extends Error {
  readonly stop: QuotaStop;

  constructor(stop: QuotaStop) {
    super(stop.reason);
    this.name = 'QuotaError';
    this.stop = stop;
  }
}

/** The quota stop an abort signal carries, or undefined when its reason is something else. */
export function quotaStopOf(signal: AbortSignal | undefined): QuotaStop | undefined {
  const reason: unknown = signal?.reason;
  return reason instanceof QuotaError ? reason.stop : undefined;
}

const MESSAGE_MAX = 300;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/** The first line of a `gh nibfin` message, and the recovery time it names. */
function ghReport(message: string): QuotaReport {
  let first = (message.split(/\r?\n/)[0] ?? '').trim();
  // The text form of a list item closes a parenthesis after the message; a balanced one is part of the message.
  if (first.endsWith(')') && first.split('(').length < first.split(')').length) first = first.slice(0, -1);
  return { message: first, recovery: /it recovers (.*)$/.exec(first)?.[1]?.trim() || 'not reported' };
}

/** The first `{code: "worker_quota_exceeded", message}` object anywhere in a parsed JSON document. */
function codedError(value: unknown): string | undefined {
  const pending: unknown[] = [value];
  while (pending.length) {
    const v = pending.pop();
    if (Array.isArray(v)) for (const item of [...v].reverse()) pending.push(item);
    else if (isObject(v)) {
      if (v.code === 'worker_quota_exceeded' && typeof v.message === 'string') return v.message;
      for (const item of Object.values(v).reverse()) pending.push(item);
    }
  }
  return undefined;
}

/** The text forms of a coded error: at a line start, after `: ` or after `(`. */
const TEXT_FORM = /(?:^|: |\()worker_quota_exceeded: (.+)$/m;

/** What `gh nibfin`'s output reports about a used-up quota: the JSON error object, or the text line. */
export function findGhNibfinQuota(stdout: string, stderr: string): QuotaReport | undefined {
  const parsed = parseJson(stdout);
  const coded = parsed ? codedError(parsed.value) : undefined;
  if (coded !== undefined) return ghReport(coded);
  // Text is read only where it is not JSON, so a quoted string inside a JSON document is no report.
  const text = TEXT_FORM.exec(stderr)?.[1] ?? (parsed ? undefined : TEXT_FORM.exec(stdout)?.[1]);
  return text === undefined ? undefined : ghReport(text);
}

/** The next 00:00 UTC, when Cloudflare's daily limits reset. */
function nextMidnight(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

/**
 * What a staging Worker answer reports about a used-up quota: the Worker's own JSON answer, its
 * MCP JSON-RPC error, or Cloudflare's error 1027, which is no JSON and names no time.
 */
export function findWorkerQuota(status: number, contentType: string, body: string, now = new Date()): QuotaReport | undefined {
  const parsed = parseJson(body);
  if (parsed) {
    const value = parsed.value;
    if (!isObject(value)) return undefined;
    const error = isObject(value.error) ? value.error : undefined;
    const data = error && isObject(error.data) ? error.data : undefined;
    const found = value.code === 'CLOUDFLARE_QUOTA_EXCEEDED' ? value : data?.code === 'CLOUDFLARE_QUOTA_EXCEEDED' ? data : undefined;
    if (!found) return undefined;
    const message = found === value ? value.message : error?.message;
    return {
      message: typeof message === 'string' ? message : 'CLOUDFLARE_QUOTA_EXCEEDED',
      recovery: typeof found.reset_at === 'string' ? `at ${found.reset_at}` : 'not reported',
    };
  }
  if ((status >= 200 && status < 300) || !body.includes('1027')) return undefined;
  return {
    message: `${status} answer with Cloudflare error 1027`,
    recovery: `at 00:00 UTC (${nextMidnight(now)}); the answer names no time, Cloudflare's daily limits reset then`,
  };
}

/** The arguments after `gh nibfin` in an argv that may wrap it (a `sudo … sh … gh nibfin …` session), or undefined. */
function ghNibfinArgs(argv: string[]): string[] | undefined {
  const at = argv.findIndex((word, i) => word === 'gh' && argv[i + 1] === 'nibfin');
  return at === -1 ? undefined : argv.slice(at + 2);
}

const commandName = (args: string[]) => ['gh nibfin', ...args.slice(0, 2)].join(' ');

export interface QuotaWatch {
  /** Aborted once, on the first report, with a `QuotaError`. */
  signal: AbortSignal;
  wrapExec(exec: Exec): Exec;
  wrapStart(start: Start): Start;
  wrapFetch(fetchFn: typeof fetch): typeof fetch;
  /** Scans an answer `gh nibfin`'s Dashboard API returned; `where` names the call without query or headers. */
  ghNibfin(text: string, where: string): void;
}

export function createQuotaWatch(log: (message: string) => void, secrets: () => string[] = () => []): QuotaWatch {
  const controller = new AbortController();

  const report = (source: QuotaStop['source'], where: string, found: QuotaReport): void => {
    if (controller.signal.aborted) return;
    // Redacted before the cut, so no part of a secret is left.
    const hide = (text: string) => redactSecrets(redact(text), secrets()).slice(0, MESSAGE_MAX);
    const recovery = hide(found.recovery);
    controller.abort(
      new QuotaError({
        source,
        where: hide(where),
        message: hide(found.message.split(/\r?\n/)[0] ?? ''),
        recovery,
        seenAt: new Date().toISOString(),
        during: [],
        reason: `the Cloudflare quota is used up; it recovers ${recovery}`,
      }),
    );
  };

  /** A failure while scanning never changes the outcome of the wrapped call. */
  const guard = (scan: () => void): void => {
    try {
      scan();
    } catch (error) {
      log(`the quota scan failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const scanGh = (where: string, stdout: string, stderr: string) =>
    guard(() => {
      const found = findGhNibfinQuota(stdout, stderr);
      if (found) report('gh nibfin', where, found);
    });

  return {
    signal: controller.signal,

    wrapExec: (exec) => async (argv, options) => {
      const result = await exec(argv, options);
      const args = ghNibfinArgs(argv);
      if (args) scanGh(commandName(args), result.stdout, result.stderr);
      return result;
    },

    wrapStart: (start) => (argv, options) => {
      const child = start(argv, options);
      const args = ghNibfinArgs(argv);
      if (!args) return child;
      const where = commandName(args);
      // The output interleaves stdout and stderr, so only the text forms can be told apart in it.
      const scan = () => scanGh(where, '', child.output());
      return {
        output: () => child.output(),
        waitFor: (pattern, timeoutMs) => child.waitFor(pattern, timeoutMs).finally(scan),
        stop: async () => {
          const result = await child.stop();
          scanGh(where, result.stdout, result.stderr);
          return result;
        },
      };
    },

    wrapFetch: (fetchFn) => async (input, init) => {
      const res = await fetchFn(input, init);
      try {
        const url = new URL(input instanceof Request ? input.url : input);
        const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        // An event stream may stay open, so it is never read here.
        if (url.origin === new URL(STAGING_WORKER_URL).origin && type !== 'text/event-stream' && (!res.ok || type === 'application/json')) {
          const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
          const found = findWorkerQuota(res.status, type, await res.clone().text());
          if (found) report('staging Worker', `${method} ${url.pathname}`, found);
        }
      } catch {
        // An unreadable copy is the caller's to report when it reads the answer itself.
      }
      return res;
    },

    ghNibfin: (text, where) => scanGh(where, text, ''),
  };
}
