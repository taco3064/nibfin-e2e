import { parseRuleId } from '../coverage.ts';
import type { MapEntry, RuleId } from '../types.ts';

const ID = 'R(?:0|[1-9]\\d*)\\.[1-9]\\d*';
const SHAPE_LINE = new RegExp(`^Proposal rules: (none|${ID}(?:, ${ID})*)$`);
const PREFIX = 'Proposal rules:';

export type ShapeLine =
  | { state: 'line'; ids: RuleId[] }
  | { state: 'none' }
  | { state: 'missing-line' }
  | { state: 'malformed-line'; text: string };

/**
 * Reads the one `Proposal rules:` line, written from the first column, of an approved Shape or
 * of a `scope` Issue body; both use the same format (Proposal R3.74).
 */
export function parseShapeLine(body: string): ShapeLine {
  const lines = body
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.startsWith(PREFIX));
  if (lines.length === 0) return { state: 'missing-line' };
  if (lines.length > 1) return { state: 'malformed-line', text: lines.join('\n') };
  const line = lines[0] as string;
  const m = SHAPE_LINE.exec(line);
  if (!m) return { state: 'malformed-line', text: line };
  if (m[1] === 'none') return { state: 'none' };
  return { state: 'line', ids: [...new Set(line.slice(PREFIX.length + 1).split(', '))] };
}

const HEADING = /^## Authority\s*$/;
/** `Authority:` or `Authority (<note>):` from the first column. */
const LEAD_IN = /^Authority(?: \([^)]*\))?:/;

/**
 * The text in which an Issue body names its authority, from both body forms: the lines under
 * a `## Authority` heading, up to the next `## ` heading or the end; and a paragraph starting
 * `Authority (…):`, after that colon up to the next blank line, `## ` heading or the end.
 * Every match of either form is joined; undefined when the body has neither.
 */
export function authorityText(body: string): string | undefined {
  const lines = body.split('\n').map((l) => l.replace(/\r$/, ''));
  const parts: string[] = [];
  /** The lines from `from` up to the first one that ends the block. */
  const until = (from: number, ends: (line: string) => boolean) => {
    const rest = lines.slice(from);
    const end = rest.findIndex(ends);
    return end < 0 ? rest : rest.slice(0, end);
  };
  lines.forEach((line, i) => {
    if (HEADING.test(line)) {
      parts.push(...until(i + 1, (l) => l.startsWith('## ')));
      return;
    }
    const lead = LEAD_IN.exec(line);
    if (lead) parts.push(line.slice(lead[0].length), ...until(i + 1, (l) => l.trim() === '' || l.startsWith('## ')));
  });
  return parts.length ? parts.join('\n') : undefined;
}

const CITATION = /(?<![A-Za-z0-9])R(\d+)\.(\d+)(?:\s*[–-]\s*R(\d+)\.(\d+))?|§\s?(\d+)(?:\s*[–-]\s*§\s?(\d+))?/g;

export interface Citations {
  /** Cited rule ids in map order, then cited ids the map does not hold, in citation order. */
  ids: RuleId[];
  /** Cited section numbers (`§`), in citation order. */
  sections: number[];
}

/**
 * Collects the rules an Issue cites as its authority (`authorityText`): `R<s>.<n>` ids, ranges
 * `R<s>.<a>–R<s>.<b>` (expanded to the map ids of that section with a ≤ n ≤ b), and
 * `§<n>` or `§<a>–§<b>` (expanded to every map id in those sections).
 */
export function authorityCitations(body: string, entries: MapEntry[]): Citations {
  const text = authorityText(body) ?? '';
  const ids = new Set<string>();
  const sections: number[] = [];
  const inMap = (pred: (p: { section: number; n: number }) => boolean) => {
    for (const e of entries) {
      const p = parseRuleId(e.id);
      if (p && pred(p)) ids.add(e.id);
    }
  };
  for (const m of text.matchAll(CITATION)) {
    if (m[1] !== undefined) {
      const from = `R${m[1]}.${m[2]}`;
      const a = parseRuleId(from);
      if (!a) continue;
      if (m[3] === undefined) {
        ids.add(from);
        continue;
      }
      const to = `R${m[3]}.${m[4]}`;
      const b = parseRuleId(to);
      if (b && b.section === a.section && b.n >= a.n) {
        inMap((p) => p.section === a.section && p.n >= a.n && p.n <= b.n);
      } else {
        ids.add(from);
        if (b) ids.add(to);
      }
    } else {
      const a = Number(m[5]);
      const b = m[6] === undefined ? a : Number(m[6]);
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      for (let s = lo; s <= hi; s++) if (!sections.includes(s)) sections.push(s);
      inMap((p) => p.section >= lo && p.section <= hi);
    }
  }
  const known = entries.filter((e) => ids.has(e.id)).map((e) => e.id);
  const knownSet = new Set(known);
  return { ids: [...known, ...[...ids].filter((id) => !knownSet.has(id))], sections };
}
