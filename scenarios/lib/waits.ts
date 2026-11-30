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
  /** A Job's log after its container died: the Job's own post steps finish first. */
  jobLog: 5 * MIN,
  /** A restarted Runner showing online again on GitHub. */
  runnerOnline: 5 * MIN,
  /**
   * The init PR's required checks: the sandbox CI job has a 30-minute timeout on a
   * GitHub-hosted runner, plus room for queueing.
   */
  initChecks: 40 * MIN,
} as const;

/**
 * The only remote waits: GitHub state no local event reports (the finish Job on a
 * GitHub-hosted runner, a Job's log after its container ended, a restarted Runner's
 * registration, the required checks of the init PR before provisioning merges it). Re-reads every `intervalMs` until `check` returns a value or the
 * deadline passes, then throws naming `what`. They observe the system under test and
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
