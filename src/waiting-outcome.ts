import { parseRuleId } from './coverage.ts';
import type { RuleId, ScenarioOutcome } from './types.ts';

/** `value` as a `failedRules` list: a non-empty list of rule ids, or nothing. A list with any other entry is none. */
export function ruleList(value: unknown): RuleId[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.every((r) => parseRuleId(r) !== undefined) ? [...(value as RuleId[])] : undefined;
}

/** `rule R… is waiting on …`, per rule, as skipped and marked scenarios name what they wait on. */
export function waitingOn(rules: readonly RuleId[], waiting: ReadonlyMap<string, readonly string[]>): string {
  return rules.map((r) => `rule ${r} is waiting on ${(waiting.get(r) ?? []).join(', ')}`).join('; ');
}

/**
 * A scenario that ran and failed only on waiting rules is `waiting`, not `failed`: the Proposal is
 * ahead of the implementation there, so nothing is filed for it (Proposal R8.20). The reason names
 * the rules and their Issues and keeps what the failing checks observed (Proposal R1.14). Every
 * other outcome is returned as it is: a failure without `failedRules`, one with a failing rule that
 * is not waiting, and one that names a causing scenario all stay `failed`.
 */
export function waitingOutcome(
  outcome: ScenarioOutcome,
  waiting: ReadonlyMap<string, readonly string[]>,
): ScenarioOutcome {
  const { status, reason, failedRules, causedBy } = outcome;
  if (status !== 'failed' || causedBy !== undefined || !failedRules?.length) return outcome;
  if (!failedRules.every((r) => waiting.has(r))) return outcome;
  return {
    status: 'waiting',
    reason: `${waitingOn(failedRules, waiting)}; the scenario ran and failed only on waiting rules, observed: ${reason}`,
    failedRules,
  };
}
