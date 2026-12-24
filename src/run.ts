import { redact } from '../scenarios/lib/check.ts';
import { redact as redactSecrets } from '../scenarios/lib/checks.ts';
import { computeCoverage } from './coverage.ts';
import { noFeedback } from './mcp-trial/feedback.ts';
import { TRIAL_LIMIT_MS } from './mcp-trial/trial.ts';
import { orderScenarios } from './order.ts';
import { quotaStopOf } from './quota.ts';
import { ruleList, waitingOn, waitingOutcome } from './waiting-outcome.ts';
import type { McpFeedback } from './mcp-trial/feedback.ts';
import type { Trial } from './mcp-trial/trial.ts';
import type { QuotaStop } from './quota.ts';
import type { ScenarioOrdering } from './order.ts';
import type { PlanHistory } from './plan-file.ts';
import type { Coverage } from './coverage.ts';
import type { Selected, Selection } from './select.ts';
import { STATUSES, isExcluded } from './types.ts';
import type {
  HostContext,
  Outcome,
  Platform,
  ProvisioningStep,
  RunContext,
  RunTarget,
  RuleId,
  Sample,
  Scenario,
  ScenarioOutcome,
  StepOutcome,
} from './types.ts';

/** Why an `--all` run without real AI cannot release: its real-AI smoke rules did not run (Proposal R8.16, R8.27). */
export function releaseCheckReason(count: number): string {
  return `${count} real-AI smoke rule${count === 1 ? ' is' : 's are'} not run without real AI; a release needs a full run with real AI (R8.16, R8.27)`;
}

export function detectPlatform(nodePlatform: string): Platform | undefined {
  const map = new Map<string, Platform>([
    ['linux', 'linux'],
    ['darwin', 'macos'],
    ['win32', 'windows'],
  ]);
  return map.get(nodePlatform);
}

export interface StepResult extends StepOutcome {
  id: string;
  /** The required step whose failure or waiting kept this step from running. */
  blockedBy?: string;
}

export interface TeardownResult extends Outcome {
  id: string;
}

export interface ScenarioResult extends ScenarioOutcome {
  id: string;
  rules: RuleId[];
  /** The required step whose failure or waiting kept this scenario from running. */
  blockedBy?: string;
  /** Raw output the scenario kept (see `RunContext.sample`); absent when it kept none. */
  samples?: Sample[];
}

/** The most text one sample keeps; a longer one is cut and marked `truncated`. */
export const SAMPLE_CAP = 64 * 1024;

/**
 * A rule listed in the `Proposal rules:` line of an open `scope` Issue, or of its approved Shape:
 * the Proposal is ahead of the implementation (Proposal R8.20). The plan lists such a rule whether
 * or not the run selected it, since a scenario can check a rule another one selected it for.
 */
export interface WaitingRule {
  id: RuleId;
  issues: string[];
}

export interface RunResult {
  meta: RunTarget & {
    /** The Nibfin image digest `init` pinned, or null when no step resolved it. */
    imageDigest: string | null;
    /** The runner that executed this run (`RUNNER_NAME`), or null when it is unset. */
    runner: string | null;
    mode: 'select' | 'all';
    selection: Selection;
    startedAt: string;
    finishedAt: string;
  };
  provisioning: StepResult[];
  scenarios: ScenarioResult[];
  teardown: TeardownResult[];
  /** Selected non-excluded rules that no selected scenario runs on this platform; not-in-mode rules are listed apart. */
  rulesWithoutScenarioOnPlatform: RuleId[];
  /** Selected rules only real-AI smoke scenarios cover, left out because the run has no real AI (Proposal R8.27). */
  notInMode: { id: RuleId; reason: string }[];
  coverage: Coverage;
  gate?: { passed: boolean; reasons: string[] };
  /** Present only when the result is partial: the run stopped before its end (see `Interrupted`). */
  interrupted?: Interrupted;
  /**
   * Present only when the Cloudflare quota was reported used up (Proposal R8.40). The run then stopped at once;
   * the result is still complete, unless `interrupted` says otherwise.
   */
  quotaStop?: QuotaStop;
  /**
   * Present only in a run with a trial of the MCP tools: what a real Claude reported about them, or why
   * there is nothing. No coverage, gate reason or exit code reads it (Proposal R8.50).
   */
  mcpFeedback?: McpFeedback;
}

/**
 * Why a result is partial, and what it leaves out. The result's `provisioning`, `scenarios` and
 * `teardown` then hold only the work that had finished (waiting scenarios count, since they are
 * known up front); every other selected step, scenario and teardown on this platform is listed
 * here, never marked failed. Whether the run was cancelled is not said here: the gate reads that
 * from the job's state (Proposal R8.28, R8.20).
 */
export interface Interrupted {
  reason: string;
  notRun: { provisioning: string[]; scenarios: string[]; teardown: string[] };
}

/** The `interrupted` reason of a checkpoint: the state so far, written while the run is still going. */
export const CHECKPOINT_REASON = 'the run did not reach its end';

export interface RunInput {
  selection: Selection;
  selected: Selected;
  steps: ProvisioningStep[];
  target: RunTarget;
  host: HostContext;
  log(message: string): void;
  now?: () => Date;
  /** Bound for each deferred cleanup (default 60 s). */
  cleanupTimeoutMs?: number;
  /**
   * The waiting rules, selected or not. A scenario whose selected rules are all waiting is not run;
   * one that ran and failed only on waiting rules is `waiting` instead of `failed`.
   */
  waiting?: WaitingRule[];
  /**
   * The plan's scenario restriction for this platform: when present, only the selected scenarios
   * listed here run (and count as not run when interrupted). Coverage and the rules without a
   * scenario on this platform still come from the whole selection, so a left-out scenario is no gap.
   */
  only?: string[];
  /**
   * The plan's failure history: when it was read, the leg runs its scenarios by its scores (see
   * `orderScenarios`); absent, or when the read failed, in registry order. Either way the leg logs
   * the order it used and why (Proposal R1.14).
   */
  history?: PlanHistory;
  runner?: string | null;
  /**
   * The harness budget in ms from `budgetStart`. Its end is the final limit, where
   * teardown stops and the result is returned. Absent: nothing is bounded.
   */
  budgetMs?: number;
  /** The part of the budget kept for teardown: provisioning and scenarios stop at `budgetMs - teardownReserveMs` (the work limit). */
  teardownReserveMs?: number;
  /** How long work cut off at the work limit may take to settle before its cleanups and teardown run (default 2 min). */
  settleMs?: number;
  /** Epoch ms the budget counts from (default: when `run` starts). */
  budgetStart?: number;
  /** Called when a budget limit cut work or teardown off, so the caller can exit without waiting for it. */
  onLimit?: () => void;
  /**
   * Called with a checkpoint, a partial result marked with `CHECKPOINT_REASON`: once before the
   * first step, then each time a provisioning step, a scenario or a teardown is recorded.
   */
  onProgress?: (partial: RunResult) => void;
  /**
   * When it aborts, the run stops: the run-wide signal aborts with its reason so in-flight work
   * unwinds, no teardown runs, nothing that finishes afterwards is recorded, and `run` settles
   * at once with the interrupted result.
   */
  interrupt?: AbortSignal;
  /**
   * When it aborts with a `QuotaError`, the Cloudflare quota is used up: the run-wide signal aborts with that
   * reason so in-flight work unwinds, no later step or scenario starts, teardown still runs, and the result
   * carries `quotaStop` (Proposal R8.40).
   */
  quota?: AbortSignal;
  /**
   * The trial of the MCP tools by a real Claude, run after the last scenario and before the teardown
   * (Proposal R8.48). Whatever it does changes only the result's `mcpFeedback`.
   */
  trial?: Trial;
}

/** What `attempt` keeps of an outcome; steps drop `causedBy` and scenarios drop `facts`. */
type Attempted = StepOutcome & ScenarioOutcome;

/** Runs one step, teardown or scenario; a throw or a malformed outcome becomes `failed`. */
async function attempt(fn: () => Promise<Attempted>): Promise<Attempted> {
  try {
    const out: unknown = await fn();
    const o = out as Partial<Attempted> | null;
    if (o && (STATUSES as readonly unknown[]).includes(o.status) && typeof o.reason === 'string') {
      const facts = typeof o.facts === 'object' && o.facts !== null ? { facts: o.facts } : {};
      // Only a string names a scenario; anything else is dropped, and the gate checks the id.
      const causedBy = typeof o.causedBy === 'string' ? { causedBy: o.causedBy } : {};
      // Only a failed outcome names failing rules; a list with anything but rule ids is dropped whole.
      const rules = o.status === 'failed' ? ruleList(o.failedRules) : undefined;
      const failedRules = rules ? { failedRules: rules } : {};
      return { status: o.status as Outcome['status'], reason: o.reason, ...facts, ...causedBy, ...failedRules };
    }
    return { status: 'failed', reason: `invalid outcome: ${JSON.stringify(out)}` };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Runs and clears the deferred cleanups, newest first; a throw or a hang is logged and never changes an outcome. */
async function runCleanups(
  cleanups: (() => Promise<unknown>)[],
  owner: string,
  timeoutMs: number,
  log: (m: string) => void,
): Promise<void> {
  while (cleanups.length) {
    const fn = cleanups.pop() as () => Promise<unknown>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<StepOutcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ status: 'failed', reason: `did not finish within ${timeoutMs} ms` }),
        timeoutMs,
      );
    });
    const out = await Promise.race([attempt(async () => (await fn(), { status: 'passed', reason: '' })), bounded]);
    clearTimeout(timer);
    if (out.status !== 'passed') log(`cleanup of ${owner}: ${out.reason}`);
  }
}

/** A timer that resolves at epoch ms `at`; `clear` stops it. */
function timerAt(at: number): { done: Promise<void>; clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, at - Date.now()));
  });
  return { done, clear: () => clearTimeout(timer) };
}

/** `p`'s value, or undefined when epoch ms `at` comes first. */
async function before<T>(p: Promise<T>, at: number): Promise<{ value: T } | undefined> {
  const t = timerAt(at);
  try {
    return await Promise.race([p.then((value) => ({ value })), t.done.then(() => undefined)]);
  } finally {
    t.clear();
  }
}

const minutes = (ms: number) => `${Number((ms / 60_000).toFixed(2))} min`;

/** The time that must be left before the work limit for the trial to start: its limit, settle time and cleanups. */
const TRIAL_ROOM_MS = 15 * 60_000;
/** The trial's name in a quota stop and in logs. */
const TRIAL = 'MCP trial';

/**
 * A scenario's own time limit when it declares none. It is above the longest single
 * legitimate wait (a rate-limited GitHub read, up to 65 min) plus about 10 min of the
 * scenario's own work, and leaves room in the run-wide work budget for the scenarios after
 * a stalled one.
 */
export const DEFAULT_SCENARIO_LIMIT_MS = 75 * 60_000;

/** How much of a scenario's last log line its time-limit failure quotes. */
const LAST_LINE_MAX = 300;

/** A per-scenario limit for `bounded`: when `endsAt` comes before the work limit, only `own` aborts. */
interface OwnLimit {
  endsAt: number;
  own: AbortController;
  limitMs: number;
  /** The failure reason, built when the limit runs out, before the abort. */
  reason(): string;
}

/** Records a scenario's latest log line and its time, for the reason given when its time limit runs out. */
function lastLineRecorder(log: (m: string) => void, startedAt: number) {
  let last: { line: string; at: number } | undefined;
  return {
    log(message: string) {
      last = { line: message, at: Date.now() };
      log(message);
    },
    /** Where the scenario stopped: its last line and when it logged it, or that it logged nothing since it started. */
    describe(): string {
      if (!last) return `it logged nothing since it started at ${new Date(startedAt).toISOString()}`;
      const line = last.line.length > LAST_LINE_MAX ? `${last.line.slice(0, LAST_LINE_MAX)}…` : last.line;
      return `its last log line, at ${new Date(last.at).toISOString()}, was: ${JSON.stringify(line)}`;
    },
  };
}

/** How much of the first line of a reason a verdict line quotes. */
const REASON_MAX = 200;

/** A duration in whole seconds, short: `12s`, `4m12s` or `1h02m03s`. */
export function short(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h${two(m)}m${two(sec)}s`;
  if (m > 0) return `${m}m${two(sec)}s`;
  return `${sec}s`;
}

/**
 * The log line that says how a provisioning step, scenario or teardown ended: its status, how long it took since its
 * start line, and for anything not passed the first line of its reason, capped. Work that never started (`startedMs`
 * undefined) is `not reached` and has no duration. Credentials are masked before the cut, so a cut never leaves part
 * of a token that the mask no longer recognises.
 */
export function verdictLine(kind: string, id: string, outcome: Outcome, startedMs?: number): string {
  const status = startedMs === undefined ? 'not reached' : outcome.status;
  const took = startedMs === undefined ? '' : ` (${short(Date.now() - startedMs)})`;
  let why = '';
  if (outcome.status !== 'passed') {
    const first = redact(String(outcome.reason ?? '').split(/\r?\n/)[0] ?? '');
    const capped = first.length > REASON_MAX ? `${first.slice(0, REASON_MAX)}…` : first;
    if (capped) why = `: ${capped}`;
  }
  return redact(`${kind} ${id}: ${status}${took}${why}`);
}

const plain = ({ status, reason }: Outcome): Outcome => ({ status, reason });
/** A scenario's outcome as the result keeps it: status, reason, and `causedBy` and `failedRules` when given. */
const scenarioPlain = ({ status, reason, causedBy, failedRules }: ScenarioOutcome): ScenarioOutcome => ({
  status,
  reason,
  ...(causedBy === undefined ? {} : { causedBy }),
  ...(failedRules === undefined ? {} : { failedRules }),
});
/** A step's outcome as the result keeps it: a step never names a causing scenario. */
const stepPlain = ({ status, reason, facts }: Attempted): StepOutcome =>
  facts === undefined ? { status, reason } : { status, reason, facts };

/** The first required step that did not pass, failed before waiting. */
function blocker(required: string[], results: Map<string, StepResult>): (Outcome & { blockedBy: string }) | undefined {
  const got = required.map((id) => results.get(id)).filter((p) => p !== undefined);
  const failed = got.find((p) => p.status === 'failed');
  if (failed)
    return {
      status: 'failed',
      reason: `provisioning step ${failed.id} failed: ${failed.reason}`,
      blockedBy: failed.id,
    };
  const waiting = got.find((p) => p.status === 'waiting');
  if (waiting)
    return {
      status: 'waiting',
      reason: `provisioning step ${waiting.id} is waiting: ${waiting.reason}`,
      blockedBy: waiting.id,
    };
  return undefined;
}

/** The scores of a failure history that was read; none for a failed read or no history. */
export function historyScores(history: PlanHistory | undefined): Map<string, number> | undefined {
  if (!history || 'reason' in history) return undefined;
  return new Map(Object.entries(history.scenarios).map(([id, h]) => [id, h.score]));
}

/** The first line of an untrusted text, capped like a verdict line's reason. */
function capped(text: string): string {
  const first = String(text).split(/\r?\n/)[0] ?? '';
  return first.length > REASON_MAX ? `${first.slice(0, REASON_MAX)}…` : first;
}

/**
 * The line a leg logs before its first scenario: the order it runs its scenarios in (concurrent
 * groups joined by `+`), and either which scenarios the failure history moved, with their recent
 * failures and score, or why registry order is used (Proposal R1.14).
 */
export function orderLine(ordering: ScenarioOrdering, history: PlanHistory | undefined): string {
  const ids = ordering.groups.map((g) => g.map((s) => s.id).join('+')).join(' ');
  let line: string;
  if (ordering.fallback !== undefined) line = `scenario order: registry order (${ordering.fallback}): ${ids}`;
  else if (!history) line = `scenario order: registry order (no failure history in the plan): ${ids}`;
  else if ('reason' in history)
    line = `scenario order: registry order (the failure history could not be read: ${capped(history.reason)}): ${ids}`;
  else {
    const window = `${history.window.runs} runs since ${capped(history.window.since)}`;
    const moved = ordering.placements
      .filter((p) => p.from !== p.to)
      .map((p) => {
        const h = history.scenarios[p.id];
        const why = h && Object.hasOwn(history.scenarios, p.id) ? `${h.failures} recent failures, score ${h.score}` : 'no history';
        const ahead = p.liftedBy === undefined ? '' : `, ahead of ${p.liftedBy}`;
        const n = Math.abs(p.from - p.to);
        return `${p.id} ${n} ${p.to < p.from ? 'earlier' : 'later'} (${why}${ahead})`;
      });
    line = moved.length
      ? `scenario order: by failure history (${window}): ${ids}; moved: ${moved.join(', ')}`
      : `scenario order: by failure history (${window}), no scenario moved: ${ids}`;
  }
  return redact(line);
}

/** Waiting for a scenario whose selected rules are all waiting; undefined when any selected rule can run. */
function waitingFor(s: Scenario, selectedRules: Set<string>, waiting: Map<string, string[]>): Outcome | undefined {
  const mine = s.rules.filter((r) => selectedRules.has(r));
  if (mine.length === 0 || !mine.every((r) => waiting.has(r))) return undefined;
  return { status: 'waiting', reason: `not run: ${waitingOn(mine, waiting)}` };
}

/** A leg's scenarios before ordering, as `run` builds them. */
export interface LegScenarios {
  /** The selected scenarios on the platform, in registry order. */
  selectedOnPlatform: Scenario[];
  /** Those the plan's restriction (`only`) keeps, in registry order. */
  onThisPlatform: Scenario[];
  /** Per scenario id, the waiting outcome of a scenario whose selected rules are all waiting. */
  waitingScenarios: Map<string, Outcome>;
  /** The scenarios the leg runs, in registry order. */
  toRun: Scenario[];
}

/**
 * The scenarios one leg on `platform` runs, in registry order: the selected ones on the platform,
 * then those `only` lists (when given), then without the waiting ones. The gate's plan summary
 * calls it with the plan's own values, so the order it shows is the one the leg uses.
 */
export function legScenarios(
  selected: Selected,
  platform: Platform,
  options: { only?: readonly string[]; waiting?: readonly WaitingRule[] } = {},
): LegScenarios {
  const selectedOnPlatform = selected.scenarios.filter((s) => s.platforms.includes(platform));
  const only = options.only === undefined ? undefined : new Set(options.only);
  const onThisPlatform = only ? selectedOnPlatform.filter((s) => only.has(s.id)) : selectedOnPlatform;
  const selectedRules = new Set(selected.entries.filter((e) => !isExcluded(e)).map((e) => e.id));
  const waitingRules = new Map((options.waiting ?? []).map((w) => [w.id, w.issues]));
  const waitingScenarios = new Map<string, Outcome>();
  for (const s of onThisPlatform) {
    const w = waitingFor(s, selectedRules, waitingRules);
    if (w) waitingScenarios.set(s.id, w);
  }
  const toRun = onThisPlatform.filter((s) => !waitingScenarios.has(s.id));
  return { selectedOnPlatform, onThisPlatform, waitingScenarios, toRun };
}

export async function run(input: RunInput): Promise<RunResult> {
  const now = input.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { target, selected } = input;
  const waitingRules = new Map((input.waiting ?? []).map((w) => [w.id, w.issues]));
  const results = new Map<string, StepResult>();
  const cleanupTimeoutMs = input.cleanupTimeoutMs ?? 60_000;

  // The budget: provisioning and scenarios stop at the work limit, teardown at the final limit.
  const budgetStart = input.budgetStart ?? Date.now();
  const finalAt = input.budgetMs === undefined ? undefined : budgetStart + input.budgetMs;
  const workEndsAt = finalAt === undefined ? undefined : finalAt - (input.teardownReserveMs ?? 0);
  const settleMs = input.settleMs ?? 2 * 60_000;
  const workBudget = minutes((workEndsAt ?? 0) - budgetStart);
  const finalBudget = minutes(input.budgetMs ?? 0);
  const controller = new AbortController();
  let settleBy = 0;
  const pastWork = () => controller.signal.aborted || (workEndsAt !== undefined && Date.now() >= workEndsAt);
  /** Set once when `input.quota` aborts. */
  let quotaStop: QuotaStop | undefined;
  /** True when the quota stop, not the work limit, aborted the run-wide signal. */
  const stoppedByQuota = () => quotaStopOf(controller.signal) !== undefined;
  let endQuotaWait: (cut: undefined) => void = () => {};
  const quotaCut = new Promise<undefined>((resolve) => (endQuotaWait = resolve));
  /** The steps, scenarios and teardowns in flight, which a quota stop names. */
  const inFlight = new Set<string>();
  /** How many scenarios a quota stop kept from starting. */
  let notRunByQuota = 0;
  const notRun = (): Outcome => ({
    status: 'failed',
    reason: stoppedByQuota() ? `not run: ${quotaStop?.reason}` : `not run: harness budget of ${workBudget} ran out`,
  });
  /**
   * Runs work until the work limit. When the limit comes first, the run-wide signal aborts (once) and the work gets until the shared settle time to unwind.
   * With `limit`, whose end comes before the work limit (or there is no budget), the work also stops at that end: then only `limit.own`
   * aborts, the work gets the settle time from then, and it fails with `limit.reason()`; the run-wide signal is not touched.
   * A quota stop also cuts the work off, with or without a budget, and gives it the settle time from the stop.
   */
  const bounded = async (
    label: string,
    fn: () => Promise<Attempted>,
    reason: string,
    limit?: OwnLimit,
  ): Promise<Attempted> => {
    const work = attempt(fn);
    // The work's outcome, or nothing as soon as a quota stop aborts the run.
    const ended = Promise.race([work, quotaCut]);
    const cutByQuota = async (): Promise<Attempted> => {
      if (!(await before(work, settleBy))) {
        input.log(`${label} did not settle within ${Math.round(settleMs / 1000)} s after the quota stop`);
        input.onLimit?.();
      }
      return { status: 'failed', reason: `stopped: ${quotaStop?.reason}` };
    };
    if (limit && (workEndsAt === undefined || limit.endsAt < workEndsAt)) {
      const got = await before(ended, limit.endsAt);
      if (stoppedByQuota()) return cutByQuota();
      if (got?.value && !controller.signal.aborted) return got.value;
      // When the run-wide signal aborted first, the work was cut off by the work limit: the run-wide path below reports it.
      if (!got && !controller.signal.aborted) {
        input.log(`time limit of ${minutes(limit.limitMs)} ran out during ${label}`);
        // Built before the abort, so lines the work logs while it unwinds do not replace where it stopped.
        const ownReason = limit.reason();
        limit.own.abort(new Error(`time limit of ${minutes(limit.limitMs)} ran out`));
        if (!(await before(work, Date.now() + settleMs))) {
          input.log(`${label} did not settle within ${Math.round(settleMs / 1000)} s after its time limit ran out`);
          // The cut-off work may hold the event loop; let the caller exit once the result is written.
          input.onLimit?.();
        }
        return { status: 'failed', reason: ownReason };
      }
    }
    if (workEndsAt === undefined) {
      await ended;
      return stoppedByQuota() ? cutByQuota() : work;
    }
    const got = await before(ended, workEndsAt);
    if (stoppedByQuota()) return cutByQuota();
    // Work that ended only because another piece of work's cut-off aborted the signal was cut off too.
    if (got?.value && !controller.signal.aborted) return got.value;
    if (!controller.signal.aborted) {
      input.log(`harness budget of ${workBudget} ran out during ${label}`);
      settleBy = Date.now() + settleMs;
      controller.abort(new Error(`harness budget of ${workBudget} ran out`));
      input.onLimit?.();
    }
    if (!(await before(work, settleBy)))
      input.log(`${label} did not settle within ${Math.round(settleMs / 1000)} s after the budget ran out`);
    return { status: 'failed', reason };
  };

  /**
   * A context whose deferred cleanups and started children go to `cleanups`; each scenario gets its own, so concurrent ones never run each other's.
   * `bound` says which limit cuts the context's work off, and so its `workEndsAt`: `work` (steps) is the run-wide work limit, a number is
   * that earliest limit (a scenario passes the earlier of the work limit and its own time limit), and `teardown`, which the work limit does
   * not stop, gets none.
   */
  const contextWith = (
    cleanups: (() => Promise<unknown>)[],
    next: () => number,
    bound: 'work' | 'teardown' | number,
    signal: AbortSignal = controller.signal,
    log: (message: string) => void = input.log,
    sample?: RunContext['sample'],
  ): RunContext => {
    const defer = (fn: () => Promise<unknown>) => void cleanups.push(fn);
    return {
      ...input.host,
      signal,
      workEndsAt: bound === 'work' ? workEndsAt : bound === 'teardown' ? undefined : bound,
      target,
      log,
      ...(sample ? { sample } : {}),
      facts: (id) => results.get(id)?.facts,
      defer,
      upcoming: () =>
        groups
          .slice(next())
          .flat()
          .map((s) => s.id),
      startGhNibfin(args, options) {
        const child = input.host.startGhNibfin(args, options);
        defer(() => child.stop());
        return child;
      },
      start(argv) {
        const child = input.host.start(argv);
        defer(() => child.stop());
        return child;
      },
    };
  };
  const cleanups: (() => Promise<unknown>)[] = [];
  /** The scenario groups, in run order, and the index of the first group not yet started (for steps and teardowns). */
  let groups: Scenario[][] = [];
  let started = 0;
  const ctx = contextWith(cleanups, () => started, 'work');

  const { selectedOnPlatform, onThisPlatform, waitingScenarios, toRun } = legScenarios(selected, target.platform, {
    only: input.only,
    waiting: input.waiting,
  });
  const ordering = orderScenarios(toRun, historyScores(input.history));
  groups = ordering.groups;
  const orderLog = orderLine(ordering, input.history);
  const byId = new Map(input.steps.map((s) => [s.id, s]));
  const needed = new Set<string>();
  const need = (id: string) => {
    if (needed.has(id)) return;
    needed.add(id);
    for (const r of byId.get(id)?.requires ?? []) need(r);
  };
  for (const s of toRun) for (const id of s.requires ?? []) need(id);

  const provisioning: StepResult[] = [];
  const ran: ProvisioningStep[] = [];
  const ranResults = new Map<string, ScenarioResult>();
  const teardown: TeardownResult[] = [];
  /** Set when the trial ended or was skipped. */
  let feedback: McpFeedback | undefined;
  /** Set once when `input.interrupt` aborts; from then on no checkpoint is reported and no teardown starts. */
  let stopped: string | undefined;

  const onPlatform = new Set(selectedOnPlatform.flatMap((s) => s.rules));
  const notInMode = new Set(selected.notInMode.map((r) => r.id));
  const rulesWithoutScenarioOnPlatform = selected.entries
    .filter((e) => !isExcluded(e) && !onPlatform.has(e.id) && !notInMode.has(e.id))
    .map((e) => e.id);
  // Real-AI scenarios left out in this mode still cover their rules: leaving them out is no gap.
  const coverage = computeCoverage(selected.entries, [...selected.scenarios, ...selected.leftOut]);

  /**
   * The result from the state so far. With `stop`, it is partial: it keeps only what finished and
   * lists the rest as not run. The lists are copies, so later work never changes a built result.
   */
  const build = (stop?: string): RunResult => {
    // Waiting scenarios are not run; results keep registry order.
    const scenarios: ScenarioResult[] = [];
    for (const s of onThisPlatform) {
      const w = waitingScenarios.get(s.id);
      const r = w ? { id: s.id, rules: s.rules, ...w } : ranResults.get(s.id);
      if (r) scenarios.push(r);
    }
    const digest = provisioning.map((p) => p.facts?.imageDigest).find((d) => typeof d === 'string');
    const result: RunResult = {
      meta: {
        ...target,
        imageDigest: digest ?? null,
        runner: input.runner ?? null,
        mode: input.selection.all ? 'all' : 'select',
        selection: input.selection,
        startedAt,
        finishedAt: '',
      },
      provisioning: [...provisioning],
      scenarios,
      teardown: [...teardown],
      rulesWithoutScenarioOnPlatform,
      notInMode: selected.notInMode,
      coverage,
      ...(quotaStop ? { quotaStop: { ...quotaStop, during: [...quotaStop.during] } } : {}),
      ...(input.trial
        ? {
            mcpFeedback:
              feedback ??
              noFeedback(
                stopped === undefined
                  ? 'the MCP trial had not ended when this result was written'
                  : `the run was interrupted before the MCP trial ended: ${stopped}`,
              ),
          }
        : {}),
    };
    if (stop !== undefined) {
      const recorded = new Set(provisioning.map((p) => p.id));
      const finished = new Set(scenarios.map((s) => s.id));
      const torn = new Set(teardown.map((t) => t.id));
      const started = new Set(ran.map((s) => s.id));
      const steps = input.steps.filter((s) => needed.has(s.id));
      result.interrupted = {
        reason: stop,
        notRun: {
          provisioning: steps.filter((s) => !recorded.has(s.id)).map((s) => s.id),
          scenarios: onThisPlatform.filter((s) => !finished.has(s.id)).map((s) => s.id),
          // A step recorded without running (blocked, or past the work limit) never has a teardown to run.
          teardown: steps
            .filter((s) => s.teardown && !torn.has(s.id) && (started.has(s.id) || !recorded.has(s.id)))
            .map((s) => s.id),
        },
      };
    }
    if (input.selection.all) {
      const reasons: string[] = [];
      if (quotaStop) {
        const count = `${notRunByQuota} scenario${notRunByQuota === 1 ? '' : 's'}`;
        reasons.push(`stopped: ${quotaStop.reason} (reported by ${quotaStop.where}); ${count} not run`);
      }
      if (result.interrupted) {
        const n = result.interrupted.notRun.scenarios.length;
        reasons.push(`run interrupted: ${stop}; ${n} scenario${n === 1 ? '' : 's'} not run`);
      }
      if (coverage.covered < coverage.total) {
        reasons.push(`coverage is ${coverage.percent}% (${coverage.covered}/${coverage.total}); a release needs 100%`);
      }
      if (selected.notInMode.length) reasons.push(releaseCheckReason(selected.notInMode.length));
      for (const s of scenarios) if (s.status !== 'passed') reasons.push(`scenario ${s.id} ${s.status}: ${s.reason}`);
      for (const t of teardown) if (t.status !== 'passed') reasons.push(`teardown ${t.id} ${t.status}: ${t.reason}`);
      result.gate = { passed: reasons.length === 0, reasons };
    }
    result.meta.finishedAt = now().toISOString();
    return result;
  };
  const progress = () => {
    if (stopped === undefined) input.onProgress?.(build(CHECKPOINT_REASON));
  };
  /** Logs how a recorded item ended; like a checkpoint, nothing recorded after an interruption is logged. */
  const verdict = (kind: string, id: string, outcome: Outcome, startedMs?: number) => {
    if (stopped === undefined) input.log(verdictLine(kind, id, outcome, startedMs));
  };

  // An interruption settles the run at once with what finished; the work it cut off unwinds through the run-wide signal.
  let settle: (r: RunResult) => void = () => {};
  const interrupted = new Promise<RunResult>((resolve) => (settle = resolve));
  const onInterrupt = () => {
    if (stopped !== undefined) return;
    const why: unknown = input.interrupt?.reason;
    stopped = why instanceof Error ? why.message : String(why ?? 'interrupted');
    input.log(`run interrupted: ${stopped}`);
    if (!controller.signal.aborted) controller.abort(new Error(stopped));
    settle(build(stopped));
  };

  // A quota stop aborts the run-wide signal unless the work limit already did; the run then goes on to record what it
  // no longer runs and to tear down. A report that comes after the work limit or during teardown is only recorded.
  const onQuota = () => {
    const found = quotaStopOf(input.quota);
    if (!found || quotaStop || stopped !== undefined) return;
    quotaStop = { ...found, during: [...inFlight] };
    const during = quotaStop.during.join(', ') || 'no step or scenario';
    input.log(
      `Cloudflare quota used up (reported by ${quotaStop.where} during ${during}): ${quotaStop.message}; ` +
        `it recovers ${quotaStop.recovery}; stopping the run`,
    );
    if (controller.signal.aborted) return;
    settleBy = Date.now() + settleMs;
    controller.abort(input.quota?.reason);
    endQuotaWait(undefined);
  };

  /** Why the trial does not start now; undefined when it may. */
  const trialSkip = (): string | undefined => {
    if (stoppedByQuota()) return quotaStop?.reason;
    if (controller.signal.aborted || (workEndsAt !== undefined && workEndsAt - Date.now() < TRIAL_ROOM_MS))
      return `less than ${minutes(TRIAL_ROOM_MS)} was left before the work limit`;
    return undefined;
  };

  /** Runs the trial in a context and under a time limit of its own; it decides nothing but `feedback`. */
  const runTrial = async (trial: Trial): Promise<McpFeedback> => {
    const skip = trialSkip();
    if (skip !== undefined) return noFeedback(`skipped: ${skip}`);
    input.log(TRIAL);
    inFlight.add(TRIAL);
    const own: (() => Promise<unknown>)[] = [];
    const ownAbort = new AbortController();
    const signal = AbortSignal.any([controller.signal, ownAbort.signal]);
    const endsAt = Date.now() + TRIAL_LIMIT_MS;
    let got: McpFeedback | undefined;
    const ended = await bounded(
      TRIAL,
      async () => {
        got = await trial(contextWith(own, () => groups.length, endsAt, signal));
        return { status: 'passed', reason: '' };
      },
      `harness budget of ${workBudget} ran out during the ${TRIAL}`,
      {
        endsAt,
        own: ownAbort,
        limitMs: TRIAL_LIMIT_MS,
        reason: () => `time limit of ${minutes(TRIAL_LIMIT_MS)} ran out during the ${TRIAL}`,
      },
    );
    await runCleanups(own, TRIAL, cleanupTimeoutMs, input.log);
    inFlight.delete(TRIAL);
    // What arrives after a cut-off is dropped.
    if (ended.status === 'passed' && got) return got;
    return noFeedback(ended.reason, (text) => redactSecrets(redact(text), input.host.secretValues()));
  };

  const body = async (): Promise<RunResult> => {
    progress();
    for (const step of input.steps) {
      if (!needed.has(step.id)) continue;
      const blocked = blocker(step.requires ?? [], results);
      let outcome: StepOutcome;
      let began: number | undefined;
      // After a quota stop, the stop is why nothing runs, also for a step whose required step it cut off.
      if (stoppedByQuota()) outcome = notRun();
      else if (blocked) outcome = blocked;
      else if (pastWork()) outcome = notRun();
      else {
        input.log(`provisioning ${step.id}`);
        began = Date.now();
        ran.push(step);
        inFlight.add(`step ${step.id}`);
        outcome = stepPlain(
          await bounded(
            `step ${step.id}`,
            () => step.run(ctx),
            `harness budget of ${workBudget} ran out during this step`,
          ),
        );
        await runCleanups(cleanups, `step ${step.id}`, cleanupTimeoutMs, input.log);
        inFlight.delete(`step ${step.id}`);
      }
      const r = { id: step.id, ...outcome };
      provisioning.push(r);
      results.set(step.id, r);
      verdict('provisioning', step.id, r, began);
      progress();
    }

    const runScenario = async (s: Scenario, next: number): Promise<ScenarioResult> => {
      let outcome: (ScenarioOutcome & { blockedBy?: string }) | undefined;
      if (stoppedByQuota()) {
        outcome = notRun();
        notRunByQuota++;
      } else outcome = blocker(s.requires ?? [], results) ?? (pastWork() ? notRun() : undefined);
      let began: number | undefined;
      let samples: Sample[] | undefined;
      const kept = new Map<string, Sample>();
      let frozen = false;
      if (!outcome) {
        input.log(`scenario ${s.id}`);
        inFlight.add(`scenario ${s.id}`);
        const own: (() => Promise<unknown>)[] = [];
        // The scenario's own signal follows the run-wide one and also aborts at its own time limit, which leaves the run-wide signal alone.
        const ownAbort = new AbortController();
        const startedAt = Date.now();
        began = startedAt;
        const limitMs = s.limitMs ?? DEFAULT_SCENARIO_LIMIT_MS;
        // Each scenario records its own last line, so concurrent neighbours never see each other's.
        const recorder = lastLineRecorder(input.log, startedAt);
        // Samples hide secrets and are cut at the cap; a failure here drops the sample and never reaches the scenario.
        const sample = (name: string, source: string, text: string): void => {
          try {
            if (frozen) return;
            const hide = (v: string) => redactSecrets(redact(v), input.host.secretValues());
            const hidden = hide(text);
            const cut = hidden.length > SAMPLE_CAP;
            kept.set(name, {
              name: hide(name),
              source: hide(source),
              text: cut ? hidden.slice(0, SAMPLE_CAP) : hidden,
              ...(cut ? { truncated: true as const } : {}),
            });
          } catch (error) {
            input.log(`sample ${String(name)} dropped: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        const signal = AbortSignal.any([controller.signal, ownAbort.signal]);
        // The scenario's work ends at whichever comes first: its own time limit or the run-wide work limit.
        const endsAt = Math.min(startedAt + limitMs, workEndsAt ?? Infinity);
        outcome = scenarioPlain(
          await bounded(
            `scenario ${s.id}`,
            () => s.run(contextWith(own, () => next, endsAt, signal, recorder.log, sample)),
            `harness budget of ${workBudget} ran out during this scenario`,
            {
              endsAt: startedAt + limitMs,
              own: ownAbort,
              limitMs,
              reason: () =>
                `time limit of ${minutes(limitMs)} ran out during this scenario; ${recorder.describe()}. ` +
                `The last line shows where it stopped; if its normal run needs longer, raise its limitMs.`,
            },
          ),
        );
        await runCleanups(own, `scenario ${s.id}`, cleanupTimeoutMs, input.log);
        inFlight.delete(`scenario ${s.id}`);
        frozen = true;
        if (kept.size) samples = [...kept.values()];
        // Decided here so the verdict line, the checkpoint, the gate reasons and the exit code all follow it.
        outcome = waitingOutcome(outcome, waitingRules);
      }
      const r: ScenarioResult = { id: s.id, rules: s.rules, ...outcome, ...(samples ? { samples } : {}) };
      // Recorded as it finishes, also inside a concurrent group, so a checkpoint keeps it.
      ranResults.set(r.id, r);
      verdict('scenario', s.id, r, began);
      progress();
      return r;
    };
    // Logged once, after provisioning, so an interruption there keeps its log as it was.
    if (stopped === undefined && groups.length) input.log(orderLog);
    for (const [i, group] of groups.entries()) {
      started = i + 1;
      // A group of concurrent scenarios starts together.
      await Promise.all(group.map((s) => runScenario(s, i + 1)));
    }
    started = groups.length;

    if (input.trial && stopped === undefined) {
      feedback = await runTrial(input.trial);
      if (stopped === undefined) {
        input.log('reason' in feedback ? `${TRIAL}: no feedback: ${capped(feedback.reason)}` : `${TRIAL}: feedback collected`);
        progress();
      }
    }

    // Teardown is not stopped by the work limit's abort: it gets a signal of its own and is bounded only by the final limit.
    // After an interruption no teardown starts. The next round's reset clears the sandbox content (Proposal R8.19).
    // The run's nibfin-host is not removed: the Worker stops counting it once it is silent, and its registration stays.
    const tearCleanups: (() => Promise<unknown>)[] = [];
    const tearCtx = contextWith(tearCleanups, () => started, 'teardown', new AbortController().signal);
    let cut = false;
    for (const step of [...ran].reverse()) {
      if (stopped !== undefined) break;
      const fn = step.teardown;
      if (!fn) continue;
      if (finalAt !== undefined && (cut || Date.now() >= finalAt)) {
        const skipped: TeardownResult = {
          id: step.id,
          status: 'failed',
          reason: `not run: the harness's final limit of ${finalBudget} ran out`,
        };
        teardown.push(skipped);
        verdict('teardown', step.id, skipped);
        progress();
        continue;
      }
      input.log(`teardown ${step.id}`);
      const began = Date.now();
      inFlight.add(`teardown ${step.id}`);
      const work = (async () => {
        const out = plain(await attempt(() => fn.call(step, tearCtx)));
        await runCleanups(tearCleanups, `teardown ${step.id}`, cleanupTimeoutMs, input.log);
        return out;
      })();
      const got = finalAt === undefined ? { value: await work } : await before(work, finalAt);
      let done: TeardownResult;
      if (got) done = { id: step.id, ...got.value };
      else {
        cut = true;
        input.log(`teardown ${step.id} did not finish before the harness's final limit of ${finalBudget}`);
        input.onLimit?.();
        done = {
          id: step.id,
          status: 'failed',
          reason: `did not finish before the harness's final limit of ${finalBudget}`,
        };
      }
      inFlight.delete(`teardown ${step.id}`);
      teardown.push(done);
      verdict('teardown', step.id, done, began);
      progress();
    }
    return build();
  };

  // Before the interrupt's, so that an interrupted result keeps a quota stop when both came before the run started.
  if (input.quota?.aborted) onQuota();
  else input.quota?.addEventListener('abort', onQuota, { once: true });
  if (input.interrupt?.aborted) onInterrupt();
  else input.interrupt?.addEventListener('abort', onInterrupt, { once: true });
  try {
    return await Promise.race([body(), interrupted]);
  } finally {
    input.interrupt?.removeEventListener('abort', onInterrupt);
    input.quota?.removeEventListener('abort', onQuota);
  }
}
