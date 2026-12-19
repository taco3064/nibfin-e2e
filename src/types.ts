import type { Env, ExecResult, Running, TerminalRun } from './host/exec.ts';
import type { GitHub } from './host/github.ts';
import type { HostOperations } from './host/operations.ts';
import type { PeerHandle } from './host/peer.ts';
import type { RateLimitTracker } from './host/ratelimit.ts';

/** Proposal rule id, `R<section>.<n>`, for example `R5.12`. */
export type RuleId = string;

export const PLATFORMS = ['linux', 'macos', 'windows'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const STATUSES = ['passed', 'failed', 'waiting'] as const;
/** `waiting` means the Proposal is ahead of the implementation (Proposal R8.20). */
export type Status = (typeof STATUSES)[number];

export interface Outcome {
  status: Status;
  reason: string;
}

/**
 * A scenario's outcome. `causedBy` names the scenario whose failure in the same run left this
 * scenario's precondition unmet; the gate lists such a scenario in that scenario's request
 * instead of filing it on its own (Proposal R8.20). The harness keeps it only for scenarios.
 */
export type ScenarioOutcome = Outcome & {
  causedBy?: string;
  /**
   * The rules of the failing checks of a `failed` scenario, present only when every failing check
   * is a verdict on one of them; absent when any failure is not tied to exactly one rule. The
   * harness marks the scenario as waiting only when all of them are waiting (Proposal R8.20).
   */
  failedRules?: RuleId[];
};

/** A provisioning step's outcome, with facts later steps, scenarios and the result read. */
export type StepOutcome = Outcome & { facts?: Record<string, unknown> };

/** What a run is pinned to, as given on the command line. */
export interface RunTarget {
  ghNibfinCommit: string;
  platform: Platform;
  /**
   * Whether this is a full run with real AI (Proposal R8.27): the real-AI smoke scenarios run,
   * and the steps and scenarios that run their Jobs on Claude switch the Runners for them.
   * Otherwise every sandbox Runner stays on the test-only `scripted` provider (Proposal R8.26).
   */
  realAi: boolean;
}

/** What a scenario may pass to a child: stdin and extra variables (never `GH_TOKEN` or `E2E_*`). */
export interface ChildOptions {
  input?: string;
  env?: Record<string, string>;
}

/**
 * Options for one `gh nibfin` command. `cwd` runs it there instead of in the execution clone. `limitWaited` says the caller already waited for the
 * core REST limit right before, so the command runs without its own limit read and wait.
 */
export type GhNibfinOptions = ChildOptions & { cwd?: string; limitWaited?: boolean; terminal?: TerminalRun };

/** The host and sandboxes as scenarios see them; the host operations are Linux only. */
export interface HostContext extends HostOperations {
  /** The two fixed sandboxes (Proposal R8.19). */
  sandbox: { execution: string; peer: string };
  /**
   * Aborted once when the harness budget's work limit passes, and for a scenario also when
   * its own time limit (`Scenario.limitMs`) runs out; waits reject with its reason so the
   * stuck work unwinds. Teardown gets a signal that never aborts.
   */
  signal: AbortSignal;
  /**
   * For reads a scenario makes itself, so that a used-up Cloudflare quota stops the run (Proposal R8.40):
   * `fetch` watches the staging Worker's answers, and `ghNibfin` scans an answer `gh nibfin`'s Dashboard API
   * returned, named by `where`. Absent in fakes.
   */
  quota?: { fetch: typeof fetch; ghNibfin(text: string, where: string): void };
  /** The clone of the execution sandbox, where `init` ran. */
  executionDir: string;
  /** Runs `gh nibfin …` in the execution clone (or in `cwd`), logged in with the owner token. */
  ghNibfin(args: string[], options?: GhNibfinOptions): Promise<ExecResult>;
  /** Runs `gh …` logged in with the owner token. */
  gh(args: string[], options?: ChildOptions & { cwd?: string }): Promise<ExecResult>;
  /** A path under the run's `.e2e-work/` directory. */
  workPath(...parts: string[]): string;
  /** The `nibfin-home-claude` volume's settings.json, compared in memory only (it holds the token). */
  claudeSettings(): Promise<Record<string, unknown> | undefined>;
  /**
   * Writes the gate's Claude login into `nibfin-home-claude` when the volume holds none, so a
   * `station add` does not start the provider login. Returns the write's text, or undefined when
   * a login was there. The token stays inside the host; it is never returned.
   */
  ensureClaudeLogin(platform: Platform): Promise<string | undefined>;
  /** GitHub REST and GraphQL with the owner token. */
  github: GitHub;
  /**
   * Records the rate-limit waits of `github`'s reads made inside its `observe`, so a wait can
   * tell time lost to them apart; absent where the client does not report its waits.
   */
  rateLimits?: RateLimitTracker;
  /** Starts `gh nibfin …` alongside the caller in the execution clone, with `GH_TOKEN`; `path` replaces the child's `PATH`, `env` adds variables (never `GH_TOKEN` or `E2E_*`). */
  startGhNibfin(args: string[], options?: { path?: string; env?: Record<string, string> }): Running;
  /** Starts another long-lived child (for example `podman events`); it gets no secret. */
  start(argv: string[]): Running;
  /** Runs one child to its end without any secret (for example `podman ps`), with optional stdin, cwd and extra variables. */
  exec(argv: string[], options?: ChildOptions & { cwd?: string }): Promise<ExecResult>;
  /** `<repo root>/.e2e-work/`. */
  workDir(): string;
  /** The environment a browser gets: the host's, without any `E2E_*` variable and without `GH_TOKEN`. */
  browserEnv(): Env;
  /** The collaborator (a second account, a write Collaborator on the execution sandbox) and its OS user; throws unless the `collaborator` step passed. */
  peer(): PeerHandle;
}

/** Raw output a scenario read, kept in its result entry so a unit-test fixture can be refreshed from a real run. */
export interface Sample {
  /** A stable name, such as `status-text`, `status-json`, `help:<command path>` or `light-stage-job`. */
  name: string;
  /** The command or source the text came from. */
  source: string;
  /** The text, with secrets hidden and cut to the per-sample cap. */
  text: string;
  /** True when the text was cut at the cap. */
  truncated?: true;
}

/** Context handed to provisioning steps and scenarios. */
export interface RunContext extends HostContext {
  /**
   * Keeps raw output the scenario read as a sample in its result entry (one copy per name; a later call
   * with the same name replaces the earlier one). The harness hides secrets and cuts the text; the call
   * never throws and never affects the outcome. Only a scenario's own context has it.
   */
  sample?(name: string, source: string, text: string): void;
  /**
   * The earliest limit that cuts this context's work off, in epoch ms, the moment `signal`
   * aborts. For a provisioning step it is the harness budget's work limit (the budget's end
   * minus the teardown reserve); for a scenario the earlier of that and the scenario's own
   * time limit (its start plus `Scenario.limitMs`). Undefined when no limit applies (a step in
   * a run without a budget) and in a teardown's context, which the work limit does not stop.
   * Lets a scenario end its own waits early enough to report what it saw before the limit
   * cuts it off.
   */
  workEndsAt?: number;
  target: RunTarget;
  /** Writes a log line to stderr; stdout holds only the JSON result. */
  log(message: string): void;
  /** Facts a provisioning step of this run returned, if it ran. */
  facts(stepId: string): Record<string, unknown> | undefined;
  /**
   * Registers a cleanup for the current scenario (or step). The runner runs them after it
   * ends, whatever its outcome, in reverse order and each with a bounded timeout.
   * `start` and `startGhNibfin` register their child's `stop()` themselves.
   */
  defer(cleanup: () => Promise<unknown>): void;
  /**
   * Ids of the scenarios this run still starts after the current one (and its concurrent
   * group), in run order; for a provisioning step, every scenario to run, and for a teardown, none.
   */
  upcoming(): string[];
}

export interface ProvisioningStep {
  id: string;
  /** Ids of earlier steps that must pass first. */
  requires?: string[];
  run(ctx: RunContext): Promise<StepOutcome>;
  /** Runs after the scenarios when `run` ran, whatever its outcome, in reverse step order. */
  teardown?(ctx: RunContext): Promise<Outcome>;
}

export interface Scenario {
  id: string;
  /** Proposal rule ids this scenario verifies. */
  rules: RuleId[];
  platforms: Platform[];
  /** Ids of provisioning steps that must pass before this scenario runs. */
  requires?: string[];
  /**
   * Consecutive `concurrent` scenarios (in registry order) start together and are
   * awaited together; every other scenario runs alone. Defaults to off.
   */
  concurrent?: boolean;
  /**
   * Needs the real CLI (Proposal R8.27): a real-AI smoke scenario, which runs only in a full
   * run with real AI. Every other run leaves it out and reports the rules only such scenarios
   * cover as not run in this mode. Defaults to off.
   */
  realAi?: boolean;
  /**
   * How long the scenario may run, in ms, before only it is cut off: its signal aborts, it
   * gets the settle time, its cleanups run and it fails with its last log line, while the
   * scenarios after and beside it keep running. Without it the harness default
   * (`DEFAULT_SCENARIO_LIMIT_MS` in `run.ts`) applies. A limit later than the run-wide work
   * limit has no effect, because the work limit comes first.
   */
  limitMs?: number;
  /**
   * Where this scenario must run relative to others, because the two sandboxes and the host
   * are shared (Proposal R8.19). A reordered leg (see `orderScenarios` in `order.ts`) never
   * breaks it, and the registry's own list order must satisfy it. A name that is not among
   * the scenarios a leg runs (not selected, waiting, or on another platform) imposes nothing.
   */
  order?: ScenarioOrder;
  run(ctx: RunContext): Promise<ScenarioOutcome>;
}

/** The kinds of order a scenario can declare; see `Scenario.order`. */
export interface ScenarioOrder {
  /** This scenario starts only after every named scenario has ended. */
  after?: string[];
  /** This scenario runs immediately after the named one, and the two move as one unit. */
  rightAfter?: string;
  /** Runs before every scenario that does not declare `first`. */
  first?: true;
  /** Runs after every scenario that does not declare `last`. */
  last?: true;
}

/** One coverage map entry: a covered rule, or a rule the coverage map does not test, with its reason. */
export type MapEntry = { id: RuleId; platforms: Platform[]; scenarios: string[] } | { id: RuleId; notE2e: string };

export type CoveredEntry = Extract<MapEntry, { scenarios: string[] }>;

export function isExcluded(entry: MapEntry): entry is Extract<MapEntry, { notE2e: string }> {
  return 'notE2e' in entry;
}
