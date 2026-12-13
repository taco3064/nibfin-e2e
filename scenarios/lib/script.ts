// The `nibfin-script` block of a fixture Issue: what the test-only `scripted` provider does in
// each agent role instead of calling an AI (Proposal R8.26). The format is nibfin-core's
// documented interface (src/stages/README.md, "Scripted provider"); the e2e side only writes it.

/** The agent roles a script can name. */
export type ScriptRole =
  | 'scope-investigation'
  | 'scope-plan'
  | 'shape-author'
  | 'shape-validator'
  | 'shape-choice'
  | 'deliver-writer'
  | 'deliver-acceptor'
  | 'pr-review'
  | 'repair';

/**
 * One role's entry: `delay` holds the role like a slow agent (whole seconds, 0–3600), `result`
 * is the role's `nibfin-result` JSON as the agent would write it, and `fail` makes the agent
 * call fail with that error code; only a usage limit takes a `reset`, a UTC time to the whole
 * second (the `fail` row of nibfin-core's src/stages/README.md). A role the script does not name
 * takes its default, which completes the Issue.
 */
export interface ScriptEntry {
  delay?: number;
  result?: Record<string, unknown>;
  fail?: { code: 'AGENT_RUN_FAILED' } | { code: 'AGENT_USAGE_LIMIT'; reset?: string };
}

export type Script = Partial<Record<ScriptRole, ScriptEntry>>;

/** The longest `delay` the script format accepts, in seconds. */
export const MAX_DELAY_S = 3600;

/**
 * The fenced `nibfin-script` block for an Issue body. A fixture JSON never holds a backtick,
 * so the fence cannot end early; a delay outside 0–3600 or a backtick throws before any Issue exists.
 */
export function scriptBlock(script: Script): string {
  for (const [role, entry] of Object.entries(script))
    if (entry.delay !== undefined && !(Number.isInteger(entry.delay) && entry.delay >= 0 && entry.delay <= MAX_DELAY_S))
      throw new Error(`nibfin-script: ${role} delay ${entry.delay} is not whole seconds from 0 to ${MAX_DELAY_S}`);
  const text = JSON.stringify(script, null, 2);
  if (text.includes('`')) throw new Error('nibfin-script: a fixture script cannot hold a backtick');
  return ['```nibfin-script', text, '```'].join('\n');
}

/** `body` followed by the script block, the one block the Issue holds. */
export function withScript(body: string, script: Script): string {
  return `${body.replace(/\s+$/, '')}\n\n${scriptBlock(script)}\n`;
}
