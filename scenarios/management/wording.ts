import type { Scenario } from '../../src/types.ts';
import { Check } from '../lib/check.ts';
import { allHelp, parseHelp } from '../lib/gh.ts';
import { nibfinFacts } from '../lib/github.ts';

/** Proposal R5.19: the user-facing terms are station and concurrent jobs, never Pool, Runner or slot (工作槽). */
const FORBIDDEN = /\b(?:pools?|runners?|slots?)\b|工作槽/i;

/**
 * The lines of `text` that say Pool, Runner, slot or 工作槽 as a word, trimmed. Identifiers such as
 * `verificationSlots` are not words, and neither is a word inside a filesystem path segment (joined
 * to a `/` or `\` separator, such as the `runner` in `/home/runner/x`): that is a machine-specific
 * path, not the product's vocabulary. The rest of a line that has a path is still checked.
 */
export function forbiddenLines(text: string): string[] {
  const global = new RegExp(FORBIDDEN.source, 'gi');
  return text
    .split(/\r?\n/)
    .filter((l) => [...l.matchAll(global)].some((m) => !inPathSegment(l, m.index, m[0].length)))
    .map((l) => l.trim().slice(0, 120));
}

/** Whether the match at `start` lies in a whitespace-free segment that touches a `/` or `\` separator. */
function inPathSegment(line: string, start: number, length: number): boolean {
  const isBreak = (c: string) => /[\s/\\]/.test(c);
  let from = start;
  while (from > 0 && !isBreak(line.charAt(from - 1))) from--;
  let to = start + length;
  while (to < line.length && !isBreak(line.charAt(to))) to++;
  return (from > 0 && /[/\\]/.test(line.charAt(from - 1))) || (to < line.length && /[/\\]/.test(line.charAt(to)));
}

const STATION_COMMANDS = ['add', 'code', 'list', 'remove', 'revoke'];
const ADD_FLAGS = ['jobs', 'memory', 'dedicated', 'verification-jobs', 'code'];

/**
 * Proposal R5.103: the command tree has `station` and neither `runner` nor `host`; `station` has
 * exactly add, remove, code, list and revoke; `station add` and `station remove` have the flags
 * the rule names. `help` is every command's `--help` text by path.
 */
export function commandTreeProblems(help: Map<string, string>): string[] {
  const problems: string[] = [];
  const names = (path: string) => {
    const text = help.get(path);
    return text === undefined ? undefined : parseHelp(text);
  };
  const root = names('');
  if (!root) return ['the root --help was not read'];
  if (!root.commands.includes('station')) problems.push(`the root lists ${root.commands.join(', ') || 'no command'}, expected station`);
  for (const old of ['runner', 'host'])
    if (root.commands.includes(old)) problems.push(`the root still lists the ${old} command; Proposal R5.103 has none`);
  const station = names('station');
  if (station) {
    const have = [...station.commands].sort();
    const missing = STATION_COMMANDS.filter((x) => !have.includes(x));
    const extra = have.filter((x) => !STATION_COMMANDS.includes(x));
    if (missing.length || extra.length)
      problems.push(`station lists ${have.join(', ') || 'no command'}; ${missing.length ? `missing ${missing.join(', ')}` : ''}${missing.length && extra.length ? '; ' : ''}${extra.length ? `unexpected ${extra.join(', ')}` : ''}`);
  } else if (root.commands.includes('station')) problems.push('the --help of station was not read');
  for (const [path, want] of [
    ['station add', ADD_FLAGS],
    ['station remove', ['delete-login']],
  ] as const) {
    const h = names(path);
    if (!h) {
      if (station?.commands.includes(path.split(' ')[1] as string)) problems.push(`the --help of ${path} was not read`);
      continue;
    }
    const flags = h.flags.map((f) => f.name);
    const missing = want.filter((f) => !flags.includes(f));
    if (missing.length) problems.push(`${path} --help lacks ${missing.map((f) => `--${f}`).join(', ')}; it has ${flags.map((f) => `--${f}`).join(', ') || 'no flag'}`);
  }
  return problems;
}

export const wording: Scenario = {
  id: 'wording',
  rules: ['R5.19', 'R5.103'],
  platforms: ['linux'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const help = await allHelp((args) => ctx.ghNibfin(args));
    for (const [path, text] of help) {
      const hits = forbiddenLines(text);
      c.that(
        !hits.length,
        'R5.19',
        `gh nibfin ${path ? path + ' ' : ''}--help says Pool, Runner or slot: ${hits.slice(0, 3).join(' | ')}`,
      );
    }
    for (const cmd of nibfinFacts(ctx).commands) {
      const hits = forbiddenLines(cmd.stdout + '\n' + cmd.stderr);
      c.that(
        !hits.length,
        'R5.19',
        `the output of gh nibfin ${cmd.args.join(' ')} says Pool, Runner or slot: ${hits.slice(0, 3).join(' | ')}`,
      );
    }
    const status = await ctx.ghNibfin(['status']);
    c.that(status.code === 0, 'R5.19', `gh nibfin status exited ${status.code}`);
    const shown = forbiddenLines(status.stdout + '\n' + status.stderr);
    c.that(!shown.length, 'R5.19', `the output of gh nibfin status says Pool, Runner or slot: ${shown.slice(0, 3).join(' | ')}`);
    for (const p of commandTreeProblems(help)) c.fail('R5.103', p);
    return c.outcome(
      `no Pool, Runner, slot or 工作槽 in the help of ${help.size} commands, in the output of station add and init or in status; the command tree has station (add, remove, code, list, revoke) and no runner or host`,
    );
  },
};
