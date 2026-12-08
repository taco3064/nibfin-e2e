/**
 * Which delivered Issue a failing scenario's `request` is assigned from: the one whose rules
 * selected the scenario, the last delivered when several did (Proposal R8.20, R4.20).
 */

/** One delivered Issue and the scenarios its rules selected. */
export interface Attribution {
  url: string;
  issue?: string;
  /** When the Issue closed as delivered; without it the entry never supplies an Assignee. */
  closedAt?: string;
  /** The login of the Issue's first Assignee. */
  assignee?: string;
  scenarios: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates the `sources` or `carried` list of a plan, which is untrusted; a missing list is empty. */
export function readAttributions(raw: unknown): Attribution[] | { error: string } {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return { error: 'not a list' };
  const out: Attribution[] = [];
  for (const [i, item] of raw.entries()) {
    if (!isObject(item) || typeof item.url !== 'string') return { error: `[${i}] must be an object with a url` };
    const { url, issue, closedAt, assignee, scenarios = [] } = item;
    if (!Array.isArray(scenarios) || !scenarios.every((s) => typeof s === 'string'))
      return { error: `[${i}].scenarios must be a list of strings` };
    out.push({
      url,
      ...(typeof issue === 'string' ? { issue } : {}),
      ...(typeof closedAt === 'string' && !Number.isNaN(Date.parse(closedAt)) ? { closedAt } : {}),
      ...(typeof assignee === 'string' && assignee !== '' ? { assignee } : {}),
      scenarios: scenarios as string[],
    });
  }
  return out;
}

/** Adds entries to a list, one per Issue URL, uniting the scenarios of entries for the same Issue. */
export function mergeAttributions(into: readonly Attribution[], more: readonly Attribution[]): Attribution[] {
  const byUrl = new Map(into.map((a) => [a.url, a]));
  for (const a of more) {
    const prior = byUrl.get(a.url);
    byUrl.set(a.url, prior ? { ...a, scenarios: [...new Set([...prior.scenarios, ...a.scenarios])] } : a);
  }
  return [...byUrl.values()];
}

/**
 * The first Assignee of the last delivered Issue that selected any of the scenarios, and that
 * Issue. When that Issue has no Assignee there is none: an earlier delivery does not stand in.
 */
export function assigneeFor(
  scenarioIds: readonly string[],
  attributions: readonly Attribution[],
): { login: string; from: string } | undefined {
  let last: { at: number; entry: Attribution } | undefined;
  for (const entry of attributions) {
    if (entry.closedAt === undefined || !entry.scenarios.some((s) => scenarioIds.includes(s))) continue;
    const at = Date.parse(entry.closedAt);
    if (!last || at >= last.at) last = { at, entry };
  }
  return last?.entry.assignee === undefined ? undefined : { login: last.entry.assignee, from: last.entry.url };
}
