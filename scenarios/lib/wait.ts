import { throwIfAborted, untilAborted } from '../../src/abort.ts';
import type { RateLimitWaited } from '../../src/host/github.ts';
import { rateLimitedMs } from '../../src/host/ratelimit.ts';
import type { RateLimitTracker } from '../../src/host/ratelimit.ts';

export interface WaitOptions {
  /** What is awaited, for the failure reason. */
  what: string;
  deadlineMs: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Ends the wait with the abort reason once it aborts (the run's `ctx.signal`), also during a read. */
  signal?: AbortSignal;
  /**
   * Opts in to giving back time lost to the harness GitHub client's rate-limit waits: each
   * read runs inside `observe`, and the time this wait's own reads spent waiting for a rate
   * limit is added to its deadline. Waits of other call chains never count.
   */
  rateLimits?: Pick<RateLimitTracker, 'observe'>;
  /** The latest epoch ms the deadline may be moved to (the caller's work bound); undefined means no cap. */
  extendUntil?: number;
  /** Also called for each rate-limit wait of this wait's own reads, so a caller can keep a list across waits. */
  onRateLimited?: (w: RateLimitWaited) => void;
  /**
   * Earlier rate-limit waits the caller found had already cut this wait's window short (its
   * deadline is less than it asked for because they used up the work bound). A timeout then
   * names them as run state instead of a plain timeout.
   */
  cutBy?: readonly RateLimitWaited[];
}

/**
 * A wait whose window went to the harness's own GitHub rate-limit waits, not to the awaited
 * state failing to appear: run state, not a verdict on what was awaited. Its message starts
 * with `run state: `, names each rate-limit wait (method, path, seconds, resume time) and
 * never quotes a value the wait read.
 */
export class RateLimitedWait extends Error {
  readonly waits: readonly RateLimitWaited[];
  constructor(message: string, waits: readonly RateLimitWaited[]) {
    super(message);
    this.name = 'RateLimitedWait';
    this.waits = waits;
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const show = (v: unknown) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? 'nothing' : s.length > 400 ? s.slice(0, 400) + '…' : s;
};
const secs = (ms: number) => Math.round(ms / 1000);
const iso = (ms: number) => new Date(ms).toISOString();

/** One rate-limit wait as a failure names it: `<METHOD> <path> waited <s> s until <ISO time>`. */
export const describeRateLimitWait = (w: RateLimitWaited) =>
  `${w.method} ${w.path} waited ${Math.ceil(w.ms / 1000)} s until ${iso(w.until)}`;

const describeWaits = (waits: readonly RateLimitWaited[]) => waits.map(describeRateLimitWait).join(', ');

/** The union time the waits covered, in ms; overlapping waits count once. */
export const totalRateLimitedMs = (waits: readonly RateLimitWaited[]) => rateLimitedMs(waits, -Infinity, Infinity);

/**
 * A wait not started, or started short, because earlier rate-limit waits used up the time
 * the work bound left; `context` says which bound and how much was left.
 */
export function rateLimitedNotStarted(what: string, earlier: readonly RateLimitWaited[], context: string): RateLimitedWait {
  return new RateLimitedWait(
    `run state: the wait for ${what} was not started: the harness's earlier GitHub rate-limit waits ` +
      `(${secs(totalRateLimitedMs(earlier))} s in total: ${describeWaits(earlier)}) used up the time before the work bound; ${context}`,
    earlier,
  );
}

/**
 * The earlier rate-limit waits that explain why a wait got `grantedMs` instead of the
 * `requestedMs` it asked for: `earlier` when it was cut short and its shortfall is no more than
 * their rate-limited time, otherwise undefined (the cut has another cause, or there was none).
 */
export function rateLimitCut(
  requestedMs: number,
  grantedMs: number,
  earlier: readonly RateLimitWaited[],
): readonly RateLimitWaited[] | undefined {
  const shortfall = requestedMs - Math.max(grantedMs, 0);
  const lost = totalRateLimitedMs(earlier);
  return shortfall > 0 && lost > 0 && shortfall <= lost ? [...earlier] : undefined;
}

/** The `RateLimitedWait` in the error or its `cause` chain, if any. */
export function rateLimitedCause(error: unknown): RateLimitedWait | undefined {
  const seen = new Set<unknown>();
  for (let e = error; e !== undefined && e !== null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    if (e instanceof RateLimitedWait) return e;
    seen.add(e);
    if (typeof e !== 'object') return undefined;
  }
  return undefined;
}

/**
 * Polls `read` within this run until `until` holds, and fails with the last value seen
 * once the deadline passes. A throw from `read` counts as a value and is retried.
 *
 * With `rateLimits`, time this wait's own reads spent in the GitHub client's rate-limit
 * waits does not count against the deadline (up to `extendUntil`). When that cap, or the
 * caller's `cutBy`, leaves the wait less than its full window of time not lost to rate
 * limiting, the timeout is a `RateLimitedWait` naming those waits instead.
 */
export async function waitFor<T>(
  read: () => Promise<T>,
  until: (value: T) => boolean,
  options: WaitOptions,
): Promise<T> {
  const now = options.now ?? Date.now;
  const pause = options.sleep ?? sleep;
  const interval = options.intervalMs ?? 10_000;
  const { signal, rateLimits, extendUntil, onRateLimited } = options;
  const start = now();
  const base = start + options.deadlineMs;
  const own: RateLimitWaited[] = [];
  const sink = (w: RateLimitWaited) => {
    own.push(w);
    onRateLimited?.(w);
  };
  const readOnce = rateLimits ? () => rateLimits.observe(read, sink) : read;
  const lostMs = () => (own.length ? rateLimitedMs(own, start, now()) : 0);
  const end = () => {
    const extended = base + lostMs();
    return extendUntil === undefined ? extended : Math.min(extended, Math.max(extendUntil, base));
  };
  let last: unknown;
  for (;;) {
    throwIfAborted(signal);
    try {
      const value = await untilAborted(readOnce(), signal);
      if (until(value)) return value;
      last = value;
    } catch (error) {
      throwIfAborted(signal);
      last = `error: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (now() >= end()) break;
    await untilAborted(pause(Math.max(0, Math.min(interval, end() - now()))), signal);
  }
  const lost = lostMs();
  const window = `${secs(options.deadlineMs)} s`;
  const cutBy = options.cutBy ?? [];
  if (cutBy.length) {
    const waits = [...cutBy, ...own];
    throw new RateLimitedWait(
      `run state: the wait for ${options.what} timed out after ${window}, a window the work bound had cut short ` +
        `because the harness's earlier GitHub rate-limit waits used up its time: ${describeWaits(waits)}`,
      waits,
    );
  }
  if (lost > 0 && now() - start - lost < options.deadlineMs) {
    const bound = extendUntil === undefined ? '' : ` past the work bound at ${iso(extendUntil)}`;
    throw new RateLimitedWait(
      `run state: the wait for ${options.what} lost ${secs(lost)} s of its ${window} window to the harness's GitHub ` +
        `rate-limit waits (${describeWaits(own)}), and its deadline could not be extended${bound}`,
      own,
    );
  }
  const notCounted = lost > 0 ? `; ${secs(lost)} s of harness rate-limit waits not counted` : '';
  throw new Error(`timed out after ${window} waiting for ${options.what}; last seen: ${show(last)}${notCounted}`);
}
