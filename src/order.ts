import type { Scenario, ScenarioOrder } from './types.ts';

/** Splits scenarios into groups run one after another: each maximal run of consecutive `concurrent` scenarios is one group, every other scenario is a group of its own. */
export function scenarioGroups(list: Scenario[]): Scenario[][] {
  const groups: Scenario[][] = [];
  for (const s of list) {
    const last = groups[groups.length - 1];
    if (s.concurrent && last?.[0]?.concurrent) last.push(s);
    else groups.push([s]);
  }
  return groups;
}

/** The scenario with its order declaration set, for the lists in the registry. */
export function ordered(s: Scenario, order: ScenarioOrder): Scenario {
  return { ...s, order };
}

/** Where one scenario of the leg ended up: its index in registry order and in run order, its score, and the scenario whose score pulled it forward. */
export interface Placement {
  id: string;
  from: number;
  to: number;
  score?: number;
  /** Set when a scenario that must run after this one has a higher score and so moved this one forward with it. */
  liftedBy?: string;
}

export interface ScenarioOrdering {
  /** The groups to run, in run order; each is a group of `scenarioGroups` over the registry-order list. */
  groups: Scenario[][];
  /** One entry per scenario, in run order. */
  placements: Placement[];
  /** Set when the declarations could not be satisfied and registry order was kept: why. */
  fallback?: string;
}

/**
 * The order to run a leg's scenarios in, from their registry order and an optional score per
 * scenario id (higher runs earlier). It never breaks an order declaration of a scenario in
 * `list` (`Scenario.order`) and never changes the concurrent groups: today's `scenarioGroups`
 * over `list` gives the groups, and each moves as a unit, with a `rightAfter` group attached to
 * the one it follows.
 *
 * A unit runs as early as its priority allows: the highest score among its own members and every
 * unit that must run after it through `after` (so a high-score scenario pulls its prerequisites
 * forward). `first` and `last` take no part in that, because their places are fixed. Among the
 * units whose prerequisites have all run, the highest priority starts first, then the highest own
 * score, then the earliest in registry order. An unscored scenario counts as 0; with no positive
 * score the registry order is returned as it is.
 */
export function orderScenarios(list: Scenario[], scores?: ReadonlyMap<string, number>): ScenarioOrdering {
  const groups = scenarioGroups(list);
  const registry = new Map(list.map((s, i) => [s.id, i]));
  const scoreOf = (id: string) => scores?.get(id) ?? 0;
  const keep = (fallback?: string): ScenarioOrdering => ({
    groups,
    placements: list.map((s, i) => placement(s.id, i, i)),
    ...(fallback === undefined ? {} : { fallback }),
  });
  const placement = (id: string, from: number, to: number, liftedBy?: string): Placement => ({
    id,
    from,
    to,
    ...(scores?.has(id) ? { score: scores.get(id) } : {}),
    ...(liftedBy === undefined ? {} : { liftedBy }),
  });
  if (!list.some((s) => scoreOf(s.id) > 0)) return keep();

  // Units: each group, or a run of groups joined by `rightAfter`.
  const units: Scenario[][][] = [];
  const unitOf = new Map<string, number>();
  for (const g of groups) {
    const anchor = g.map((s) => s.order?.rightAfter).find((x) => x !== undefined && unitOf.has(x));
    const u = anchor === undefined ? units.push([]) - 1 : (unitOf.get(anchor) as number);
    units[u]?.push(g);
    for (const s of g) unitOf.set(s.id, u);
  }
  const members = units.map((u) => u.flat());

  // Precedence edges between units; only `after` edges carry priority.
  const preds = units.map(() => new Set<number>());
  const lifting = units.map(() => new Set<number>());
  const has = (u: number, k: 'first' | 'last') => members[u]?.some((s) => s.order?.[k]) ?? false;
  members.forEach((ms, u) => {
    for (const s of ms)
      for (const a of s.order?.after ?? []) {
        const p = unitOf.get(a);
        if (p !== undefined && p !== u) {
          preds[u]?.add(p);
          lifting[p]?.add(u);
        }
      }
    for (let v = 0; v < units.length; v++) {
      if (v === u) continue;
      if (has(v, 'first') && !has(u, 'first')) preds[u]?.add(v);
      if (has(v, 'last') && !has(u, 'last')) preds[v]?.add(u);
    }
  });

  // A plain topological pass finds a cycle before any priority is computed.
  const topo: number[] = [];
  const indegree = preds.map((p) => p.size);
  const ready = indegree.flatMap((d, u) => (d === 0 ? [u] : []));
  const succs = units.map(() => [] as number[]);
  preds.forEach((p, u) => p.forEach((v) => succs[v]?.push(u)));
  while (ready.length) {
    const u = ready.pop() as number;
    topo.push(u);
    for (const v of succs[u] ?? []) if (--(indegree[v] as number) === 0) ready.push(v);
  }
  if (topo.length < units.length) {
    const stuck = members.flatMap((ms, u) => (topo.includes(u) ? [] : ms.map((s) => s.id)));
    return keep(`the order declarations form a cycle among ${stuck.join(', ')}`);
  }

  // Own score and lifted priority, from the last unit back so every later unit is already known.
  const own = members.map((ms) => ({
    score: Math.max(...ms.map((s) => scoreOf(s.id))),
    id: ms.reduce((best, s) => (scoreOf(s.id) > scoreOf(best.id) ? s : best)).id,
  }));
  const priority = own.map((o) => ({ ...o }));
  for (const u of [...topo].reverse())
    for (const v of lifting[u] ?? []) {
      const later = priority[v] as { score: number; id: string };
      if (later.score > (priority[u] as { score: number }).score) priority[u] = { ...later };
    }

  const placed = new Set<number>();
  const runOrder: number[] = [];
  const better = (a: number, b: number) => {
    const pa = priority[a]?.score ?? 0;
    const pb = priority[b]?.score ?? 0;
    if (pa !== pb) return pa > pb;
    const oa = own[a]?.score ?? 0;
    const ob = own[b]?.score ?? 0;
    if (oa !== ob) return oa > ob;
    return a < b;
  };
  while (runOrder.length < units.length) {
    let pick: number | undefined;
    for (let u = 0; u < units.length; u++) {
      if (placed.has(u) || ![...(preds[u] ?? [])].every((p) => placed.has(p))) continue;
      if (pick === undefined || better(u, pick)) pick = u;
    }
    // The topological pass above guarantees an available unit.
    runOrder.push(pick as number);
    placed.add(pick as number);
  }

  const out = runOrder.flatMap((u) => units[u] ?? []);
  const placements: Placement[] = [];
  for (const u of runOrder) {
    const p = priority[u] as { score: number; id: string };
    const liftedBy = p.score > (own[u]?.score ?? 0) ? p.id : undefined;
    for (const s of members[u] ?? []) placements.push(placement(s.id, registry.get(s.id) as number, placements.length, liftedBy));
  }
  return { groups: out, placements };
}
