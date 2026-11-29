import type { WaitingRule } from './run.ts';
import type { Selection } from './select.ts';

/**
 * The platforms the retest legs of `e2e.yml` run on (its `run` matrix: windows-2025 and
 * ubuntu-24.04). A plan's per-platform scenario restriction names exactly these.
 */
export const LEG_PLATFORMS = ['windows', 'linux'] as const;
export type LegPlatform = (typeof LEG_PLATFORMS)[number];

/** Per leg platform, the only scenarios a run of the plan executes. */
export type ScenarioRestriction = Record<LegPlatform, string[]>;

/** What the harness takes from the gate's plan. */
export interface PlanFile {
  selection: Selection;
  waiting: WaitingRule[];
  realAi: boolean;
  /**
   * When present, each leg runs only the listed scenarios of the selection on its platform; the
   * selected rules still decide coverage and waiting. Absent: every selected scenario runs.
   */
  scenarios?: ScenarioRestriction;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * Reads the selection, the mode, the waiting rules and the optional scenario restriction from a
 * parsed plan; the selection is still validated by `select()`. A plan without `realAi` (written
 * before the field existed) reads as without real AI; real AI with a rule selection is invalid
 * (Proposal R8.27). The restriction is only valid with a rule selection, and must list scenario
 * ids for exactly the leg platforms. Errors do not name the file; the caller adds that.
 */
export function parsePlan(raw: unknown): PlanFile | { error: string } {
  const plan = raw as {
    selection?: { all?: unknown; rules?: unknown; scenarios?: unknown };
    waiting?: unknown;
    realAi?: unknown;
  } | null;
  const sel = plan?.selection;
  let selection: Selection;
  if (sel?.all === true) selection = { all: true };
  else if (sel?.all === false && isStringArray(sel.rules)) selection = { all: false, rules: sel.rules, sections: [] };
  else return { error: 'selection must be {"all":true} or {"all":false,"rules":[…]}' };
  let scenarios: ScenarioRestriction | undefined;
  if (sel.scenarios !== undefined) {
    const s = sel.scenarios as Record<string, unknown> | null;
    const keys = typeof s === 'object' && s !== null && !Array.isArray(s) ? Object.keys(s).sort() : [];
    if (
      selection.all ||
      keys.join(',') !== [...LEG_PLATFORMS].sort().join(',') ||
      !LEG_PLATFORMS.every((p) => isStringArray(s?.[p]))
    )
      return { error: 'selection.scenarios must be {"windows":[…],"linux":[…]} with a rule selection' };
    scenarios = { windows: [...(s?.windows as string[])], linux: [...(s?.linux as string[])] };
  }
  const w = plan?.waiting;
  if (!Array.isArray(w) || !w.every((x) => typeof x?.id === 'string' && isStringArray(x?.issues))) {
    return { error: 'waiting must be a list of {"id","issues":[…]}' };
  }
  const real = plan?.realAi;
  if (real !== undefined && typeof real !== 'boolean') return { error: 'realAi must be true or false' };
  if (real === true && !selection.all)
    return { error: 'realAi is only for an --all selection; retests and rule or section runs never use real AI' };
  return {
    selection,
    waiting: w.map((x: WaitingRule) => ({ id: x.id, issues: x.issues })),
    realAi: real === true,
    ...(scenarios ? { scenarios } : {}),
  };
}
