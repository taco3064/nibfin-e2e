import { throwIfAborted } from '../../src/abort.ts';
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
  /** A restarted nibfin-host connecting to the Worker again. */
  runnerOnline: 5 * MIN,
  /** GitHub's branch read lagging a fast-forward of main that already succeeded. */
  mainSettle: 30_000,
  /** An Issue still reading open after the harness closed it, closed again until it reads closed. */
  issueSettle: 60_000,
} as const;

/**
 * The only remote waits: state no local event reports (what a Job's stage shows on GitHub, and
 * nibfin-host's jobs, its slots and its link to the Worker, which `gh nibfin status --json`
 * reports, main's head after a fixture fast-forward, and an Issue's state after the harness closed it). Re-reads every `intervalMs` until `check` returns a value or the deadline passes,
 * then throws naming `what`. They observe the system under test and
 * drive no Nibfin work. They end with the abort reason once `kit.signal` aborts.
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
