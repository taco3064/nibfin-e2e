// Pure readings of Nibfin's state the Issue-fixture waits share: stages, GitHub's shapes, comment
// markers and per-rule checks. No I/O here.
import type { RuleId, ScenarioOutcome } from '../../src/types.ts';
import { failedRules } from './failed-rules.ts';
import { SHAPE_MARKER } from './marks.ts';

export const STAGES = ['route', 'scope', 'shape', 'deliver', 'review', 'finish', 'repair'] as const;
export type Stage = (typeof STAGES)[number];
/**
 * The agent stages an Issue's delivery goes through. `route` and `finish` run no agent (Proposal
 * R5.70). `repair` runs one but only follows a stage that failed, so it is no step forward and a
 * wait on a stage does not count it as a later one.
 */
export const AGENT_STAGES: readonly Stage[] = ['scope', 'shape', 'deliver', 'review'];

export interface Issue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  state_reason?: string | null;
  labels: { name: string }[];
  assignees: { login: string }[];
  created_at: string;
  closed_at: string | null;
  updated_at?: string;
  html_url: string;
  node_id: string;
  id: number;
  pull_request?: unknown;
}

export interface Pull {
  number: number;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  created_at: string;
  updated_at?: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  user: { login: string } | null;
  body: string | null;
  html_url: string;
}

export interface Comment {
  id: number;
  body?: string;
  created_at: string;
  updated_at: string;
  user: { login: string } | null;
  html_url: string;
}

export const time = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

const MARKER = /<!--\s*nibfin:([\w.:-]+)/;

/** The hidden marker key of a Nibfin comment (`<!-- nibfin:pending -->` gives `pending`). */
export const markerOf = (body: string | undefined) => (body ? MARKER.exec(body)?.[1] : undefined);

/** What a Nibfin comment says about the run that wrote it: its `Code:` line and its `Run:` line (a job id or a URL). */
export interface NibfinRun {
  code?: string;
  job?: string;
  url?: string;
}

/** The code and the run a Nibfin comment names (`Code: <CODE>`, `Run: job <id>` or `Run: <URL>`); only what is present. */
export function nibfinRunOf(text: string): NibfinRun {
  const code = /\bCode:\s*`?([A-Z][A-Z0-9_]*)`?/.exec(text)?.[1];
  const run = /\bRun:\s*(?:<?(https?:\/\/[^\s>)]+)|`?job\s+`?([0-9a-f-]{36})\b)/.exec(text);
  return { ...(code ? { code } : {}), ...(run?.[2] ? { job: run[2] } : {}), ...(run?.[1] ? { url: run[1] } : {}) };
}

/**
 * What a wait read from an Issue's comments, for a failure message (Proposal R1.14):
 * the count, then per comment its marker key (or `no marker`) and the start of its text
 * without hidden `<!-- … -->` markers, cut to about 80 characters. With `stamps`, each
 * comment also names its created and updated times and its URL, so two comments with
 * the same key can be told apart. Secrets are not handled here.
 */
export function describeComments(
  comments: (Pick<Comment, 'body'> & Partial<Pick<Comment, 'created_at' | 'updated_at' | 'html_url'>>)[],
  options: { stamps?: boolean } = {},
): string {
  const head = `read ${comments.length} comment${comments.length === 1 ? '' : 's'}`;
  if (!comments.length) return head;
  const each = comments.map((c, i) => {
    const text = (c.body ?? '')
      .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const start = text.length > 80 ? `${text.slice(0, 80).trimEnd()}…` : text;
    const marker = markerOf(c.body);
    const stamps = options.stamps ? ` (created ${c.created_at}, updated ${c.updated_at}, ${c.html_url})` : '';
    return `#${i + 1} ${marker ? `marker ${marker}` : 'no marker'}${stamps} "${start}"`;
  });
  return `${head}: ${each.join('; ')}`;
}

/** Collects per-rule problems; a scenario passes only when none was found. */
export class Checks {
  private readonly problems: string[] = [];
  /** Per problem, the rule it is a verdict on; undefined when it is none, so the gate files it (Proposal R8.20). */
  private readonly verdicts: (RuleId | undefined)[] = [];
  private readonly notes: string[] = [];

  check(rule: RuleId, ok: boolean, problem: string): boolean {
    if (!ok) this.fail(rule, problem);
    return ok;
  }

  /** Records problems from a list; passes when it is empty. */
  none(rule: RuleId, problems: string[]): boolean {
    for (const p of problems) this.fail(rule, p);
    return problems.length === 0;
  }

  fail(rule: RuleId, problem: string): void {
    this.problems.push(`${rule}: ${problem}`);
    this.verdicts.push(rule);
  }

  /** A rule whose triggering situation did not happen: reported failed, never passed. */
  notExercised(rule: RuleId, why: string): void {
    this.problems.push(`${rule}: not exercised: ${why}`);
    this.verdicts.push(undefined);
  }

  /**
   * A failing problem with the run itself, not with any rule (for example a wait whose window
   * went to the harness's own rate-limit waits): recorded as `run state: <problem>`, so the
   * scenario fails without a rule verdict for it.
   */
  runState(problem: string): void {
    this.problems.push(problem.startsWith('run state: ') ? problem : `run state: ${problem}`);
    this.verdicts.push(undefined);
  }

  note(text: string): void {
    this.notes.push(text);
  }

  get failed(): boolean {
    return this.problems.length > 0;
  }

  outcome(passed: string): ScenarioOutcome {
    const notes = this.notes.length ? ` (${this.notes.join('; ')})` : '';
    if (this.problems.length)
      return { status: 'failed', reason: this.problems.join('; ') + notes, ...failedRules(this.verdicts) };
    return { status: 'passed', reason: passed + notes };
  }
}

/**
 * Why an agent ran for a Job Core should have stopped before any agent, or undefined when nothing
 * shows it: the Issue got `shaped`, or holds a Shape comment (marker `<!-- nibfin:shape… -->`,
 * which also covers a blocked or wrong Shape). These signs hold on every provider, also on the
 * scripted one, whose Jobs print no CLI init event (Proposal R8.26).
 */
export function agentRan(labels: string[], comments: { body?: string | null }[]): string | undefined {
  const shape = comments.map((c) => markerOf(c.body ?? undefined)).find((m) => m !== undefined && SHAPE_MARKER.test(m));
  if (labels.includes('shaped')) return 'an agent ran: the Issue got shaped';
  if (shape !== undefined) return `an agent ran: the Issue has a Shape comment (marker ${shape})`;
  return undefined;
}
