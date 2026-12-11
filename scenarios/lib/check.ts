import type { ExecResult } from '../../src/host/exec.ts';
import type { Outcome, ScenarioOutcome } from '../../src/types.ts';

/** Hides values that must never reach a reason or a log. */
export function redact(text: string): string {
  return text
    .replace(/#proof=[^\s"'&]+/g, '#proof=<hidden>')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '<token>')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '<token>');
}

/** The end of a command's output, for a reason; redacted before it is cut, so no part of a token is left. */
export function tail(r: Pick<ExecResult, 'stdout' | 'stderr'>, max = 600): string {
  const text = redact([r.stdout.trim(), r.stderr.trim()].filter(Boolean).join(' | '));
  return text.length > max ? '…' + text.slice(-max) : text;
}

export const message = (e: unknown): string => redact(e instanceof Error ? e.message : String(e));

/** Collects every mismatch so one run reports all of them. */
export class Check {
  readonly problems: string[] = [];

  /** Records `problem` (prefixed with the rule) when `ok` is false; returns `ok`. */
  that(ok: boolean, rule: string, problem: string): boolean {
    if (!ok) this.problems.push(`${rule}: ${redact(problem)}`);
    return ok;
  }

  fail(rule: string, problem: string): void {
    this.problems.push(`${rule}: ${redact(problem)}`);
  }

  /** Runs a part; a throw becomes a problem of that rule and the remaining parts still run. */
  async part(rule: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.fail(rule, message(error));
    }
  }

  outcome(summary: string): Outcome {
    if (this.problems.length) return { status: 'failed', reason: this.problems.join('; ') };
    return { status: 'passed', reason: summary };
  }
}

/**
 * `failed` with "precondition not reached": the scenario asserts nothing about the product.
 * `causedBy` names the scenario whose product in the same run this precondition needed, so the
 * gate lists this scenario in that scenario's request when that one failed too (Proposal R8.20).
 */
export function precondition(reason: string, causedBy?: string): ScenarioOutcome {
  const out: ScenarioOutcome = { status: 'failed', reason: `precondition not reached: ${redact(reason)}` };
  if (causedBy !== undefined) out.causedBy = causedBy;
  return out;
}

/**
 * A scenario's outcome from its rule problems and its not-reached entries, the checks whose
 * condition could not be created or read: problems only as `Check` gives them, entries only as a
 * precondition not reached, and both as `failed` with the problems first and the entries after,
 * without a rule id.
 */
export function outcomeOf(c: Check, notReached: string[], summary: string): Outcome {
  if (!notReached.length) return c.outcome(summary);
  if (!c.problems.length) return precondition(notReached.join('; '));
  return {
    status: 'failed',
    reason: `${c.problems.join('; ')}; precondition not reached: ${redact(notReached.join('; '))}`,
  };
}

/** `outcome` with the part this run did not exercise named at the end of its reason, without a rule verdict and without changing the status. */
export function withNote(outcome: Outcome, note: string | undefined): Outcome {
  return note === undefined ? outcome : { ...outcome, reason: `${outcome.reason}; note: ${note}` };
}
