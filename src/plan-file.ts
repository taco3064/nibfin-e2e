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

/**
 * The gate's failure history for ordering a leg's scenarios: when read, the window of earlier
 * runs it covers and, per scenario id, its recent failures and a score (higher runs earlier);
 * otherwise why it could not be read. Ids the registry does not know are ignored.
 */
export type PlanHistory =
  | { window: { runs: number; since: string }; scenarios: Record<string, { failures: number; score: number }> }
  | { reason: string };

/** What the harness takes from the gate's plan. */
export interface PlanFile {
  selection: Selection;
  /** Every rule an open scope Issue lists, selected or not. */
  waiting: WaitingRule[];
  realAi: boolean;
  /**
   * When present, each leg runs only the listed scenarios of the selection on its platform; the
   * selected rules still decide coverage and which scenarios are skipped as waiting. Absent: every
   * selected scenario runs.
   */
  scenarios?: ScenarioRestriction;
  /** Absent in older plans and when the gate gave none: the legs run in registry order. */
  history?: PlanHistory;
}

const HISTORY_ERROR =
  'history must be {"window":{"runs":…,"since":"…"},"scenarios":{"<id>":{"failures":…,"score":…}}} or {"reason":"…"}';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is an object with exactly these keys. */
function hasKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** The validated history, copied; undefined when it is malformed. */
function parseHistory(raw: unknown): PlanHistory | undefined {
  if (hasKeys(raw, ['reason'])) return typeof raw.reason === 'string' ? { reason: raw.reason } : undefined;
  if (!hasKeys(raw, ['window', 'scenarios'])) return undefined;
  const { window: w, scenarios: s } = raw;
  if (!hasKeys(w, ['runs', 'since']) || !isCount(w.runs) || typeof w.since !== 'string' || !isRecord(s)) return undefined;
  const entries: [string, { failures: number; score: number }][] = [];
  for (const [id, e] of Object.entries(s)) {
    if (!hasKeys(e, ['failures', 'score']) || !isCount(e.failures)) return undefined;
    if (typeof e.score !== 'number' || !Number.isFinite(e.score) || e.score < 0) return undefined;
    entries.push([id, { failures: e.failures, score: e.score }]);
  }
  // fromEntries defines each id as an own property, so an id such as "__proto__" stays data.
  return { window: { runs: w.runs, since: w.since }, scenarios: Object.fromEntries(entries) };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * Reads the selection, the mode, the waiting rules and the optional scenario restriction from a
 * parsed plan; the selection is still validated by `select()`. A plan without `realAi` (written
 * before the field existed) reads as without real AI; real AI with a rule selection is invalid
 * (Proposal R8.27). The restriction is only valid with a rule selection, and must list scenario
 * ids for exactly the leg platforms. The optional failure history (`PlanHistory`) is valid with any
 * selection. Errors do not name the file; the caller adds that.
 */
export function parsePlan(raw: unknown): PlanFile | { error: string } {
  const plan = raw as {
    selection?: { all?: unknown; rules?: unknown; scenarios?: unknown };
    waiting?: unknown;
    realAi?: unknown;
    history?: unknown;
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
  let history: PlanHistory | undefined;
  if (plan?.history !== undefined) {
    history = parseHistory(plan.history);
    if (!history) return { error: HISTORY_ERROR };
  }
  return {
    selection,
    waiting: w.map((x: WaitingRule) => ({ id: x.id, issues: x.issues })),
    realAi: real === true,
    ...(scenarios ? { scenarios } : {}),
    ...(history ? { history } : {}),
  };
}
