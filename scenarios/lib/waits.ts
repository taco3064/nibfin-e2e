import { throwIfAborted } from '../../src/abort.ts';
import { SETTINGS_WAIT_MS } from '../../src/host/sandbox.ts';
import type { Kit } from './kit.ts';

const MIN = 60_000;

/** Every deadline the scenarios use, in one place. */
export const DEADLINE = {
  shape: 60 * MIN,
  deliver: 120 * MIN,
  review: 60 * MIN,
  rejected: 15 * MIN,
  quiesce: 15 * MIN,
  finish: 20 * MIN,
  /** A Job's log after its container died: nibfin-host finishes its own steps and reports to the Worker first. */
  jobLog: 5 * MIN,
  /** A job nibfin-host holds that has not continued: a reconnect, one of the events that continue it, fits in this. */
  held: 5 * MIN,
  /** A restarted nibfin-host connecting to the Worker again. */
  runnerOnline: 5 * MIN,
  /** GitHub's branch read lagging a fast-forward of main that already succeeded. */
  mainSettle: 30_000,
  /** An Issue still reading open after the harness closed it, closed again until it reads closed. */
  issueSettle: 60_000,
  /** A repository's settings reading back what a write set: the same window as the harness teardown's settings read-back. */
  settingsSettle: SETTINGS_WAIT_MS,
} as const;

/** The pause between reads of a settings read-back; the same as the harness teardown's settings read-back. */
export const SETTINGS_READ_MS = 3_000;

/**
 * The only remote waits: state no local event reports (what a Job's stage shows on GitHub, and
 * nibfin-host's jobs, its slots and its link to the Worker, which `gh nibfin status --json`
 * reports, the Worker's queued and running jobs in that output, main's head after a fixture
 * fast-forward, and an Issue's state after the harness closed it; `remoteReads` is the variant for
 * a read-back that is judged afterwards and keeps every read). Re-reads every `intervalMs` until
 * `check` returns a value or the deadline passes, then throws naming `what`. They observe the system
 * under test and drive no Nibfin work. They end with the abort reason once `kit.signal` aborts.
 * The one other loop over such a read is `failWhenHeld` in held-job.ts, which looks for a held job
 * beside a container wait.
 */
export async function remoteWait<T>(
  kit: Pick<Kit, 'now' | 'sleep' | 'signal'>,
  what: string,
  deadlineMs: number,
  intervalMs: number,
  check: () => Promise<T | undefined>,
): Promise<T> {
  const end = kit.now() + deadlineMs;
  for (;;) {
    throwIfAborted(kit.signal);
    const got = await check();
    if (got !== undefined) return got;
    if (kit.now() >= end) throw new Error(`timed out after ${Math.round(deadlineMs / 1000)} s waiting for ${what}`);
    await kit.sleep(intervalMs);
  }
}

/** One read of a bounded read-back: when it was taken (the kit's clock, ms) and what it returned. */
export interface Read<T> {
  at: number;
  value: T;
}

/**
 * A bounded read-back: reads at once, then every `intervalMs`, until `holds` accepts a value or the deadline
 * passes. Unlike `remoteWait` it never throws on the deadline: it returns every read in order, so the caller
 * judges the last one and can name all of them. A read that throws propagates, and the wait ends with the abort
 * reason once `kit.signal` aborts.
 */
export async function remoteReads<T>(
  kit: Pick<Kit, 'now' | 'sleep' | 'signal'>,
  deadlineMs: number,
  intervalMs: number,
  read: () => Promise<T>,
  holds: (value: T) => boolean,
): Promise<Read<T>[]> {
  const reads: Read<T>[] = [];
  const end = kit.now() + deadlineMs;
  for (;;) {
    throwIfAborted(kit.signal);
    const value = await read();
    reads.push({ at: kit.now(), value });
    if (holds(value) || kit.now() >= end) return reads;
    await kit.sleep(intervalMs);
  }
}
