/** What `gh nibfin … --help` (cobra's layout) shows. */
export interface Help {
  /** Names under "Available Commands", without cobra's own `help` and `completion`. */
  commands: string[];
  /** Flags under "Flags" and "Global Flags", without `help`; `default` is the `(default …)` text unquoted. */
  flags: { name: string; default?: string }[];
}

const COBRA_BUILTIN = new Set(['help', 'completion']);

function section(text: string, title: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `${title}:`);
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === '' || !/^\s/.test(l)) break;
    out.push(l);
  }
  return out;
}

const unquote = (v: string) => (/^".*"$/.test(v) ? v.slice(1, -1) : v);

export function parseHelp(text: string): Help {
  const commands = section(text, 'Available Commands')
    .map((l) => l.trim().split(/\s+/)[0] as string)
    .filter((c) => c && !COBRA_BUILTIN.has(c));
  const flags: Help['flags'] = [];
  for (const l of [...section(text, 'Flags'), ...section(text, 'Global Flags')]) {
    const m = /^\s+(?:-\w,\s+)?--([\w-]+)/.exec(l);
    if (!m || m[1] === 'help') continue;
    const d = /\(default (.+)\)\s*$/.exec(l);
    flags.push(d ? { name: m[1] as string, default: unquote(d[1] as string) } : { name: m[1] as string });
  }
  return { commands, flags };
}

/**
 * The slots left per provider, as `runner remove` reads them back in its one line
 * `remaining: map[<provider>:<n> …]`, or why there is no such line to read, quoting what was printed.
 */
export function parseRemaining(stdout: string): { counts: Record<string, number> } | { error: string } {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('remaining:'));
  const quoted = lines.map((l) => `"${l.slice(0, 200)}"`).join(', ');
  if (!lines.length) return { error: `no remaining: line in the output "${stdout.trim().slice(-200)}"` };
  if (lines.length > 1) return { error: `${lines.length} remaining: lines: ${quoted}` };
  const malformed = { error: `the malformed line ${quoted}` };
  const body = /^remaining:\s*map\[([^\]]*)\]$/.exec(lines[0] as string)?.[1];
  if (body === undefined) return malformed;
  const counts = new Map<string, number>();
  for (const item of body.split(/\s+/).filter(Boolean)) {
    const m = /^([a-z][a-z0-9-]*):(\d+)$/.exec(item);
    if (!m || counts.has(m[1] as string)) return malformed;
    counts.set(m[1] as string, Number(m[2]));
  }
  return { counts: Object.fromEntries(counts) };
}

/** Whether a workflow run's title has the Nibfin prefix and the Issue number as a whole number (Proposal R5.5). */
export function isNibfinRunFor(title: string, issue: number): boolean {
  return title.startsWith('Nibfin') && new RegExp(`(?<!\\d)${issue}(?!\\d)`).test(title);
}

/** Every command's `--help`, from the root down, keyed by its path (`""` for the root, `runner add`, …). */
export async function allHelp(
  run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const visit = async (path: string[]) => {
    const r = await run([...path, '--help']);
    if (r.code !== 0) throw new Error(`gh nibfin ${[...path, '--help'].join(' ')} exited ${r.code}`);
    out.set(path.join(' '), r.stdout + r.stderr);
    for (const sub of parseHelp(r.stdout).commands) await visit([...path, sub]);
  };
  await visit([]);
  return out;
}

/** Runnable commands: those whose help lists no subcommands. */
export function leafCommands(help: Map<string, string>): string[] {
  return [...help].filter(([path, text]) => path !== '' && parseHelp(text).commands.length === 0).map(([path]) => path);
}
