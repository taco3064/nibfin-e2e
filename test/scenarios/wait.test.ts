import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  RateLimitedWait,
  rateLimitCut,
  rateLimitedCause,
  rateLimitedNotStarted,
  waitFor,
} from '../../scenarios/lib/wait.ts';
import type { RateLimitWaited } from '../../src/host/github.ts';
import { createRateLimitTracker } from '../../src/host/ratelimit.ts';

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const PATH = '/repos/o/exec/issues/1228/comments';

/** A fake clock: `sleep` and simulated rate-limit waits move it forward at once. */
function clock() {
  let t = T0;
  const pauses: number[] = [];
  return {
    now: () => t,
    advance: (ms: number) => void (t += ms),
    sleep: async (ms: number) => {
      pauses.push(ms);
      t += ms;
    },
    pauses,
  };
}

const waited = (startedAt: number, ms: number, path = PATH): RateLimitWaited => ({
  method: 'GET',
  path,
  status: 403,
  startedAt,
  ms,
  until: startedAt + ms,
});

/**
 * A read as the GitHub client makes it: on the listed calls (1-based) it first waits `ms` for a
 * rate limit, reporting the wait to the tracker the way the client's `onWait` does.
 */
function rateLimitedRead(
  c: ReturnType<typeof clock>,
  record: (w: RateLimitWaited) => void,
  waits: Record<number, number>,
  values: (call: number) => number,
) {
  let calls = 0;
  const read = async () => {
    calls++;
    const ms = waits[calls];
    if (ms) {
      record(waited(c.now(), ms));
      c.advance(ms);
    }
    return values(calls);
  };
  return { read, calls: () => calls };
}

test('a timeout with no rate-limit wait fails exactly as before', async () => {
  const c = clock();
  const tracker = createRateLimitTracker();
  const err = await waitFor(async () => 1, (v) => v === 2, {
    what: 'x',
    deadlineMs: 60_000,
    intervalMs: 10_000,
    now: c.now,
    sleep: c.sleep,
    rateLimits: tracker,
    extendUntil: T0 + 30 * MIN,
  }).catch((e: unknown) => e);
  ok(err instanceof Error && !(err instanceof RateLimitedWait));
  equal(err.message, 'timed out after 60 s waiting for x; last seen: 1');
  equal(c.now(), T0 + 60_000);
});

test('a window the work bound cuts after a rate-limit wait is run state naming the path, seconds and reset', async () => {
  const c = clock();
  const tracker = createRateLimitTracker();
  const r = rateLimitedRead(c, tracker.record, { 1: 26 * MIN }, () => 0);
  const seen: RateLimitWaited[] = [];
  const err = await waitFor(r.read, (v) => v === 1, {
    what: '#1228 to get pending',
    deadlineMs: 15 * MIN,
    intervalMs: 20_000,
    now: c.now,
    sleep: c.sleep,
    rateLimits: tracker,
    extendUntil: T0 + 20 * MIN,
    onRateLimited: (w) => seen.push(w),
  }).catch((e: unknown) => e);
  ok(err instanceof RateLimitedWait);
  match(err.message, /^run state: the wait for #1228 to get pending lost 1560 s of its 900 s window/);
  match(err.message, new RegExp(`GET ${PATH} waited 1560 s until ${new Date(T0 + 26 * MIN).toISOString()}`));
  match(err.message, new RegExp(`past the work bound at ${new Date(T0 + 20 * MIN).toISOString()}`));
  doesNotMatch(err.message, /last seen/);
  deepEqual(err.waits, [waited(T0, 26 * MIN)]);
  deepEqual(seen, [waited(T0, 26 * MIN)]);
  equal(r.calls(), 1);
});

test('a rate-limit wait that ends before the extended deadline is given back and the wait then succeeds', async () => {
  const c = clock();
  const tracker = createRateLimitTracker();
  // Rate-limited for 26 min on the first read; the state appears on the third read.
  const r = rateLimitedRead(c, tracker.record, { 1: 26 * MIN }, (n) => (n >= 3 ? 1 : 0));
  equal(
    await waitFor(r.read, (v) => v === 1, {
      what: 'x',
      deadlineMs: 15 * MIN,
      intervalMs: 20_000,
      now: c.now,
      sleep: c.sleep,
      rateLimits: tracker,
      extendUntil: T0 + 70 * MIN,
    }),
    1,
  );
  equal(r.calls(), 3);
});

test('without extendUntil all of the wait own rate-limited time is given back, and only that', async () => {
  const c = clock();
  const tracker = createRateLimitTracker();
  const r = rateLimitedRead(c, tracker.record, { 1: 2 * 60 * MIN }, () => 0);
  const err = await waitFor(r.read, () => false, {
    what: 'x',
    deadlineMs: 15 * MIN,
    intervalMs: 60_000,
    now: c.now,
    sleep: c.sleep,
    rateLimits: tracker,
  }).catch((e: unknown) => e);
  ok(err instanceof Error && !(err instanceof RateLimitedWait));
  equal(err.message, 'timed out after 900 s waiting for x; last seen: 0; 7200 s of harness rate-limit waits not counted');
  // 2 h given back plus exactly the 15 min window of time not lost to rate limiting.
  equal(c.now(), T0 + 135 * MIN);
});

test('an abort during a rate-limit wait ends the wait at once with the abort reason, not run state', async () => {
  const tracker = createRateLimitTracker();
  const controller = new AbortController();
  const reason = new Error('work limit reached');
  let reads = 0;
  const pending = waitFor(
    () => {
      reads++;
      tracker.record(waited(Date.now(), 60 * MIN));
      setTimeout(() => controller.abort(reason), 5);
      return new Promise<number>(() => {}); // the client's sleep, which takes no signal
    },
    () => true,
    { what: 'x', deadlineMs: 15 * MIN, rateLimits: tracker, extendUntil: Date.now() + 20 * MIN, signal: controller.signal },
  );
  const started = Date.now();
  const err = await pending.catch((e: unknown) => e);
  equal(err, reason);
  ok(!(rateLimitedCause(err) instanceof RateLimitedWait));
  ok(Date.now() - started < 5_000);
  equal(reads, 1);
});

test('a rate-limit wait of another call chain does not extend the deadline; overlapping waits count once', async () => {
  const c = clock();
  const tracker = createRateLimitTracker();
  const other: RateLimitWaited[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  // Another scenario's read on the same client, waiting in its own chain.
  const elsewhere = tracker.observe(async () => {
    await gate;
    tracker.record(waited(T0, 60 * MIN, '/search/issues'));
  }, (w) => other.push(w));
  let calls = 0;
  const err = await waitFor(
    async () => {
      calls++;
      if (calls === 1) {
        release();
        await elsewhere;
        // Two parallel reads inside one read(), waiting over overlapping spans.
        tracker.record(waited(c.now(), 10 * MIN));
        tracker.record(waited(c.now() + 5 * MIN, 10 * MIN));
        c.advance(15 * MIN);
      }
      return 0;
    },
    () => false,
    { what: 'x', deadlineMs: 15 * MIN, intervalMs: 60_000, now: c.now, sleep: c.sleep, rateLimits: tracker },
  ).catch((e: unknown) => e);
  ok(err instanceof Error);
  match(err.message, /; 900 s of harness rate-limit waits not counted$/);
  equal(c.now(), T0 + 30 * MIN);
  deepEqual(other.map((w) => w.path), ['/search/issues']);
});

test('a timeout of a window cut by earlier rate-limit waits is run state naming them', async () => {
  const c = clock();
  const earlier = [waited(T0 - 40 * MIN, 26 * MIN, '/repos/o/exec/issues/1228/events')];
  const err = await waitFor(async () => 0, () => false, {
    what: 'a finished resolution record on #1228',
    deadlineMs: 5 * MIN,
    intervalMs: 60_000,
    now: c.now,
    sleep: c.sleep,
    rateLimits: createRateLimitTracker(),
    extendUntil: T0 + 5 * MIN,
    cutBy: earlier,
  }).catch((e: unknown) => e);
  ok(err instanceof RateLimitedWait);
  match(err.message, /^run state: the wait for a finished resolution record on #1228 timed out after 300 s, a window the work bound had cut short/);
  match(err.message, /GET \/repos\/o\/exec\/issues\/1228\/events waited 1560 s until /);
  deepEqual(err.waits, earlier);
});

test('rateLimitCut attributes a cut only when the shortfall is no more than the rate-limited time', () => {
  const earlier = [waited(T0, 10 * MIN), waited(T0 + 5 * MIN, 10 * MIN)]; // 15 min in union
  deepEqual(rateLimitCut(15 * MIN, 0, earlier), earlier);
  deepEqual(rateLimitCut(15 * MIN, -30 * MIN, earlier), earlier);
  deepEqual(rateLimitCut(20 * MIN, 6 * MIN, earlier), earlier);
  equal(rateLimitCut(20 * MIN, 4 * MIN, earlier), undefined);
  equal(rateLimitCut(15 * MIN, 15 * MIN, earlier), undefined);
  equal(rateLimitCut(15 * MIN, 0, []), undefined);
});

test('rateLimitedCause finds a RateLimitedWait through the cause chain', () => {
  const rl = rateLimitedNotStarted('x', [waited(T0, MIN)], 'budget text');
  match(rl.message, /^run state: the wait for x was not started: .*GET .* waited 60 s until .*; budget text$/);
  equal(rateLimitedCause(rl), rl);
  equal(rateLimitedCause(new Error('outer', { cause: new Error('mid', { cause: rl }) })), rl);
  equal(rateLimitedCause(new Error('plain')), undefined);
  equal(rateLimitedCause('text'), undefined);
});
