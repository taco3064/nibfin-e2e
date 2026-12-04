/** What the scenarios read from a workflow file, by line; no YAML parser. */
export interface WorkflowRead {
  /** Top-level `name:`, unquoted or read as a block scalar; undefined when absent. */
  name?: string;
  /** Top-level `run-name:`, unquoted or read as a block scalar; undefined when absent. */
  runName?: string;
  /** Every `uses:` value. */
  uses: string[];
  /** Every `ghcr.io/taco3064/nibfin…` reference. */
  images: string[];
  /** Every `runs-on:` value, with the lines of a block list or mapping below it joined in. */
  runsOn: string[];
}

const unquote = (v: string) => {
  const t = v.trim();
  return /^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t;
};

const indent = (l: string) => l.length - l.trimStart().length;

const BLOCK_HEADER = /^([|>])(?:([1-9])([-+])?|([-+])([1-9])?)?\s*(?:#.*)?$/;

/**
 * Reads the block scalar (`|` or `>`, with an optional chomping indicator and indentation
 * digit) whose header ends line `at`: the following lines that are blank or indented, up
 * to the next non-blank line at column 0. A folded block joins adjacent lines with a
 * space and turns a blank line into a newline; clip keeps one final newline.
 */
function blockScalar(header: string, lines: string[], at: number): string | undefined {
  const h = BLOCK_HEADER.exec(header);
  if (!h) return undefined;
  const folded = h[1] === '>';
  const digit = h[2] ?? h[5];
  const chomp = h[3] ?? h[4] ?? '';
  const raw: string[] = [];
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j] as string;
    if (l.trim() !== '' && indent(l) === 0) break;
    raw.push(l);
  }
  const first = raw.find((l) => l.trim() !== '');
  const n = digit ? Number(digit) : first ? indent(first) : 0;
  const body = raw.map((l) => (l.trim() === '' ? '' : l.slice(n)));
  let trailing = 0;
  while (body.length && body[body.length - 1] === '') {
    body.pop();
    trailing++;
  }
  let text = '';
  body.forEach((l, k) => {
    if (k === 0) text = l;
    else if (!folded) text += '\n' + l;
    else if (l === '') text += '\n';
    else text += (body[k - 1] === '' ? '' : ' ') + l;
  });
  if (chomp === '+') return (body.length ? text + '\n' : '') + '\n'.repeat(trailing);
  return chomp === '-' || !body.length ? text : text + '\n';
}

/** A top-level scalar key's value: a block scalar when its header says so, else unquoted. */
const scalar = (value: string, lines: string[], at: number) => blockScalar(value, lines, at) ?? unquote(value);

export function readWorkflow(text: string): WorkflowRead {
  const lines = text.split(/\r?\n/);
  const out: WorkflowRead = { uses: [], images: [], runsOn: [] };
  lines.forEach((line, i) => {
    let m: RegExpExecArray | null;
    if ((m = /^name:\s*(.*?)\s*$/.exec(line))) out.name ??= scalar(m[1] as string, lines, i);
    if ((m = /^run-name:\s*(.*?)\s*$/.exec(line))) out.runName ??= scalar(m[1] as string, lines, i);
    if ((m = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line))) out.uses.push(unquote(m[1] as string));
    if ((m = /^(\s*)(?:-\s+)?runs-on:\s*(.*?)\s*$/.exec(line))) {
      const base = indent(line);
      const parts = [m[2] as string];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] as string;
        if (next.trim() === '' || next.trim().startsWith('#')) continue;
        if (indent(next) <= base) break;
        parts.push(next.trim());
      }
      out.runsOn.push(parts.filter(Boolean).join(' '));
    }
  });
  for (const m of text.matchAll(/ghcr\.io\/taco3064\/nibfin[^\s"'`]*/g)) out.images.push(m[0]);
  return out;
}

/**
 * Replaces each exact `ghcr.io/taco3064/nibfin@<from>` reference with `@<to>` and nothing
 * else (Proposal R5.55: the workflow before an upgrade differs only by its image).
 */
export function repin(text: string, from: string, to: string): { text: string; count: number } {
  const ref = `ghcr.io/taco3064/nibfin@${from}`;
  const parts = text.split(ref);
  return { text: parts.join(`ghcr.io/taco3064/nibfin@${to}`), count: parts.length - 1 };
}
