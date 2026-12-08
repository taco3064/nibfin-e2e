import { computeCoverage } from '../coverage.ts';
import { WATCHED_REPOS } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import { select } from '../select.ts';
import { isExcluded } from '../types.ts';
import type { MapEntry, Platform, RuleId, Scenario } from '../types.ts';
import { orderScenarios } from '../order.ts';
import { historyScores, legScenarios, orderLine, releaseCheckReason } from '../run.ts';
import type { WaitingRule } from '../run.ts';
import { LEG_PLATFORMS } from '../plan-file.ts';
import type { LegPlatform, PlanHistory, ScenarioRestriction } from '../plan-file.ts';
import type { Selection } from '../select.ts';
import { mergeAttributions } from './attribution.ts';
import type { Attribution } from './attribution.ts';
import { authorityCitations } from './citations.ts';
import { decisionTable } from './decisions.ts';
import { cap, fence } from './file.ts';
import { HISTORY_WINDOW_DAYS, readFailureHistory } from './history.ts';
import type { Decision } from './decisions.ts';
import { listDeliveredSince, readImpact } from './impact.ts';
import type { ChangeContext, DeliveredWithin, ImpactSource, IssueRef } from './impact.ts';
import type { Resume } from './interrupted.ts';

/** `preface` holds decisions made before planning, such as how `since` was found; they lead the summary. */
export type PlanRequest =
  | { mode: 'delivered'; ref: IssueRef; preface?: Decision[] }
  | {
    mode: 'delivered-since';
    since: string;
    /** Limits the Issues to one repository and an upper time; absent, every delivered repository up to now. */
    within?: DeliveredWithin;
    preface?: Decision[];
    /**
       * What interrupted retests left (Proposal R8.28): the run then covers the impact of the Issues
       * delivered since `since` plus the scenarios those runs left unfinished, and nothing they finished.
       */
    resume?: Resume;
  }
  | { mode: 'select'; rules: string[]; sections: string[] }
  | { mode: 'all'; realAi?: boolean };

export const NOT_IN_MAP = 'not in coverage-map.json';

export interface Gap {
  id: RuleId;
  /** The required platforms without a scenario, or why the rule has none. */
  missing: Platform[] | typeof NOT_IN_MAP;
  /** In `delivered-since` mode, the URLs of the covered Issues whose rules include this one. */
  selectedBy?: string[];
}

export interface Plan {
  mode: PlanRequest['mode'];
  /** The one delivered Issue in `delivered` mode; null otherwise. */
  source: ImpactSource | null;
  /** Every delivered Issue the selection covers: one in `delivered` mode, all found in `delivered-since`. */
  sources: ImpactSource[];
  /** In `delivered-since` mode, the time from which delivered Issues were collected. */
  since?: string;
  /**
   * What the harness runs (`npm run e2e -- --plan`). `scenarios` is present only after interrupted
   * retests: then each leg runs only the scenarios listed for its platform.
   */
  selection: { all: true } | { all: false; rules: RuleId[]; scenarios?: ScenarioRestriction };
  /**
   * After interrupted retests: the runs whose artifacts were used, the window start, and each
   * scenario left out because one of them finished it and no later delivery affects it.
   */
  resumed?: {
    runs: string[];
    since: string;
    leftOut: { scenario: string; platform: LegPlatform; finishedBy: string }[];
  };
  /**
   * After interrupted retests: the delivered Issues of earlier windows that selected the scenarios
   * this round runs because they were left unfinished, so a failure keeps its Assignee (R8.20, R8.28).
   */
  carried?: Attribution[];
  /**
   * Whether the run uses real AI: only an `--all` plan asked for with `--real-ai` (Proposal R8.27).
   * The harness takes it from the plan; retests and rule or section runs never use real AI.
   */
  realAi: boolean;
  /**
   * Selected rules only real-AI smoke scenarios cover, left out because the run has no real AI.
   * They are not in `selection.rules` and never a gap; nothing is filed for them.
   */
  notInMode: { id: RuleId; reason: string }[];
  waiting: WaitingRule[];
  /**
   * The failure history each leg orders its scenarios by (Proposal R8.28): per scenario, its recent
   * failures and score, or why it could not be read, in which case the legs run in registry order.
   */
  history: PlanHistory;
  excluded: { id: RuleId; reason: string }[];
  /** Selected ids the coverage map does not hold. */
  unknown: RuleId[];
  /** Selected rules without a scenario; each files one `request`. Empty in `--all` mode. */
  gaps: Gap[];
  /** Every other uncovered map rule; listed only. */
  unselectedGaps: { id: RuleId; missingPlatforms: Platform[] }[];
  coverage: { passed: boolean; covered: number; total: number };
  execute: boolean;
  decisions: Decision[];
  summary: string;
}

interface ScopeIssue {
  html_url?: string;
  body?: string | null;
  pull_request?: unknown;
}

/** Rules cited by open `scope` Issues in the watched repositories: the Proposal is ahead of the implementation. */
async function openScopeCitations(gh: GitHub, entries: MapEntry[]): Promise<Map<RuleId, string[]>> {
  const out = new Map<RuleId, string[]>();
  for (const repo of WATCHED_REPOS) {
    const issues = await gh.list<ScopeIssue>(`/repos/${repo}/issues?state=open&labels=scope`);
    for (const issue of issues) {
      if (issue.pull_request) continue;
      for (const id of authorityCitations(issue.body ?? '', entries).ids) {
        const list = out.get(id) ?? [];
        if (issue.html_url && !list.includes(issue.html_url)) list.push(issue.html_url);
        out.set(id, list);
      }
    }
  }
  return out;
}

/** The decision that an `--all` run without real AI cannot release (Proposal R8.16, R8.27). */
export function releaseCheck(count: number): Decision {
  return { subject: 'release check', decision: 'failed', reason: releaseCheckReason(count) };
}

export type PlanOutcome = { plan: Plan } | { usage: string[] };

/**
 * Decides what to rerun from GitHub state; the result is printed as one JSON document.
 * `sources` reads the checkout's `scenarios/**` files for a nibfin-e2e Issue's changed scenarios;
 * `now` is the time the failure history is read at.
 */
export async function makePlan(
  gh: GitHub,
  entries: MapEntry[],
  scenarios: Scenario[],
  request: PlanRequest,
  sources: ChangeContext['sources'] = () => [],
  now: () => number = Date.now,
): Promise<PlanOutcome> {
  const decisions: Decision[] = [];
  let source: ImpactSource | null = null;
  const covered: ImpactSource[] = [];
  /** Per rule, the URLs of the covered Issues that selected it (`delivered-since` only). */
  const selectedBy = new Map<RuleId, string[]>();
  let ids: RuleId[];
  /** Per delivered Issue read, the rules it affects. */
  const sourceRules = new Map<ImpactSource, RuleId[]>();
  /** In `delivered-since` mode, the rules the delivered Issues affect, apart from what interrupted retests owe. */
  let impactIds = new Set<RuleId>();
  const resume = request.mode === 'delivered-since' ? request.resume : undefined;
  if (request.mode === 'delivered' || request.mode === 'delivered-since') decisions.push(...(request.preface ?? []));
  if (request.mode === 'delivered') {
    const impact = await readImpact(gh, request.ref, entries, { scenarios, sources });
    source = impact.source;
    covered.push(impact.source);
    sourceRules.set(impact.source, impact.ids);
    ids = impact.ids;
    decisions.push(...impact.decisions);
  } else if (request.mode === 'delivered-since') {
    const { within } = request;
    const refs = await listDeliveredSince(gh, request.since, within);
    const window = within
      ? `at or after ${request.since} and at or before ${within.until} in ${within.repo}`
      : `at or after ${request.since}`;
    decisions.push({
      subject: 'selection',
      decision: refs.length ? 'every Issue delivered since' : 'no delivered Issue found',
      reason: refs.length
        ? `closed with \`delivered\` ${window}: ${refs.map((r) => `${r.repo}#${r.number}`).join(', ')}`
        : `no Issue was closed with \`delivered\` ${window}`,
    });
    ids = [];
    for (const ref of refs) {
      const impact = await readImpact(gh, ref, entries, { scenarios, sources });
      covered.push(impact.source);
      sourceRules.set(impact.source, impact.ids);
      decisions.push(...impact.decisions);
      for (const id of impact.ids) {
        if (!ids.includes(id)) ids.push(id);
        const by = selectedBy.get(id) ?? [];
        if (!by.includes(impact.source.url)) by.push(impact.source.url);
        selectedBy.set(id, by);
      }
    }
    // After interrupted retests, the rules they had selected for what they left unfinished join the selection.
    impactIds = new Set(ids);
    if (resume) {
      for (const p of LEG_PLATFORMS)
        for (const o of resume.owed[p].values()) for (const r of o.rules) if (!ids.includes(r)) ids.push(r);
    }
  } else if (request.mode === 'select') {
    const { selected, errors } = select(entries, scenarios, {
      all: false,
      rules: request.rules,
      sections: request.sections,
    });
    if (errors.length) return { usage: errors };
    ids = selected.entries.map((e) => e.id);
    decisions.push({
      subject: 'selection',
      decision: 'explicit',
      reason: [...request.rules.map((r) => `--rule ${r}`), ...request.sections.map((s) => `--section ${s}`)].join(' '),
    });
  } else {
    ids = entries.map((e) => e.id);
    decisions.push({
      subject: 'selection',
      decision: '--all',
      reason: 'every rule in coverage-map.json (pre-release run)',
    });
  }

  const byId = new Map(entries.map((e) => [e.id, e]));
  const cited = ids.length ? await openScopeCitations(gh, entries) : new Map<RuleId, string[]>();
  const waiting: WaitingRule[] = [];
  const excluded: Plan['excluded'] = [];
  const unknown: RuleId[] = [];
  const runnable: MapEntry[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry && isExcluded(entry)) {
      excluded.push({ id, reason: entry.notE2e });
      decisions.push({ subject: id, decision: 'not run', reason: `the coverage map does not test it: ${entry.notE2e}` });
      continue;
    }
    const issues = cited.get(id);
    if (issues) {
      waiting.push({ id, issues });
      decisions.push({ subject: id, decision: 'waiting', reason: `cited by open scope Issue ${issues.join(', ')}` });
      continue;
    }
    if (!entry) {
      unknown.push(id);
      continue;
    }
    runnable.push(entry);
  }

  const all = request.mode === 'all';
  const realAi = request.mode === 'all' && request.realAi === true;
  // Rules only real-AI smoke scenarios cover are not run without real AI (Proposal R8.27).
  const notInMode = select(
    entries,
    scenarios,
    { all: false, rules: runnable.map((e) => e.id), sections: [] },
    { realAi },
  ).selected.notInMode;
  const leftOutIds = new Set(notInMode.map((r) => r.id));
  for (const r of notInMode) decisions.push({ subject: r.id, decision: 'not run in this mode', reason: r.reason });
  runnable.splice(0, runnable.length, ...runnable.filter((e) => !leftOutIds.has(e.id)));
  const withSelectedBy = (gap: Gap): Gap => {
    const by = selectedBy.get(gap.id);
    return by ? { ...gap, selectedBy: by } : gap;
  };
  const selectedIds = new Set(ids);
  const runnableCoverage = computeCoverage(runnable, scenarios);
  const gaps: Gap[] = [];
  if (!all) {
    for (const id of unknown) {
      gaps.push(withSelectedBy({ id, missing: NOT_IN_MAP }));
      decisions.push({ subject: id, decision: 'coverage gap: request', reason: NOT_IN_MAP });
    }
    for (const u of runnableCoverage.uncovered) {
      gaps.push(withSelectedBy({ id: u.id, missing: u.missingPlatforms }));
      decisions.push({
        subject: u.id,
        decision: 'coverage gap: request',
        reason: `no scenario on ${u.missingPlatforms.join(', ')}`,
      });
    }
  } else {
    for (const id of unknown) decisions.push({ subject: id, decision: 'listed', reason: NOT_IN_MAP });
  }
  const uncoveredRunnable = new Set(runnableCoverage.uncovered.map((u) => u.id));
  for (const e of runnable) {
    if (!uncoveredRunnable.has(e.id))
      decisions.push({ subject: e.id, decision: 'run', reason: 'selected and has a scenario' });
  }

  const whole = computeCoverage(entries, scenarios);
  const unselectedGaps = whole.uncovered.filter((u) => all || !selectedIds.has(u.id));
  for (const u of unselectedGaps) {
    decisions.push({
      subject: u.id,
      decision: 'listed, not filed',
      reason: `${all ? 'gap in an --all run' : 'not selected'}; no scenario on ${u.missingPlatforms.join(', ')}`,
    });
  }
  const coverage = { passed: whole.covered === whole.total, covered: whole.covered, total: whole.total };
  decisions.push({
    subject: 'coverage check',
    decision: coverage.passed ? 'passed' : 'failed',
    reason: `${coverage.covered}/${coverage.total} rules in coverage-map.json have a scenario on every required platform`,
  });
  if (all && notInMode.length) decisions.push(releaseCheck(notInMode.length));

  const runIds = runnable.map((e) => e.id);
  let restriction: ScenarioRestriction | undefined;
  let resumed: Plan['resumed'];
  let carried: Attribution[] | undefined;
  if (resume && request.mode === 'delivered-since') {
    ({ restriction, resumed, carried } = resumeScenarios(entries, scenarios, runIds, impactIds, resume, request.since, decisions));
  }
  // An Issue selected a scenario when one of its rules that runs is one of the scenario's rules.
  for (const s of covered) {
    if (s.state === 'not-delivered') continue;
    const rules = (sourceRules.get(s) ?? []).filter((id) => runIds.includes(id));
    s.scenarios = select(entries, scenarios, { all: false, rules, sections: [] }, { realAi })
      .selected.scenarios.map((sc) => sc.id)
      .filter((id) => !restriction || LEG_PLATFORMS.some((p) => restriction[p].includes(id)));
  }
  const selection: Plan['selection'] = all
    ? { all: true }
    : { all: false, rules: runIds, ...(restriction ? { scenarios: restriction } : {}) };
  const execute = selection.all || (restriction ? LEG_PLATFORMS.some((p) => restriction[p].length > 0) : runIds.length > 0);
  const restricted = restriction
    ? `; scenarios: ${LEG_PLATFORMS.map((p) => `${p} ${restriction[p].join(', ') || 'none'}`).join('; ')}`
    : '';
  decisions.push({
    subject: 'execution',
    decision: execute ? 'run' : 'nothing to run',
    reason: selection.all ? '--all' : `rules: ${runIds.join(', ') || 'none'}${restricted}`,
  });

  // A failed read never fails the plan: the legs then run in registry order (Proposal R1.14).
  let history: PlanHistory;
  let ignored: string[] = [];
  try {
    ({ history, ignored } = await readFailureHistory(gh, scenarios.map((s) => s.id), now()));
  } catch (error) {
    history = { reason: cap(error instanceof Error ? error.message : String(error), 1000) };
  }
  const order = scenarioOrder(entries, scenarios, { selection, waiting, realAi, history }, execute, ignored);
  decisions.push(order.decision);

  const plan: Plan = {
    mode: request.mode,
    source,
    sources: covered,
    ...(request.mode === 'delivered-since' ? { since: request.since } : {}),
    selection,
    ...(resumed ? { resumed } : {}),
    ...(carried ? { carried } : {}),
    realAi,
    notInMode,
    waiting,
    history,
    excluded,
    unknown,
    gaps,
    unselectedGaps,
    coverage,
    execute,
    decisions,
    summary: `${decisionTable('Gate plan', decisions)}\n${order.block}`,
  };
  return { plan };
}

/**
 * After interrupted retests (Proposal R8.28), what each leg runs: the scenarios of the rules the
 * new deliveries affect, plus the scenarios the interrupted runs left unfinished whose owed rules
 * still run. Every other scenario of the selected rules is left out with a decision row. Every
 * scenario an interrupted run finished (passed or failed) that does not run again is listed with
 * that run, whether or not its rules are selected: it already ran there, and its failure was filed
 * from that run (Proposal R8.20). `carried` is the attribution of the scenarios that run because
 * they were left unfinished.
 */
function resumeScenarios(
  entries: MapEntry[],
  scenarios: Scenario[],
  runIds: RuleId[],
  impactIds: Set<RuleId>,
  resume: Resume,
  since: string,
  decisions: Decision[],
): { restriction: ScenarioRestriction; resumed: NonNullable<Plan['resumed']>; carried: Attribution[] } {
  let carried: Attribution[] = [];
  const pick = (rules: RuleId[]) => select(entries, scenarios, { all: false, rules, sections: [] }).selected.scenarios;
  const running = new Set(runIds);
  const impact = pick(runIds.filter((id) => impactIds.has(id)));
  const restriction: ScenarioRestriction = { windows: [], linux: [] };
  const leftOut: NonNullable<Plan['resumed']>['leftOut'] = [];
  for (const platform of LEG_PLATFORMS) {
    const on = (list: Scenario[]) => new Set(list.filter((s) => s.platforms.includes(platform)).map((s) => s.id));
    const affected = on(impact);
    const candidates = on(pick(runIds));
    for (const s of scenarios.filter((sc) => sc.platforms.includes(platform))) {
      const subject = `${s.id} (${platform})`;
      const owed = resume.owed[platform].get(s.id);
      const isOwed = owed !== undefined && [...owed.rules].some((r) => running.has(r));
      const finisher = resume.finishedBy[platform].get(s.id);
      const by = s.rules.filter((r) => impactIds.has(r) && running.has(r));
      if ((isOwed && candidates.has(s.id)) || affected.has(s.id)) {
        restriction[platform].push(s.id);
        if (isOwed) {
          carried = mergeAttributions(carried, owed.from);
          const also = affected.has(s.id) ? `; a later delivery also affects it: ${by.join(', ')}` : '';
          decisions.push({ subject, decision: 'run', reason: `not finished by interrupted run ${owed.by}${also}` });
        } else if (finisher) {
          decisions.push({
            subject,
            decision: 'rerun',
            reason: `finished by interrupted run ${finisher}, but a later delivery affects it: ${by.join(', ')}`,
          });
        }
      } else if (finisher) {
        leftOut.push({ scenario: s.id, platform, finishedBy: finisher });
        decisions.push({
          subject,
          decision: 'not rerun',
          reason: `finished by interrupted run ${finisher}; no later delivery affects it`,
        });
      } else if (candidates.has(s.id)) {
        decisions.push({
          subject,
          decision: 'not run',
          reason: 'not left unfinished by an interrupted run and no later delivery affects it',
        });
      }
    }
  }
  return { restriction, resumed: { runs: resume.runs, since, leftOut }, carried };
}

/**
 * The order each leg will run its scenarios in, computed as the leg does from the same plan (its
 * selection, restriction, waiting rules and history), and the summary decision that names it and
 * why (Proposal R1.14). A decision cell is capped, so the per-leg order lines go in `block`, each
 * the line the leg itself logs.
 */
function scenarioOrder(
  entries: MapEntry[],
  scenarios: Scenario[],
  plan: { selection: Plan['selection']; waiting: WaitingRule[]; realAi: boolean; history: PlanHistory },
  execute: boolean,
  ignored: string[],
): { decision: Decision; block: string } {
  const { history } = plan;
  // The selection as the harness reads it back from the plan (`parsePlan`).
  const selection: Selection = plan.selection.all
    ? { all: true }
    : { all: false, rules: plan.selection.rules, sections: [] };
  const { selected } = select(entries, scenarios, selection, { realAi: plan.realAi });
  const scores = historyScores(history);
  const legs = LEG_PLATFORMS.map((platform) => {
    const only = plan.selection.all ? undefined : plan.selection.scenarios?.[platform];
    const { toRun } = legScenarios(selected, platform, { only, waiting: plan.waiting });
    const ordering = orderScenarios(toRun, scores);
    return {
      platform,
      toRun,
      ordering,
      moved: ordering.placements.filter((p) => p.from !== p.to).length,
      scored: toRun.some((s) => (scores?.get(s.id) ?? 0) > 0),
      // Whether the scores alone, without the order declarations, would move a scenario.
      wouldMove: orderScenarios(
        toRun.map((s) => ({ ...s, order: undefined })),
        scores,
      ).placements.some((p) => p.from !== p.to),
      line: toRun.length ? orderLine(ordering, history) : 'scenario order: no scenario runs on this leg',
    };
  });
  const block = [
    '### Scenario order per leg',
    '',
    ...legs.flatMap((l) => [`**${l.platform}**`, '', fence(l.line), '']),
  ].join('\n');
  const listed = ignored.length ? `; ignored, not in the registry: ${ignored.join(', ')}` : '';
  const subject = 'scenario order';
  if ('reason' in history)
    return {
      decision: {
        subject,
        decision: 'registry order',
        reason: `the failure history could not be read: ${cap(history.reason, 300)}`,
      },
      block,
    };
  const window = `${history.window.runs} failing runs since ${history.window.since}`;
  const fallbacks = legs.filter((l) => l.ordering.fallback !== undefined);
  const fellBack = fallbacks.map((l) => `${l.platform}: ${l.ordering.fallback}`).join('; ');
  if (legs.some((l) => l.moved > 0)) {
    const moved = legs.map((l) => `${l.platform} ${l.moved}`).join(', ');
    const kept = fellBack ? `; registry order kept on ${fellBack}` : '';
    return {
      decision: {
        subject,
        decision: 'by failure history',
        reason: `${window}; scenarios moved: ${moved}${kept}${listed}`,
      },
      block,
    };
  }
  let why: string;
  if (!execute || legs.every((l) => l.toRun.length === 0)) why = 'nothing runs in this plan';
  else if (fellBack) why = `the order declarations could not be satisfied (${fellBack})`;
  else if (!legs.some((l) => l.scored))
    why = `no scenario run in this plan failed in the last ${HISTORY_WINDOW_DAYS} days (${window})`;
  else if (legs.some((l) => l.wouldMove)) why = `the order declarations keep every scenario in place (${window})`;
  else why = `the scenarios that failed recently already run first in registry order (${window})`;
  return { decision: { subject, decision: 'registry order', reason: `${why}${listed}` }, block };
}
