import { parseRuleId } from '../../src/coverage.ts';
import type { RuleId } from '../../src/types.ts';

/**
 * The structured rules of a failed outcome, from the rule of each of its failing checks
 * (`undefined` for a failure that is no verdict on a rule). The gate marks a scenario as waiting
 * only when every failing check is a verdict on one waiting rule (Proposal R8.20), so anything that
 * is not exactly one valid rule id, such as `run state` or two ids in one string, leaves the field
 * out: the failure is then filed as a request.
 */
export function failedRules(rules: readonly (string | undefined)[]): { failedRules?: RuleId[] } {
  const tied = rules.filter((r): r is string => parseRuleId(r) !== undefined);
  if (!rules.length || tied.length !== rules.length) return {};
  return { failedRules: [...new Set(tied)] };
}
