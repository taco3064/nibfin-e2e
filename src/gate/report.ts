import { E2E_REPO } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import { PLATFORMS, STATUSES } from '../types.ts';
import type { MapEntry, Platform, ProvisioningStep, RuleId, Scenario, Status } from '../types.ts';
import { readArtifact } from './artifact.ts';
import type { Artifact } from './artifact.ts';
import { assigneeFor, readAttributions } from './attribution.ts';
import type { Attribution } from './attribution.ts';
import { coveringIssue } from './cover.ts';
import type { CoverShared } from './cover.ts';
import { decisionTable } from './decisions.ts';
import type { Decision } from './decisions.ts';
import { cap, coverIntro, fence, MAX_BODY, SCENARIO_FAILED } from './file.ts';
import type { Subject } from './file.ts';
import { isRetestRun, laterRetest } from './delivery-retest.ts';
import type { LaterRetest } from './delivery-retest.ts';
import { mcpFeedbackSection, readMcpFeedback } from './mcp-feedback.ts';
import { NOT_IN_MAP, releaseCheck } from './plan.ts';
import type { Gap } from './plan.ts';
import { quotaReason, readQuotaStop } from './quota-stop.ts';
import { ruleList } from '../waiting-outcome.ts';
import type { McpFeedback } from '../mcp-trial/feedback.ts';
import { requestsFile } from './requests.ts';
import type { RequestsFile } from './requests.ts';

export interface RunEnv {
  runId: string;
  serverUrl: string;
  repository: string;
}

/** A result file's contents, or why it could not be read. */
export interface ResultFile {
  path: string;
  text?: string;
  error?: string;
}

interface Entry {
  id: string;
  status: Status;
  reason: string;
  blockedBy?: string;
  /** Scenarios only: the scenario whose failure in the same run left this one's precondition unmet. */
  causedBy?: string;
  /** Scenarios only: it ran, and every failing check is a verdict on one of these rules. */
  failedRules?: RuleId[];
  rules?: RuleId[];
}

/** A harness result that passed validation against the registry and the map. */
export interface UsableResult {
  path: string;
  platform: Platform;
  runner: string | null;
  provisioning: Entry[];
  scenarios: (Entry & { rules: RuleId[] })[];
  teardown: Entry[];
  /**
   * Present when the harness stopped before its end: the lists above hold only what finished,
   * and `notRun` names the rest. It never decides whether the job was cancelled.
   */
  interrupted?: { reason: string; notRun: { provisioning: string[]; scenarios: string[]; teardown: string[] } };
}

export interface Registry {
  entries: MapEntry[];
  scenarios: Scenario[];
  steps: ProvisioningStep[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Result files come from hosts where agents ran, so they are untrusted data: a file is used
 * only when its scenario and step ids exist in the registry and its rule ids in the map.
 */
export function validateResult(path: string, text: string, registry: Registry): UsableResult | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { error: `not JSON: ${(error as Error).message}` };
  }
  if (!isObject(raw)) return { error: 'not a result object' };
  if ('error' in raw) return { error: 'the harness reported a usage or validation error instead of a result' };
  const meta = raw.meta;
  if (!isObject(meta) || !(PLATFORMS as readonly unknown[]).includes(meta.platform))
    return { error: 'meta.platform is missing or unknown' };
  if (meta.runner !== undefined && meta.runner !== null && typeof meta.runner !== 'string')
    return { error: 'meta.runner must be a string or null' };
  // A result written before the real-AI mode existed has no meta.realAi; it reads as without real AI.
  if (meta.realAi !== undefined && typeof meta.realAi !== 'boolean') return { error: 'meta.realAi must be a boolean' };
  const stepIds = new Set(registry.steps.map((s) => s.id));
  const scenarioIds = new Set(registry.scenarios.map((s) => s.id));
  const ruleIds = new Set(registry.entries.map((e) => e.id));

  const entries = (key: string, ids: Set<string>, withRules: boolean): Entry[] | string => {
    const list = raw[key];
    if (!Array.isArray(list)) return `${key} must be a list`;
    const out: Entry[] = [];
    for (const [i, item] of list.entries()) {
      const at = `${key}[${i}]`;
      if (!isObject(item)) return `${at} must be an object`;
      if (typeof item.id !== 'string' || !ids.has(item.id))
        return `${at}: id ${JSON.stringify(item.id)} is not in the registry`;
      if (!(STATUSES as readonly unknown[]).includes(item.status)) return `${at}: unknown status`;
      if (typeof item.reason !== 'string') return `${at}: reason must be a string`;
      if (item.blockedBy !== undefined && (typeof item.blockedBy !== 'string' || !stepIds.has(item.blockedBy)))
        return `${at}: blockedBy is not a provisioning step`;
      const e: Entry = { id: item.id, status: item.status as Status, reason: item.reason };
      if (item.blockedBy !== undefined) e.blockedBy = item.blockedBy as string;
      if (withRules) {
        if (item.causedBy !== undefined && (typeof item.causedBy !== 'string' || !scenarioIds.has(item.causedBy)))
          return `${at}: causedBy is not a scenario`;
        if (item.causedBy !== undefined) e.causedBy = item.causedBy;
        // The ids need not be in the coverage map: one missing entry must not discard a leg's result.
        if (item.failedRules !== undefined) {
          const failedRules = ruleList(item.failedRules);
          if (!failedRules) return `${at}: failedRules must be a non-empty list of rule ids`;
          if (item.status === 'passed' || item.blockedBy !== undefined)
            return `${at}: failedRules is only for a failed or waiting scenario that no step blocked`;
          e.failedRules = failedRules;
        }
        const rules = item.rules;
        if (!Array.isArray(rules) || !rules.every((r) => typeof r === 'string' && ruleIds.has(r)))
          return `${at}: rules must be coverage map ids`;
        e.rules = rules as RuleId[];
      }
      out.push(e);
    }
    return out;
  };
  const provisioning = entries('provisioning', stepIds, false);
  if (typeof provisioning === 'string') return { error: provisioning };
  const scenarios = entries('scenarios', scenarioIds, true);
  if (typeof scenarios === 'string') return { error: scenarios };
  const teardown = entries('teardown', stepIds, false);
  if (typeof teardown === 'string') return { error: teardown };
  const usable: UsableResult = {
    path,
    platform: meta.platform as Platform,
    runner: typeof meta.runner === 'string' ? meta.runner : null,
    provisioning,
    scenarios: scenarios as UsableResult['scenarios'],
    teardown,
  };
  const interrupted = raw.interrupted;
  if (interrupted !== undefined) {
    if (!isObject(interrupted) || typeof interrupted.reason !== 'string')
      return { error: 'interrupted must be {reason, notRun}' };
    const notRun = interrupted.notRun;
    if (!isObject(notRun)) return { error: 'interrupted.notRun must be {provisioning, scenarios, teardown}' };
    const ids = (key: string, known: Set<string>): string[] | undefined => {
      const list = notRun[key];
      return Array.isArray(list) && list.every((id) => typeof id === 'string' && known.has(id))
        ? [...(list as string[])]
        : undefined;
    };
    const p = ids('provisioning', stepIds);
    const sc = ids('scenarios', scenarioIds);
    const t = ids('teardown', stepIds);
    if (!p || !sc || !t) return { error: 'interrupted.notRun lists must hold registry ids' };
    usable.interrupted = { reason: interrupted.reason, notRun: { provisioning: p, scenarios: sc, teardown: t } };
  }
  return usable;
}

/** The rules of the scenarios a step blocked, directly or through other steps. */
function rulesBlockedBy(result: UsableResult, stepId: string): RuleId[] {
  const blocked = new Set([stepId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of result.provisioning) {
      if (p.blockedBy && blocked.has(p.blockedBy) && !blocked.has(p.id)) {
        blocked.add(p.id);
        grew = true;
      }
    }
  }
  return [...new Set(result.scenarios.filter((s) => s.blockedBy && blocked.has(s.blockedBy)).flatMap((s) => s.rules))];
}

interface Job {
  name?: string;
  status?: string;
  conclusion?: string | null;
  runner_name?: string | null;
  html_url?: string;
  steps?: { name?: string; conclusion?: string | null }[];
}

/** A scenario listed in another scenario's request: its precondition was not reached because that one failed. */
interface Listed {
  id: string;
  rules: RuleId[];
  reason: string;
}

interface Occurrence {
  platform: Platform;
  runner: string | null;
  job: string | null;
  reason: string;
  rules: RuleId[];
  /** Scenarios of the same leg grouped under this scenario's failure (Proposal R8.20). */
  listed?: Listed[];
}

/** A failed scenario the gate requests: not blocked by a step, so it ran and failed on its own. */
const filedFailure = (s: Entry | undefined): s is Entry => s !== undefined && s.status === 'failed' && !s.blockedBy;

/**
 * The scenario under whose request a failed scenario is listed: following `causedBy` within the
 * same leg's result, as long as each cause is a different scenario that also failed and was not
 * blocked, to one that names no cause. A cycle, a self-reference or a cause that passed, was
 * waiting, was blocked or is absent makes the scenario its own root. The gate reads only the
 * field the harness wrote; it never judges the reasons (Proposal R3.2, R8.20).
 */
function rootOf(s: Entry, byId: Map<string, Entry>): string {
  const seen = new Set([s.id]);
  let at = s;
  while (at.causedBy !== undefined) {
    const next = byId.get(at.causedBy);
    if (!filedFailure(next) || seen.has(next.id)) return s.id;
    seen.add(next.id);
    at = next;
  }
  return at.id;
}

/**
 * Report's view of the plan: only what the requests and the coverage check need, plus the selection,
 * which decides whether the whole-map coverage check can fail the run (only for `--all`, R8.16).
 */
export interface PlanView {
  selection: { all: boolean };
  /** Whether the run used real AI; false for a plan written before the field existed. */
  realAi: boolean;
  /** Rules not run in this mode (Proposal R8.27); listed only. Empty for an older plan. */
  notInMode: { id: RuleId; reason: string }[];
  gaps: Gap[];
  unselectedGaps: { id: RuleId; missingPlatforms: Platform[] }[];
  coverage: { passed: boolean; covered: number; total: number };
  source: { issue?: string; url?: string } | null;
  /** Which delivered Issues selected which scenarios: `sources`, then `carried`. Empty for an older plan. */
  attributions: Attribution[];
}

const RULE = /^R(0|[1-9]\d*)\.[1-9]\d*$/;

export function readPlanView(text: string): PlanView | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { error: `not JSON: ${(error as Error).message}` };
  }
  if (!isObject(raw)) return { error: 'not a plan object' };
  const { selection, gaps, unselectedGaps, coverage, source, realAi, notInMode } = raw;
  if (realAi !== undefined && typeof realAi !== 'boolean') return { error: 'realAi must be a boolean' };
  if (
    notInMode !== undefined &&
    !(
      Array.isArray(notInMode) &&
      notInMode.every((r) => isObject(r) && typeof r.id === 'string' && RULE.test(r.id) && typeof r.reason === 'string')
    )
  )
    return { error: 'notInMode must be a list of {id, reason}' };
  if (!isObject(selection) || typeof selection.all !== 'boolean') return { error: 'selection must be {all, ...}' };
  const platforms = (v: unknown) => Array.isArray(v) && v.every((p) => (PLATFORMS as readonly unknown[]).includes(p));
  if (
    !Array.isArray(gaps) ||
    !gaps.every(
      (g) =>
        isObject(g) &&
        typeof g.id === 'string' &&
        RULE.test(g.id) &&
        (g.missing === NOT_IN_MAP || platforms(g.missing)) &&
        (g.selectedBy === undefined ||
          (Array.isArray(g.selectedBy) && g.selectedBy.every((u) => typeof u === 'string'))),
    )
  ) {
    return { error: 'gaps must be a list of {id, missing, selectedBy?}' };
  }
  if (
    !Array.isArray(unselectedGaps) ||
    !unselectedGaps.every(
      (g) => isObject(g) && typeof g.id === 'string' && RULE.test(g.id) && platforms(g.missingPlatforms),
    )
  ) {
    return { error: 'unselectedGaps must be a list of {id, missingPlatforms}' };
  }
  if (
    !isObject(coverage) ||
    typeof coverage.passed !== 'boolean' ||
    typeof coverage.covered !== 'number' ||
    typeof coverage.total !== 'number'
  ) {
    return { error: 'coverage must be {passed, covered, total}' };
  }
  const attributions: Attribution[] = [];
  for (const key of ['sources', 'carried'] as const) {
    const read = readAttributions(raw[key]);
    if ('error' in read) return { error: `${key} is invalid: ${read.error}` };
    attributions.push(...read);
  }
  const src = isObject(source)
    ? {
        issue: typeof source.issue === 'string' ? source.issue : undefined,
        url: typeof source.url === 'string' ? source.url : undefined,
      }
    : null;
  return {
    selection: { all: selection.all },
    realAi: realAi === true,
    notInMode: ((notInMode ?? []) as { id: string; reason: string }[]).map((r) => ({ id: r.id, reason: r.reason })),
    gaps: gaps as Gap[],
    unselectedGaps: unselectedGaps as PlanView['unselectedGaps'],
    coverage: coverage as PlanView['coverage'],
    source: src,
    attributions,
  };
}

/**
 * A leg's report takes no `--plan`, and the plan file in its workspace sits where agents ran, so
 * the attribution comes from this run's own `plan` artifact, read through the API. Anything short
 * of one usable plan leaves the requests without an Assignee and never fails the leg.
 */
async function legAttributions(gh: GitHub, runId: string): Promise<Attribution[] | { error: string }> {
  try {
    const artifacts = await gh.list<Artifact>(`/repos/${E2E_REPO}/actions/runs/${runId}/artifacts`, 'artifacts');
    const plans = artifacts.filter((a) => a.name === 'plan');
    if (plans.length !== 1) return { error: plans.length ? 'more than one plan artifact' : 'no plan artifact' };
    const view = readPlanView(await readArtifact(gh, plans[0] as Artifact, 'plan.json'));
    return 'error' in view ? { error: `unusable plan: ${view.error}` } : view.attributions;
  } catch (error) {
    return { error: cap((error as Error).message, 300) };
  }
}

const FOOTER =
  'The gate reports this without classifying the failure, choosing the owning repository or deciding whether it is transient; the Scope stage judges it (Proposal R3.2, R8.20).';

function occurrencesBody(intro: string, occurrences: Occurrence[]): string {
  const parts = [intro, ''];
  let omitted = 0;
  occurrences.forEach((o, i) => {
    const section = [
      `### ${i + 1}. ${o.platform}${o.runner ? `, runner \`${o.runner.replace(/`/g, "'")}\`` : ''}`,
      '',
      `- Job: ${o.job ?? 'not found in this run'}`,
      `- Related rules: ${o.rules.length ? o.rules.join(', ') : 'none recorded'}`,
      '- Actual result:',
      '',
      fence(cap(o.reason)),
      '',
      ...(o.listed?.length
        ? [
            `These scenarios stopped with a precondition not reached because this scenario failed in the same run, so they are listed here instead of filed on their own (Proposal R8.20):`,
            '',
            ...o.listed.flatMap((l) => [
              `- Scenario \`${l.id}\`, related rules: ${l.rules.length ? l.rules.join(', ') : 'none recorded'}; actual result:`,
              '',
              fence(cap(l.reason)),
              '',
            ]),
          ]
        : []),
    ].join('\n');
    if (parts.join('\n').length + section.length > MAX_BODY - 2000) omitted++;
    else parts.push(section);
  });
  if (omitted)
    parts.push(
      `${omitted} more occurrences are omitted to keep this Issue under GitHub's size limit; see the run.`,
      '',
    );
  parts.push(FOOTER);
  return parts.join('\n');
}

export interface ReportOutput {
  decisions: Decision[];
  coverage: PlanView['coverage'] | null;
  summary: string;
}

export interface ReportInput {
  gh: GitHub;
  env: RunEnv;
  plan: { text: string } | { error: string };
  results: ResultFile[];
  registry: Registry;
  /**
   * Leg mode: the final step of one `run` leg, on the runner `RUNNER_NAME` names. It decides and
   * reports that leg's own failures (or `Job failed` for its own job when it has no usable result)
   * and leaves other jobs, plan gaps and the coverage check to the final report. A leg files
   * nothing: its requests file is always empty, and the final report files the run's requests. `plan` is not used: only the
   * Assignee attribution is read, from the run's `plan` artifact.
   */
  leg?: { runner: string };
  /**
   * Receives every request this run decided to open, the only way they leave the run besides the
   * printed output: Nibfin Plus writes them (Proposal R13.4). The list is empty in leg mode and in a
   * final report of a run the Cloudflare quota stopped (Proposal R8.40). When it throws, a `requests file`
   * row says so and the run fails.
   */
  requestsOut?: (doc: RequestsFile) => void;
}

/**
 * Title and body of a `Job failed` request; both modes build it here, so they request the same title.
 * `partial` says the job left an interrupted result, whose recorded failures are requested on their own.
 */
function jobFailed(
  job: Job,
  runLine: string,
  ended: string,
  stepsLabel: string,
  steps: string[],
  partial = false,
): Subject {
  const name = cap(job.name ?? 'unnamed job', 200).replace(/\s+/g, ' ');
  const body = [
    runLine,
    '',
    ended,
    '',
    `- Job: ${job.html_url ?? 'no link'}`,
    `- Runner: ${job.runner_name ? `\`${job.runner_name.replace(/`/g, "'")}\`` : 'none assigned'}`,
    partial
      ? '- Related rules: see the recorded failures, filed on their own'
      : '- Related rules: none recorded (no result)',
    `- ${stepsLabel}:`,
    '',
    fence(cap(steps.join('\n') || 'none reported')),
    '',
    FOOTER,
  ].join('\n');
  return { title: `Job failed: ${name}`, body };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Steps of a job that ended badly so far; steps still running or queued have no conclusion yet. */
const badSteps = (job: Job) =>
  (job.steps ?? [])
    .filter((s) => s.conclusion && s.conclusion !== 'success' && s.conclusion !== 'skipped')
    .map((s) => `${s.name ?? 'unnamed step'}: ${s.conclusion}`);

/**
 * Whether a job was cancelled, from GitHub's own record of it, never from the result. The final
 * report reads the job's conclusion. A leg reads its own job while it still runs, so the job has
 * no conclusion yet: there any of its ended steps with conclusion `cancelled` counts. A
 * `timed_out` job is not cancelled: the harness budget is meant to end the run before the job's
 * timeout, so reaching it is a failure to request (Proposal R8.20).
 */
function cancelled(job: Job, leg: boolean): boolean {
  return leg ? (job.steps ?? []).some((s) => s.conclusion === 'cancelled') : job.conclusion === 'cancelled';
}

interface RunInfo {
  created_at?: string;
  run_attempt?: number;
  run_started_at?: string;
  display_title?: string;
}

/**
 * Whether a job that left no usable result was interrupted by a later delivery's retest, which is
 * not a failure (Proposal R8.28). All three must hold: GitHub records the job as cancelled, this
 * run is a retest, and a later retest run was created after this run's current attempt started.
 * Anything short of that is requested as a failure (Proposal R8.20); a cancelled job that is
 * requested names the missing condition, and a failed read keeps its original error (Proposal R1.14).
 */
async function deliveryInterruption(
  run: RunInfo,
  job: Job,
  leg: boolean,
  since: string,
  later: () => Promise<LaterRetest | null>,
  link: (r: LaterRetest) => string,
): Promise<{ skip: true; reason: string } | { skip: false; missing?: string }> {
  if (!cancelled(job, leg)) return { skip: false };
  if (!isRetestRun(run))
    return { skip: false, missing: `not a retest run (its run name does not start with \`e2e · retest \`)` };
  let found: LaterRetest | null;
  try {
    found = await later();
  } catch (error) {
    return { skip: false, missing: `later retest runs could not be read: ${cap((error as Error).message, 300)}` };
  }
  if (!found) return { skip: false, missing: `no later retest run for a delivery was found created after ${since}` };
  const how = leg
    ? (job.steps ?? [])
        .filter((s) => s.conclusion === 'cancelled')
        .map((s) => `${cap(s.name ?? 'unnamed step', 200)}: cancelled`)
        .join(', ')
    : 'conclusion cancelled';
  return { skip: true, reason: `${how}; no usable result; later retest run ${link(found)} (Proposal R8.28)` };
}

const DELIVERY_INTERRUPTED = 'interrupted by a delivery, not filed';

/**
 * Turns a run's results, its jobs and its plan into the `request` Issues to open, and reports every
 * decision. It only reads from GitHub; Nibfin Plus writes the Issues (Proposal R13.4, R8.20).
 */
export async function report(input: ReportInput): Promise<{ output: ReportOutput; failed: boolean }> {
  const { gh, env, registry, leg } = input;
  const decisions: Decision[] = [];
  const runLink = `${env.serverUrl}/${E2E_REPO}/actions/runs/${env.runId}`;

  let plan: PlanView | null = null;
  let attributions: Attribution[] = [];
  if (leg) {
    decisions.push({
      subject: 'plan',
      decision: 'left to the final report',
      reason: `leg mode on runner ${leg.runner}: other jobs, plan gaps, unselected gaps and the coverage check are filed or checked by the final report`,
    });
    const read = await legAttributions(gh, env.runId);
    if ('error' in read)
      decisions.push({ subject: 'plan', decision: 'no attribution', reason: `no Assignee is set: ${read.error}` });
    else attributions = read;
  } else if ('error' in input.plan) decisions.push({ subject: 'plan', decision: 'no plan', reason: input.plan.error });
  else {
    const view = readPlanView(input.plan.text);
    if ('error' in view)
      decisions.push({ subject: 'plan', decision: 'no plan', reason: `unusable plan: ${view.error}` });
    else {
      plan = view;
      attributions = view.attributions;
    }
  }

  const { data: run } = await gh.rest<RunInfo>('GET', `/repos/${E2E_REPO}/actions/runs/${env.runId}`);
  if (typeof run.created_at !== 'string') throw new Error(`GitHub GET run ${env.runId}: no created_at`);
  // A re-run attempt starts later than the run was created; only retests created after the
  // current attempt started can have cancelled it.
  const since =
    typeof run.run_started_at === 'string' && !Number.isNaN(Date.parse(run.run_started_at))
      ? run.run_started_at
      : run.created_at;
  // Read at most once per report, and only when a cancelled retest job needs it.
  let laterRead: Promise<LaterRetest | null> | undefined;
  const later = () => (laterRead ??= laterRetest(gh, env.runId, since));
  const laterLink = (r: LaterRetest) => r.htmlUrl ?? `${env.serverUrl}/${E2E_REPO}/actions/runs/${r.id}`;
  const interruption = (job: Job, legMode: boolean) =>
    deliveryInterruption(run, job, legMode, since, later, laterLink);
  const filedAnyway = (missing?: string) => (missing ? `; cancelled but filed: ${missing}` : '');
  const allJobs = await gh.list<Job>(`/repos/${E2E_REPO}/actions/runs/${env.runId}/jobs?filter=latest`, 'jobs');
  const jobs = allJobs.filter((j) => j.status === 'completed');
  // Any status: a leg's own job is still in progress when its final step reports.
  const jobOf = (runner: string | null) => (runner === null ? undefined : allJobs.find((j) => j.runner_name === runner));

  const usable: UsableResult[] = [];
  const quotaStops: { platform: string; where: string; recovery: string }[] = [];
  /** The AI feedback of each usable Linux result, shown in the final summary and read by no decision. */
  const feedback: (McpFeedback | undefined)[] = [];
  for (const file of input.results) {
    const r =
      file.text === undefined ? { error: file.error ?? 'unreadable' } : validateResult(file.path, file.text, registry);
    const stop = 'error' in r || file.text === undefined ? undefined : readQuotaStop(file.text);
    if ('error' in r) decisions.push({ subject: file.path, decision: 'no result', reason: r.error });
    else if (stop && 'error' in stop) decisions.push({ subject: file.path, decision: 'no result', reason: stop.error });
    else {
      usable.push(r);
      if (r.platform === 'linux' && file.text !== undefined) feedback.push(readMcpFeedback(file.text));
      if (stop) quotaStops.push({ platform: r.platform, ...stop });
      let reason = `${r.platform}, runner ${r.runner ?? 'unknown'}`;
      if (r.interrupted) {
        const own = jobOf(leg ? leg.runner : r.runner);
        const state = !own
          ? 'its job was not found'
          : cancelled(own, leg !== undefined)
            ? leg
              ? 'its job has a cancelled step'
              : 'its job was cancelled'
            : leg
              ? 'no step of its job ended cancelled'
              : `its job ended ${own.conclusion ?? 'without a conclusion'}, not cancelled`;
        reason += `; interrupted: ${cap(r.interrupted.reason, 200)}; ${state}; ${plural(r.interrupted.notRun.scenarios.length, 'scenario')} not run`;
      }
      decisions.push({ subject: file.path, decision: 'result used', reason });
      // Work the interruption kept from finishing is listed, never requested as a failure or a gap (Proposal R8.28).
      const notRun = r.interrupted?.notRun;
      const listed = (kind: string, ids: string[]) => {
        for (const id of ids)
          decisions.push({
            subject: `${kind} ${id} (${r.platform})`,
            decision: 'not run: interrupted, not filed',
            reason: cap(r.interrupted?.reason ?? '', 200),
          });
      };
      if (notRun) {
        listed('provisioning step', notRun.provisioning);
        listed('scenario', notRun.scenarios);
        listed('teardown', notRun.teardown);
      }
    }
  }
  if (input.results.length === 0)
    decisions.push({ subject: 'results', decision: 'no result files', reason: 'the job conclusions are used' });

  const jobFor = (runner: string | null) => jobOf(runner)?.html_url ?? null;
  const failures = new Map<string, Occurrence[]>();
  const add = (title: string, o: Occurrence) => failures.set(title, [...(failures.get(title) ?? []), o]);
  for (const r of usable) {
    const base = { platform: r.platform, runner: r.runner, job: jobFor(r.runner) };
    const legRules = [...new Set(r.scenarios.flatMap((s) => s.rules))];
    for (const p of r.provisioning) {
      if (p.status === 'failed' && !p.blockedBy)
        add(`Provisioning failed: ${p.id}`, { ...base, reason: p.reason, rules: rulesBlockedBy(r, p.id) });
    }
    const byId = new Map<string, Entry>(r.scenarios.map((s) => [s.id, s]));
    const listedUnder = new Map<string, Listed[]>();
    for (const s of r.scenarios) {
      if (!filedFailure(s)) continue;
      const root = rootOf(s, byId);
      if (root === s.id) continue;
      listedUnder.set(root, [...(listedUnder.get(root) ?? []), { id: s.id, rules: s.rules, reason: s.reason }]);
      decisions.push({
        subject: `scenario ${s.id} (${r.platform})`,
        decision: `listed in Scenario failed: ${root}`,
        reason: cap(s.reason, 200),
      });
    }
    for (const s of r.scenarios) {
      if (filedFailure(s) && rootOf(s, byId) === s.id) {
        const listed = listedUnder.get(s.id);
        const o: Occurrence = { ...base, reason: s.reason, rules: s.rules };
        if (listed) {
          o.listed = listed;
          o.rules = [...new Set([...s.rules, ...listed.flatMap((l) => l.rules)])];
        }
        add(`Scenario failed: ${s.id}`, o);
      }
      if (s.status === 'waiting')
        decisions.push({
          subject: `scenario ${s.id} (${r.platform})`,
          decision: s.failedRules ? 'waiting after it ran, listed only' : 'waiting, listed only',
          reason: s.reason,
        });
    }
    for (const t of r.teardown) {
      if (t.status === 'failed') add(`Teardown failed: ${t.id}`, { ...base, reason: t.reason, rules: legRules });
    }
  }

  // A run the Cloudflare quota stopped files nothing, in the final report (Proposal R8.40).
  const quota = !leg && quotaStops.length > 0;
  const requestDecision = (decision: string) =>
    quota ? 'not filed: Cloudflare quota used up (Proposal R8.40)' : decision;
  if (quota)
    decisions.push({
      subject: 'Cloudflare quota',
      decision: 'stopped: nothing filed',
      reason: `${quotaReason(quotaStops)} (Proposal R8.40)`,
    });
  const subjects: Subject[] = [];
  const coverShared: CoverShared = {};
  const runLine = `The release gate run ${runLink} (attempt ${run.run_attempt ?? 1}) reported this.`;
  for (const [title, occurrences] of failures) {
    const kind = title.slice(0, title.indexOf(':'));
    const platforms = [...new Set(occurrences.map((o) => o.platform))];
    // Only a scenario failure has an Assignee: the scenarios listed with it count too (Proposal R8.20).
    const scenarioId = title.startsWith(SCENARIO_FAILED) ? title.slice(SCENARIO_FAILED.length) : undefined;
    const assignee =
      scenarioId === undefined
        ? undefined
        : assigneeFor([scenarioId, ...occurrences.flatMap((o) => (o.listed ?? []).map((l) => l.id))], attributions);
    const assigneeLine = assignee
      ? `\n\nAssignee: the first Assignee of ${assignee.from}, the last delivered Issue whose rules selected this scenario (Proposal R8.20).`
      : '';
    const render = (some: readonly string[]) => {
      const these = occurrences.filter((o) => some.includes(o.platform));
      return occurrencesBody(
        `${runLine}\n\n**${kind}** in ${these.length} leg${these.length === 1 ? '' : 's'}.${assigneeLine}`,
        these,
      );
    };
    const subject: Subject = {
      title,
      body: render(platforms),
      legs: { platforms, render },
      ...(assignee ? { assignee } : {}),
    };
    subjects.push(subject);
    decisions.push({
      subject: title,
      decision: requestDecision('failure: request'),
      reason: occurrences.map((o) => `${o.platform}: ${cap(o.reason, 200)}`).join('; '),
    });
    if (scenarioId !== undefined)
      decisions.push(
        assignee
          ? { subject: title, decision: 'assignee', reason: `${assignee.login}, from ${assignee.from}` }
          : {
              subject: title,
              decision: 'no assignee: no delivered Issue selected it',
              reason: "assigned to the e2e repository's owner (Proposal R8.20)",
            },
      );
    // The final report's list is the first Nibfin Plus reads, so it alone decides the comment target.
    if (scenarioId === undefined || leg || quota) continue;
    const lookup = await coveringIssue(gh, title, coverShared);
    if ('unreadable' in lookup) {
      decisions.push({ subject: title, decision: 'covering lookup unreadable', reason: cap(lookup.unreadable, 300) });
      continue;
    }
    if (lookup.bounded) decisions.push({ subject: title, decision: 'covering lookup bounded', reason: lookup.bounded });
    if (lookup.cover) {
      const { repo, number, rootUrl, chain } = lookup.cover;
      const target = `${repo}#${number}`;
      const intro = coverIntro(rootUrl, chain, title, target);
      const covered = (some: readonly string[]) => intro + render(some);
      Object.assign(subject, { commentOn: target, body: covered(platforms), legs: { platforms, render: covered } });
      decisions.push({
        subject: title,
        decision: 'covered, to be commented',
        reason: `on ${target}, Origin chain ${chain.join(' → ')}`,
      });
    }
  }

  if (!leg) {
    // A complete result explains its job's ending. An interrupted one does so only when the job was
    // cancelled (Proposal R8.28); otherwise the harness stopped on its own and the job is requested too.
    // A job with no usable result is requested unless a later delivery's retest cancelled it (R8.28).
    const complete = new Set(usable.filter((r) => !r.interrupted).map((r) => r.runner));
    const partial = new Map(usable.filter((r) => r.interrupted).map((r) => [r.runner, r]));
    for (const job of jobs) {
      if (!['failure', 'cancelled', 'timed_out'].includes(job.conclusion ?? '')) continue;
      const runner = job.runner_name ?? null;
      if (runner !== null && complete.has(runner)) continue;
      const left = runner === null ? undefined : partial.get(runner);
      if (left && cancelled(job, false)) continue;
      let missing: string | undefined;
      if (!left) {
        const check = await interruption(job, false);
        if (check.skip) {
          decisions.push({
            subject: `Job failed: ${cap(job.name ?? 'unnamed job', 200).replace(/\s+/g, ' ')}`,
            decision: DELIVERY_INTERRUPTED,
            reason: check.reason,
          });
          continue;
        }
        missing = check.missing;
      }
      const steps = (job.steps ?? [])
        .filter((s) => s.conclusion !== 'success' && s.conclusion !== 'skipped')
        .map((s) => `${s.name ?? 'unnamed step'}: ${s.conclusion ?? 'no conclusion'}`);
      const ended = left
        ? `A job ended with conclusion \`${job.conclusion}\` before its harness reached its end; its recorded failures are filed on their own, and ${plural(left.interrupted?.notRun.scenarios.length ?? 0, 'scenario')} did not run.`
        : `A job ended with conclusion \`${job.conclusion}\` and left no usable result.`;
      const subject = jobFailed(job, runLine, ended, 'Steps that did not succeed', steps, left !== undefined);
      subjects.push(subject);
      decisions.push({
        subject: subject.title,
        decision: requestDecision('failure: request'),
        reason: left
          ? `conclusion ${job.conclusion}; runner ${runner} left an interrupted result`
          : `conclusion ${job.conclusion}; no result from runner ${job.runner_name ?? 'none'}${filedAnyway(missing)}`,
      });
    }
  } else {
    // The leg's job is requested when it left no usable result, or only an interrupted one while none
    // of its steps ended cancelled: then the harness stopped on its own (Proposal R8.20, R8.28).
    // A leg with no usable result is not requested when a later delivery's retest cancelled it (R8.28).
    const own = jobOf(leg.runner);
    const left = usable.some((r) => !r.interrupted) ? undefined : usable.find((r) => r.interrupted);
    if (usable.length === 0 || left) {
      if (!own) {
        decisions.push({
          subject: `job on runner ${leg.runner}`,
          decision: 'not found, left to the final report',
          reason: 'no job of this run has this runner name',
        });
      } else if (!left) {
        const subject = jobFailed(
          own,
          runLine,
          'This job left no usable result; its leg reported this from its final step, before the job ended.',
          'Steps that did not succeed so far',
          badSteps(own),
        );
        const check = await interruption(own, true);
        if (check.skip) {
          decisions.push({ subject: subject.title, decision: DELIVERY_INTERRUPTED, reason: check.reason });
        } else {
          subjects.push(subject);
          decisions.push({
            subject: subject.title,
            decision: requestDecision('failure: request'),
            reason: `no usable result from runner ${leg.runner}${filedAnyway(check.missing)}`,
          });
        }
      } else if (!cancelled(own, true)) {
        const steps = badSteps(own);
        const subject = jobFailed(
          own,
          runLine,
          `This job's harness did not reach its end, and none of the job's steps ended \`cancelled\` so far; its recorded failures are filed on their own, and ${plural(left.interrupted?.notRun.scenarios.length ?? 0, 'scenario')} did not run. Its leg reported this from its final step, before the job ended.`,
          'Steps that did not succeed so far',
          steps,
          true,
        );
        subjects.push(subject);
        decisions.push({
          subject: subject.title,
          decision: requestDecision('failure: request'),
          reason: `runner ${leg.runner} left an interrupted result and no step of its job ended cancelled`,
        });
      }
    }
  }
  const failureCount = subjects.length;

  for (const gap of plan?.gaps ?? []) {
    const title = `Coverage gap: ${gap.id}`;
    const missing =
      gap.missing === NOT_IN_MAP ? `${gap.id} is ${NOT_IN_MAP}` : `no scenario on ${gap.missing.join(', ')}`;
    const by = gap.selectedBy?.length ? gap.selectedBy : plan?.source?.url ? [plan.source.url] : [];
    const from = by.length ? ` It was selected by ${by.join(', ')}.` : '';
    const body = [
      `Rule ${gap.id} was selected in the release gate run ${runLink}, but ${missing}.${from}`,
      '',
      'Every rule the coverage map does not exempt with a notE2e reason needs a scenario on each platform it requires (Proposal R8.15, R8.16).',
      '',
      FOOTER,
    ].join('\n');
    subjects.push({ title, body });
    decisions.push({ subject: title, decision: requestDecision('coverage gap: request'), reason: missing });
  }
  for (const r of plan?.notInMode ?? [])
    decisions.push({ subject: r.id, decision: 'not run in this mode, listed only', reason: r.reason });
  for (const g of plan?.unselectedGaps ?? []) {
    decisions.push({
      subject: g.id,
      decision: 'listed, not filed',
      reason: `uncovered, not selected; no scenario on ${g.missingPlatforms.join(', ')}`,
    });
  }

  // The requests leave the run as data; Nibfin Plus writes the Issues (Proposal R13.4, R8.20).
  let requestsFailed = false;
  if (input.requestsOut) {
    try {
      input.requestsOut(requestsFile(quota || leg ? [] : subjects));
      decisions.push({
        subject: 'requests file',
        decision: 'written',
        reason: quota
          ? `0 requests: the Cloudflare quota stopped this run (Proposal R8.40); ${subjects.length} not filed`
          : leg
            ? "0 requests: a leg files nothing; the final report files this run's requests"
            : plural(subjects.length, 'request'),
      });
    } catch (error) {
      requestsFailed = true;
      decisions.push({ subject: 'requests file', decision: 'failed', reason: cap((error as Error).message, 300) });
    }
  }

  if (leg) {
    // A leg fails only for its own failures and requests file; the final report judges the rest.
    return {
      output: { decisions, coverage: null, summary: decisionTable('Gate report for this leg', decisions) },
      failed: failureCount > 0 || requestsFailed,
    };
  }

  const coverage = plan?.coverage ?? null;
  decisions.push({
    subject: 'coverage check',
    decision: coverage === null ? 'failed: unknown' : coverage.passed ? 'passed' : 'failed',
    reason:
      coverage === null
        ? 'no usable plan'
        : `${coverage.covered}/${coverage.total} rules covered${plan?.selection.all ? '' : '; fails the run only for --all'}`,
  });

  // The whole-map coverage check fails only the pre-release `--all` run (R8.16); any other run is
  // red only for its own selection: failures, selected gaps and a failed requests-file write. Without a usable
  // plan the gate cannot tell whether the run was `--all`, so it fails.
  const coverageFails = plan === null || (plan.selection.all && plan.coverage.passed !== true);
  // An `--all` run without real AI leaves the real-AI smoke rules out, so it cannot release
  // (Proposal R8.16, R8.27); nothing is requested for that. Other runs are not failed by it.
  const releaseFails = plan !== null && plan.selection.all && plan.notInMode.length > 0;
  if (releaseFails && plan) decisions.push(releaseCheck(plan.notInMode.length));
  const selectedGaps = plan?.gaps.length ?? 0;
  const failed = quota || failureCount > 0 || selectedGaps > 0 || requestsFailed || coverageFails || releaseFails;
  const table = decisionTable('Gate report', decisions);
  const tried = (plan !== null && plan.selection.all && plan.realAi) || feedback.some((f) => f !== undefined);
  const summary = tried ? `${table}\n${mcpFeedbackSection(feedback)}` : table;
  return { output: { decisions, coverage, summary }, failed };
}
