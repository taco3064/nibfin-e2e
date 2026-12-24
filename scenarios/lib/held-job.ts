// Ends a wait for a fixture's Job containers when nibfin-host holds the Issue's job: a held job
// starts no container, so no container event would end the wait before its deadline.
import { throwIfAborted, untilAborted } from '../../src/abort.ts';
import { redact } from './checks.ts';
import type { ContainerEvent, Watch } from './containers.ts';
import { jobListProblem, jobText, readHostStatus } from './host-status.ts';
import { message } from './kit.ts';
import type { Kit } from './kit.ts';
import { DEADLINE } from './waits.ts';

/** The pause between two looks for a held job. */
const CHECK_MS = 30_000;

export interface HeldJobCheck {
  /**
   * Reads nibfin-host's jobs once and throws when a job of the Issue has stayed held for
   * `DEADLINE.held`; `what` names what the caller waits for.
   */
  check(what: string): Promise<void>;
  /** Forgets the held job seen so far, so a later hold is timed afresh. */
  forget(): void;
}

/**
 * Follows the held job of one Issue over successive status reads. A read that fails, or that lacks
 * the job from a list not known to be complete, says nothing about it; only a read showing the job
 * held can throw. A hold is timed from the read that first saw it, as status names no such time.
 */
export function heldJobCheck(
  kit: Pick<Kit, 'ghNibfin' | 'now' | 'log' | 'secrets' | 'signal'>,
  repo: string,
  issue: number,
): HeldJobCheck {
  let held: { id: string; since: number } | undefined;
  let failing = false;
  return {
    forget: () => {
      held = undefined;
    },
    async check(what) {
      let status;
      try {
        status = await untilAborted(readHostStatus(kit.ghNibfin), kit.signal);
      } catch (error) {
        throwIfAborted(kit.signal);
        if (!failing) kit.log(redact(`looking for a held job of ${repo}#${issue} failed: ${message(error)}`, kit.secrets()));
        failing = true;
        return;
      }
      throwIfAborted(kit.signal);
      failing = false;
      const jobs = (status.nibfinHost?.jobs ?? []).filter(
        (j) => j.issue === issue && j.repo.toLowerCase() === repo.toLowerCase(),
      );
      const now = kit.now();
      if (held) {
        const { id, since } = held;
        const job = jobs.find((j) => j.id === id);
        if (job?.state === 'held') {
          if (now - since < DEADLINE.held) return;
          throw new Error(
            `nibfin-host has held ${jobText(job)} for ${Math.round((now - since) / 1000)} s while the step waited for ${what}`,
          );
        }
        if (job || jobListProblem(status) === undefined) held = undefined;
      }
      const next = jobs.find((j) => j.state === 'held');
      if (next) held = { id: next.id, since: now };
    },
  };
}

/** Whether a watched container has started and not ended. */
const running = (events: ContainerEvent[]) =>
  events.some((s) => s.kind === 'start' && !events.some((d) => d.kind === 'died' && d.id === s.id));

/**
 * `wait`, a wait of `watch`, which also fails once `held` finds the Issue's job held for too long.
 * No status is read while a watched container runs: the job is then under way. The wait's own result
 * or error wins when it settles first, after a status read already in progress has ended.
 */
export async function failWhenHeld<T>(
  kit: Pick<Kit, 'sleep'>,
  watch: Pick<Watch, 'events'>,
  held: HeldJobCheck,
  what: string,
  wait: Promise<T>,
): Promise<T> {
  let settled = false;
  let wake = () => {};
  const woken = new Promise<void>((resolve) => (wake = resolve));
  // Handled from here on, so a wait abandoned for a held job may still be rejected by `watch.stop()`.
  const result = wait.finally(() => {
    settled = true;
    wake();
  });
  const checks = (async () => {
    while (!settled) {
      await Promise.race([kit.sleep(CHECK_MS), woken]);
      if (settled) return;
      if (running(watch.events)) held.forget();
      else await held.check(what);
    }
  })();
  try {
    await Promise.race([result, checks]);
  } finally {
    // An abort also ends a read in progress, so this never waits for one then.
    if (settled) await checks.catch(() => {});
  }
  return result;
}
