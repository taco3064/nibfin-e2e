import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_MAX_WAIT_MS, resetDelay } from './github.ts';
import type { GitHub, RateLimitWaited } from './github.ts';

/** The token's core REST limit as `GET /rate_limit` reports it. */
export interface CoreLimit {
  limit: number;
  remaining: number;
  /** When the window resets, in epoch milliseconds. */
  resetAt: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Reads the core REST limit of the token behind `github`. GitHub documents that this
 * endpoint does not count against the primary REST limit. Throws when the body has no
 * integer `resources.core.limit`, `remaining` and `reset`.
 */
export async function readCoreLimit(github: GitHub): Promise<CoreLimit> {
  const { data } = await github.rest<{ resources?: { core?: Record<string, unknown> } }>('GET', '/rate_limit');
  const core = data?.resources?.core;
  const { limit, remaining, reset } = core ?? {};
  if (!Number.isInteger(limit) || !Number.isInteger(remaining) || !Number.isInteger(reset))
    throw new Error('GitHub GET /rate_limit returned no integer resources.core limit, remaining and reset');
  return { limit: limit as number, remaining: remaining as number, resetAt: (reset as number) * 1000 };
}

/** The limit as a reason names it: remaining of limit and the reset as an ISO time. */
export function describeLimit(l: CoreLimit): string {
  return `${l.remaining} of ${l.limit} core REST calls left, resetting at ${new Date(l.resetAt).toISOString()}`;
}

export interface CoreLimitWait {
  /** One line when it waits, cannot wait or cannot read the limit; never headers or the token. */
  log: (line: string) => void;
  /** Waits when fewer calls than this are left; default 500, a tenth of the standard 5,000 per hour. */
  minRemaining?: number;
  /** A reset further away than this is not waited for; default 65 minutes, as for the harness's own reads. */
  maxWaitMs?: number;
  /** What the wait is for, for the log line (for example `gh nibfin runner remove`). */
  what?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CoreLimitWaited {
  read?: CoreLimit;
  readError?: string;
  waitedMs: number;
}

/**
 * Before a command that spends the same token's limit: reads the core REST limit and,
 * when fewer than `minRemaining` calls are left, sleeps until the reset plus one second,
 * if that is within `maxWaitMs`. A failed read or a reset beyond the bound is logged and
 * the caller goes on without waiting; this never throws for the limit itself.
 */
export async function waitForCoreLimit(github: GitHub, opts: CoreLimitWait): Promise<CoreLimitWaited> {
  const minRemaining = opts.minRemaining ?? 500;
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const before = opts.what ? ` before ${opts.what}` : '';
  let read: CoreLimit;
  try {
    read = await readCoreLimit(github);
  } catch (error) {
    const readError = message(error);
    opts.log(`reading the GitHub core REST limit${before} failed (${readError}); running without waiting`);
    return { readError, waitedMs: 0 };
  }
  if (read.remaining >= minRemaining) return { read, waitedMs: 0 };
  const delay = resetDelay(read.resetAt / 1000, now());
  const s = Math.ceil(delay / 1000);
  if (delay > maxWaitMs) {
    opts.log(
      `GitHub core REST limit has ${read.remaining} of ${read.limit} left; the reset in ${s} s is beyond the ${Math.ceil(maxWaitMs / 1000)} s wait limit, running${before} without waiting`,
    );
    return { read, waitedMs: 0 };
  }
  opts.log(`GitHub core REST limit has ${read.remaining} of ${read.limit} left; waiting ${s} s for the reset${before}`);
  await sleep(delay);
  return { read, waitedMs: delay };
}

/** Receives the rate-limit waits of the reads made inside one `RateLimitTracker.observe`. */
export type RateLimitSink = (w: RateLimitWaited) => void;

/**
 * Ties a GitHub client's rate-limit waits to the call chain whose request waited. Scenarios
 * share one client and may run concurrently, so a client-wide history would mix their
 * waits; instead each wait reaches only the sinks of the `observe` calls it ran inside.
 * Nothing is kept beyond those sinks.
 */
export interface RateLimitTracker {
  /** The client's `RateLimitWait.onWait`: hands the wait to every sink of the current call chain; outside `observe` it does nothing. */
  record: RateLimitSink;
  /** Runs `fn` so that every wait of a request it starts also reaches `sink`; nested observers each see the waits. */
  observe<T>(fn: () => Promise<T>, sink: RateLimitSink): Promise<T>;
}

export function createRateLimitTracker(): RateLimitTracker {
  const store = new AsyncLocalStorage<readonly RateLimitSink[]>();
  return {
    record(w) {
      for (const sink of store.getStore() ?? []) sink(w);
    },
    observe(fn, sink) {
      return store.run([...(store.getStore() ?? []), sink], fn);
    },
  };
}

/**
 * How much of `[from, to]` the waits covered, in ms: the union of their `[startedAt, until]`
 * intervals clipped to that span, so waits that overlap (parallel reads) count once.
 */
export function rateLimitedMs(waits: readonly RateLimitWaited[], from: number, to: number): number {
  const spans = waits
    .map((w) => [Math.max(from, w.startedAt), Math.min(to, w.until)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of spans) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}
