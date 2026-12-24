import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { computeCoverage, crossCheck, loadMap, validateRegistry } from './coverage.ts';
import { collaboratorRun, host, provisioning, quota, scenarios, trial } from './registry.ts';
import { detectPlatform, run } from './run.ts';
import type { RunResult, WaitingRule } from './run.ts';
import { LEG_PLATFORMS, parsePlan } from './plan-file.ts';
import type { LegPlatform, PlanFile } from './plan-file.ts';
import type { Trial } from './mcp-trial/trial.ts';
import { collaboratorSelected, select } from './select.ts';
import type { Selected, Selection } from './select.ts';
import type { HostContext, MapEntry, ProvisioningStep, Scenario } from './types.ts';

/** The collaborator scenarios as `--collaborator` runs them by hand (Proposal R8.32). */
export interface ManualRun {
  scenarios: Scenario[];
  steps: ProvisioningStep[];
  /** Gets the collaborator's account before anything runs; writes nothing and throws without a usable one. */
  prepare(): Promise<void>;
}

export interface CliDeps {
  /** What `--collaborator` runs; without it the option is refused. */
  collaborator?: ManualRun;
  loadMap(): { entries: MapEntry[]; errors: string[] };
  scenarios: Scenario[];
  steps: ProvisioningStep[];
  host: HostContext;
  nodePlatform: string;
  stdout(text: string): void;
  stderr(text: string): void;
  now?: () => Date;
  /** `RUNNER_NAME`, recorded as `meta.runner`. */
  runner?: string | null;
  /** Reads the `--plan` file. */
  readFile?: (path: string) => string;
  /** Aborts when the Cloudflare quota is used up, which stops the run (see `RunInput.quota`). */
  quota?: AbortSignal;
  /** The trial of the MCP tools, which only a full run with real AI on Linux starts (Proposal R8.48). */
  trial?: Trial;
  /** Epoch ms the harness started; the budget counts from it (default: when `main` starts). */
  startedAt?: number;
  /**
   * Called with the exit code after the result was written when a budget limit, an interruption or a used-up
   * quota cut work off, so work that never settled cannot keep the process alive past the job timeout.
   */
  exit?: (code: number) => void;
  /** Overrides the budget's teardown reserve and settle time (tests). */
  budget?: { teardownReserveMs?: number; settleMs?: number };
  /** Writes and renames the `--result` file and its temporary copy (default: node:fs, synchronous). */
  files?: { write(path: string, text: string): void; rename(from: string, to: string): void };
  /**
   * Registers `handler` for the signals that interrupt a run (SIGINT and SIGTERM in the real CLI).
   * Called only for an execution, right before it starts.
   */
  onSignal?: (handler: (signal: string) => void) => void;
}

/** The harness budget when `--budget-minutes` is absent: 20 min below the 240-min job timeout of `e2e.yml`. */
export const DEFAULT_BUDGET_MINUTES = 220;
/** The part of the budget kept for teardown; provisioning and scenarios stop before it. */
export const TEARDOWN_RESERVE_MINUTES = 30;
/** How long work cut off at the work limit may take to unwind before teardown. */
export const SETTLE_MS = 2 * 60_000;

const COMMIT = /^[0-9a-f]{40}$/;

export const USAGE = `usage: npm run e2e -- <selection> [--list | --uncovered | --gh-nibfin-commit <sha> [--budget-minutes <n>] [--result <path>]]
  selection: --all [--real-ai], or one or more of --rule R<section>.<n> and --section <n> (repeatable, union),
             or --plan <path> (the gate's plan: its selection, mode and waiting rules)
  --real-ai             only with --all: also run the real-AI smoke scenarios with real Claude (Proposal R8.27);
                        without it they are left out and their rules are listed as not run in this mode
  --list, --uncovered   report without running anything (default selection: --all)
  --collaborator        run by hand, on Linux only, the collaborator scenarios with your gh login (Proposal R8.32);
                        no selection or report option goes with it:
                        npm run e2e -- --collaborator --gh-nibfin-commit <sha> [--budget-minutes <n>] [--result <path>]
  --budget-minutes <n>  the harness's final limit from its start (default ${DEFAULT_BUDGET_MINUTES}): provisioning and
                        scenarios stop ${TEARDOWN_RESERVE_MINUTES} min before it, teardown at it, and the result is written
  --result <path>       write the result to <path> instead of stdout: a checkpoint marked "interrupted" before the
                        first step and after each finished step, scenario and teardown, then the final result; each
                        write replaces the file whole (written to <path>.tmp, then renamed)
  SIGINT or SIGTERM during a run stops it: the result so far, marked "interrupted", is written and the exit code is 1
  A used-up Cloudflare quota stops the run: teardown runs, the result records "quotaStop" and the exit code is 1`;

/**
 * Runs the CLI and returns the exit code: 0 ok, 1 a scenario, a teardown or the gate failed, the
 * run was interrupted or a used-up Cloudflare quota stopped it, 2 usage or validation error.
 */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const print = (doc: unknown) => deps.stdout(JSON.stringify(doc, null, 2) + '\n');
  const fail = (kind: 'usage' | 'validation' | 'account', messages: string[]) => {
    for (const m of messages) deps.stderr(`${kind} error: ${m}\n`);
    if (kind === 'usage') deps.stderr(USAGE + '\n');
    print({ error: { kind, messages } });
    return 2;
  };

  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        rule: { type: 'string', multiple: true },
        section: { type: 'string', multiple: true },
        all: { type: 'boolean' },
        'real-ai': { type: 'boolean' },
        list: { type: 'boolean' },
        uncovered: { type: 'boolean' },
        'gh-nibfin-commit': { type: 'string' },
        plan: { type: 'string' },
        'budget-minutes': { type: 'string' },
        result: { type: 'string' },
        collaborator: { type: 'boolean' },
      },
    }));
  } catch (error) {
    return fail('usage', [(error as Error).message]);
  }

  const rules = values.rule ?? [];
  const sections = values.section ?? [];
  const hasSelection = rules.length + sections.length > 0;
  const report = values.list || values.uncovered;
  const usage: string[] = [];
  const planPath = values.plan;
  if (values.all && hasSelection) usage.push('use either --all or --rule/--section, not both');
  if (planPath !== undefined && (values.all || hasSelection))
    usage.push('use either --plan or --all/--rule/--section, not both');
  if (values.list && values.uncovered) usage.push('use either --list or --uncovered, not both');
  if (values['real-ai'] && !values.all)
    usage.push('--real-ai needs --all: only a full run uses real AI (Proposal R8.27); retests and rule or section runs never do');
  const commit = values['gh-nibfin-commit'];
  const budgetArg = values['budget-minutes'];
  const budgetMinutes =
    budgetArg === undefined ? DEFAULT_BUDGET_MINUTES : /^\d+$/.test(budgetArg) ? Number(budgetArg) : NaN;
  if (report) {
    if (commit !== undefined) usage.push('--gh-nibfin-commit is only for execution');
    if (budgetArg !== undefined) usage.push('--budget-minutes is only for execution');
    if (values.result !== undefined) usage.push('--result is only for execution');
  } else {
    if (!(budgetMinutes > TEARDOWN_RESERVE_MINUTES))
      usage.push(`--budget-minutes must be an integer above the teardown reserve of ${TEARDOWN_RESERVE_MINUTES}`);
    if (!values.all && !hasSelection && planPath === undefined && !values.collaborator)
      usage.push('execution needs --all or a --rule/--section selection');
    if (commit === undefined || !COMMIT.test(commit)) usage.push('--gh-nibfin-commit must be a full 40-hex commit sha');
  }
  const platform = detectPlatform(deps.nodePlatform);
  const manual = values.collaborator ? deps.collaborator : undefined;
  if (values.collaborator) {
    const others = (['all', 'rule', 'section', 'plan', 'real-ai', 'list', 'uncovered'] as const).filter(
      (name) => values[name] !== undefined,
    );
    if (others.length) usage.push(`use --collaborator without ${others.map((name) => `--${name}`).join(', ')}`);
    if (platform !== 'linux') usage.push(`the collaborator scenarios are Linux only, not for ${deps.nodePlatform}`);
    if (!manual) usage.push('--collaborator is not available here');
  } else if (!report && !platform) usage.push(`unsupported platform ${deps.nodePlatform}`);
  if (usage.length) return fail('usage', usage);

  const map = deps.loadMap();
  const invalid = [...map.errors, ...validateRegistry(deps.scenarios, deps.steps)];
  if (!invalid.length) invalid.push(...crossCheck(map.entries, deps.scenarios));
  // The manual run's scenarios declare rules the map does not test, so they are not cross-checked.
  if (manual) invalid.push(...validateRegistry(manual.scenarios, manual.steps));
  if (invalid.length) return fail('validation', invalid);

  let selection: Selection = hasSelection ? { all: false, rules, sections } : { all: true };
  let waiting: WaitingRule[] = [];
  let realAi = values['real-ai'] === true;
  let restriction: PlanFile['scenarios'];
  let history: PlanFile['history'];
  if (planPath !== undefined) {
    const plan = readPlan(planPath, deps.readFile ?? ((path) => readFileSync(path, 'utf8')));
    if ('error' in plan) return fail('usage', [plan.error]);
    ({ selection, waiting, realAi, scenarios: restriction, history } = plan);
  }
  let selected: Selected;
  if (manual) {
    const own = collaboratorSelected(map.entries, manual.scenarios);
    if (own.errors.length) return fail('validation', own.errors);
    selected = own.selected;
    selection = { all: false, rules: selected.entries.map((e) => e.id), sections: [] };
  } else {
    const chosen = select(map.entries, deps.scenarios, selection, { realAi });
    if (chosen.errors.length) return fail('usage', chosen.errors);
    selected = chosen.selected;
  }
  const selectedRules = selected.entries.filter((e) => !('notE2e' in e)).map((e) => e.id);

  if (values.list) {
    print({
      mode: 'list',
      selection,
      realAi,
      rules: selectedRules.filter((r) => !selected.notInMode.some((n) => n.id === r)),
      excluded: selected.excluded,
      notInMode: selected.notInMode,
      scenarios: selected.scenarios.map(({ id, rules: r, platforms, requires }) => ({
        id,
        rules: r,
        platforms,
        requires: requires ?? [],
      })),
    });
    return 0;
  }
  if (values.uncovered) {
    print({
      mode: 'uncovered',
      selection,
      coverage: computeCoverage(selected.entries, [...selected.scenarios, ...selected.leftOut]),
    });
    return 0;
  }

  // Before anything runs or is written: without a usable account no step starts.
  try {
    await manual?.prepare();
  } catch (error) {
    return fail('account', [(error as Error).message]);
  }

  const steps = manual?.steps ?? deps.steps;
  const resultPath = values.result;
  const files = deps.files ?? { write: (path, text) => writeFileSync(path, text), rename: renameSync };
  /** Writes the result where it goes: stdout, or the `--result` file replaced whole by a rename. */
  const write = (result: RunResult) => {
    // The map tests none of a manual run's rules, so its result names each of them with the map's reason.
    const doc = manual ? { ...result, excluded: selected.excluded } : result;
    if (resultPath === undefined) return print(doc);
    files.write(`${resultPath}.tmp`, JSON.stringify(doc, null, 2) + '\n');
    files.rename(`${resultPath}.tmp`, resultPath);
  };
  // A checkpoint that cannot be written is logged; the run goes on and the final write tries again.
  const checkpoint = (partial: RunResult) => {
    try {
      write(partial);
    } catch (error) {
      deps.stderr(`cannot write a checkpoint to ${resultPath}: ${(error as Error).message}\n`);
    }
  };
  if (resultPath !== undefined) deps.stderr(`writing the result to ${resultPath}\n`);

  // The first signal interrupts the run, which then settles with its partial result; a second one exits at once.
  const interrupt = new AbortController();
  deps.onSignal?.((signal) => {
    if (interrupt.signal.aborted) {
      deps.stderr(`${signal} again: exiting now\n`);
      deps.exit?.(1);
      return;
    }
    deps.stderr(`${signal}: interrupting the run\n`);
    interrupt.abort(new Error(`interrupted by ${signal}`));
  });

  // A platform the restriction does not name (no retest leg runs there) runs nothing.
  const only = !restriction
    ? undefined
    : (LEG_PLATFORMS as readonly string[]).includes(platform ?? '')
        ? restriction[platform as LegPlatform]
        : [];
  const startedAt = deps.startedAt ?? Date.now();
  let limitHit = false;
  const tries = !manual && selection.all && realAi && platform === 'linux';
  const result = await run({
    selection,
    selected,
    steps,
    target: { ghNibfinCommit: commit as string, platform: platform as NonNullable<typeof platform>, realAi },
    host: deps.host,
    log: (m) => deps.stderr(m + '\n'),
    now: deps.now,
    waiting,
    ...(only ? { only } : {}),
    ...(history ? { history } : {}),
    runner: deps.runner ?? null,
    budgetMs: budgetMinutes * 60_000,
    teardownReserveMs: deps.budget?.teardownReserveMs ?? TEARDOWN_RESERVE_MINUTES * 60_000,
    settleMs: deps.budget?.settleMs ?? SETTLE_MS,
    budgetStart: startedAt,
    onLimit: () => (limitHit = true),
    onProgress: resultPath === undefined ? undefined : checkpoint,
    interrupt: interrupt.signal,
    quota: deps.quota,
    ...(tries && deps.trial ? { trial: deps.trial } : {}),
  });
  let written = true;
  try {
    write(result);
  } catch (error) {
    written = false;
    deps.stderr(`cannot write the result to ${resultPath}: ${(error as Error).message}\n`);
  }
  const anyFailed = [...result.scenarios, ...result.teardown].some((s) => s.status === 'failed');
  const code = !written || result.interrupted || result.quotaStop || anyFailed || result.gate?.passed === false ? 1 : 0;
  // Work an interruption, a budget limit or a quota stop cut off may still hold the event loop; exit once the result is written.
  if (limitHit || result.interrupted || result.quotaStop) deps.exit?.(code);
  return code;
}

/**
 * Reads the gate's plan from `path` (see `parsePlan` for what it takes and how it validates);
 * every error names the file.
 */
export function readPlan(path: string, readFile: (path: string) => string): PlanFile | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFile(path));
  } catch (error) {
    return { error: `--plan ${path}: cannot read: ${(error as Error).message}` };
  }
  const plan = parsePlan(raw);
  return 'error' in plan ? { error: `--plan ${path}: ${plan.error}` } : plan;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), {
    loadMap: () => loadMap(new URL('../coverage-map.json', import.meta.url)),
    scenarios,
    steps: provisioning,
    collaborator: collaboratorRun,
    host,
    quota,
    trial,
    nodePlatform: process.platform,
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    runner: process.env.RUNNER_NAME || null,
    startedAt: Date.now() - Math.round(process.uptime() * 1000),
    // Flush the result first, then exit even if cut-off work still holds the event loop.
    exit: (code) => void process.stdout.write('', () => process.exit(code)),
    onSignal: (handler) => {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => handler(signal));
    },
  });
}
