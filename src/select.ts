import { parseRuleId } from './coverage.ts';
import { isExcluded } from './types.ts';
import type { MapEntry, RuleId, Scenario } from './types.ts';

export type Selection = { all: true } | { all: false; rules: string[]; sections: string[] };

export interface Selected {
  /** Selected map entries, in map order. */
  entries: MapEntry[];
  /** Selected rules the coverage map does not test, each with its reason. */
  excluded: { id: RuleId; reason: string }[];
  /** Scenarios that declare any selected rule and run in this mode, in registry order. */
  scenarios: Scenario[];
  /**
   * Real-AI smoke scenarios (`Scenario.realAi`) that declare a selected rule but are left out
   * because the run has no real AI, in registry order. Coverage still counts them.
   */
  leftOut: Scenario[];
  /** Selected covered rules that only left-out real-AI scenarios declare, each with its reason. */
  notInMode: { id: RuleId; reason: string }[];
}

/** Why a rule that only real-AI smoke scenarios cover is not run without real AI. */
export const NOT_IN_MODE = 'real-AI smoke rule (Proposal R8.27): runs only in a full run with real AI';

const SECTION = /^(0|[1-9]\d*)$/;

/**
 * The selection of a manual run of the collaborator scenarios (Proposal R8.32): exactly these
 * scenarios, with the map entries of every rule they declare. The map does not test those rules,
 * so `select` would drop the scenarios; here each such rule is listed as excluded with its reason.
 * A declared rule that the map lacks is an error.
 */
export function collaboratorSelected(entries: MapEntry[], scenarios: Scenario[]): { selected: Selected; errors: string[] } {
  const declared = new Set(scenarios.flatMap((s) => s.rules));
  const known = new Set(entries.map((e) => e.id));
  const errors = scenarios.flatMap((s) =>
    s.rules.filter((r) => !known.has(r)).map((r) => `scenario ${s.id}: declares ${r}, which is not in the coverage map`),
  );
  const chosen = entries.filter((e) => declared.has(e.id));
  return {
    selected: {
      entries: chosen,
      excluded: chosen.flatMap((e) => (isExcluded(e) ? [{ id: e.id, reason: e.notE2e }] : [])),
      scenarios: [...scenarios],
      leftOut: [],
      notInMode: [],
    },
    errors,
  };
}

/**
 * Resolves a selection against the map. `--rule` and `--section` combine as a union. Without
 * `realAi` (the default), real-AI smoke scenarios are left out, and the selected rules only they
 * declare are listed as not run in this mode (Proposal R8.27); a rule that another scenario also
 * declares still runs.
 */
export function select(
  entries: MapEntry[],
  scenarios: Scenario[],
  selection: Selection,
  options: { realAi?: boolean } = {},
): { selected: Selected; errors: string[] } {
  const realAi = options.realAi === true;
  const errors: string[] = [];
  let chosen: MapEntry[];
  if (selection.all) {
    chosen = entries;
  } else {
    const ids = new Set<string>();
    const known = new Set(entries.map((e) => e.id));
    for (const r of selection.rules) {
      if (!parseRuleId(r)) errors.push(`--rule ${r}: not a rule id (expected R<section>.<n>)`);
      else if (!known.has(r)) errors.push(`--rule ${r}: not in the coverage map`);
      else ids.add(r);
    }
    for (const s of selection.sections) {
      if (!SECTION.test(s)) {
        errors.push(`--section ${s}: not a section number`);
        continue;
      }
      const inSection = entries.filter((e) => parseRuleId(e.id)?.section === Number(s));
      if (inSection.length === 0) errors.push(`--section ${s}: no rules in the coverage map`);
      for (const e of inSection) ids.add(e.id);
    }
    chosen = entries.filter((e) => ids.has(e.id));
  }
  const ruleIds = new Set(chosen.filter((e) => !isExcluded(e)).map((e) => e.id));
  const declaring = scenarios.filter((s) => s.rules.some((r) => ruleIds.has(r)));
  const runs = (s: Scenario) => realAi || s.realAi !== true;
  const notInMode = [...ruleIds]
    .filter((id) => {
      const by = declaring.filter((s) => s.rules.includes(id));
      return by.length > 0 && !by.some(runs);
    })
    .map((id) => ({ id, reason: NOT_IN_MODE }));
  return {
    selected: {
      entries: chosen,
      excluded: chosen.flatMap((e) => (isExcluded(e) ? [{ id: e.id, reason: e.notE2e }] : [])),
      scenarios: declaring.filter(runs),
      leftOut: declaring.filter((s) => !runs(s)),
      notInMode,
    },
    errors,
  };
}
