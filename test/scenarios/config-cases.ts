import { CASES } from '../../scenarios/config-rejections.ts';
import type { AcceptedCase, RejectionCase } from '../../scenarios/config-rejections.ts';
import { EXEC } from './kit.ts';
import { simulate } from './sim.ts';
import type { JobPlan } from './sim.ts';

/** The cases whose files Nibfin must reject. */
export const REJECTIONS = CASES.filter((k): k is RejectionCase => k.expect !== 'accepted');

/** Every case whose files Nibfin must accept. */
export const ACCEPTED_CASES = CASES.filter((k): k is AcceptedCase => k.expect === 'accepted');

/** The `verify` case: the accepted case the older tests are about. */
export const ACCEPTED_CASE = ACCEPTED_CASES.find((k) => k.name === 'verify declared with waitForCi') as AcceptedCase;

/** The accepted Containerfile case. */
export const ACCEPTED_CONTAINERFILE = ACCEPTED_CASES.find((k) => k.name.startsWith('Containerfile')) as AcceptedCase;

/** What a Job on accepted files leaves: a published Shape and no pending. */
export const ACCEPTED: JobPlan = { labels: ['shaped'], comments: [], log: '' };

/** The case a fixture Issue was opened for, read from its title. */
export const caseOf = (sim: ReturnType<typeof simulate>, issue: number) =>
  (sim.repo(EXEC).issues.find((i) => i.number === issue)?.title ?? '').replace('e2e config rejection: ', '');

/** Whether the case is an accepted one. */
export const isAccepted = (name: string) => ACCEPTED_CASES.some((k) => k.name === name);

/**
 * `simulate`, with every accepted case's Issue answered by ACCEPTED. `plan` is still called for every
 * Job, so a plan that counts its calls counts in CASES order, and a `hold` it sets still applies.
 */
export function withAccepted(plan: () => JobPlan, extra?: Parameters<typeof simulate>[1]) {
  const sim: ReturnType<typeof simulate> = simulate((_repo, issue) => {
    const p = plan();
    return isAccepted(caseOf(sim, issue)) ? { ...ACCEPTED, ...(p.hold ? { hold: p.hold } : {}) } : p;
  }, extra);
  return sim;
}
