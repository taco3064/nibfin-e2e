import { CASES } from '../../scenarios/config-rejections.ts';
import type { AcceptedCase, RejectionCase } from '../../scenarios/config-rejections.ts';
import { EXEC } from './kit.ts';
import { simulate } from './sim.ts';
import type { JobPlan } from './sim.ts';

/** The cases whose `.nibfin/settings.json` Nibfin must reject. */
export const REJECTIONS = CASES.filter((k): k is RejectionCase => k.expect !== 'accepted');

/** The one case whose `.nibfin/settings.json` Nibfin must accept. */
export const ACCEPTED_CASE = CASES.find((k): k is AcceptedCase => k.expect === 'accepted') as AcceptedCase;

/** What a Job on an accepted `.nibfin/settings.json` leaves: a published Shape and no pending. */
export const ACCEPTED: JobPlan = { labels: ['shaped'], comments: [], log: '' };

/** The case a fixture Issue was opened for, read from its title. */
export const caseOf = (sim: ReturnType<typeof simulate>, issue: number) =>
  (sim.repo(EXEC).issues.find((i) => i.number === issue)?.title ?? '').replace('e2e config rejection: ', '');

/**
 * `simulate`, with the accepted case's Issue answered by ACCEPTED. `plan` is still called for every
 * Job, so a plan that counts its calls counts in CASES order, and a `hold` it sets still applies.
 */
export function withAccepted(plan: () => JobPlan, extra?: Parameters<typeof simulate>[1]) {
  const sim: ReturnType<typeof simulate> = simulate((_repo, issue) => {
    const p = plan();
    return caseOf(sim, issue) === ACCEPTED_CASE.name ? { ...ACCEPTED, ...(p.hold ? { hold: p.hold } : {}) } : p;
  }, extra);
  return sim;
}
