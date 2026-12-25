// The two numbers of the Person view's Needs you tile: the Issues waiting for the person and the
// paused ones, each Issue in at most one of them (Proposal R9.1, R9.52). No network, no browser.
import { COUNT, quote } from './checks.ts';

/** The listed Issues by the number of the tile they belong to; the rest have neither label. */
export interface NeedsSplit<T> {
  waiting: T[];
  paused: T[];
  /** `pending` Issues without `pause` that Nibfin is repairing: counted in neither number. */
  repairing: T[];
}

/** What `readAutoShown` read of one Issue the page shows as being repaired by Nibfin. */
export interface ShownRepairing<T> {
  issue: T;
  problem?: string | undefined;
}

/**
 * Splits the listed Issues as the tile counts them. A `pending` Issue is being repaired when it
 * is shown so and either may be (no `problem`) or has `pause`, which makes it count as paused.
 * Every other `pending` Issue waits for the person, one with `pause` included. With no states
 * read, `shown` is empty and every `pending` Issue waits.
 */
export function needsSplit<T extends { html_url: string; labels: string[] }>(
  listed: T[],
  shown: ShownRepairing<T>[],
): NeedsSplit<T> {
  const repaired = new Set(
    shown.filter((s) => !s.problem || s.issue.labels.includes('pause')).map((s) => s.issue.html_url),
  );
  const waiting = listed.filter((i) => i.labels.includes('pending') && !repaired.has(i.html_url));
  const paused = listed.filter((i) => i.labels.includes('pause') && !waiting.includes(i));
  const repairing = listed.filter(
    (i) => i.labels.includes('pending') && !waiting.includes(i) && !paused.includes(i),
  );
  return { waiting, paused, repairing };
}

/**
 * The standalone count directly before a word or phrase, with only whitespace between them. A
 * number after the word is never taken: in "2 waiting for you 3 paused" the 3 belongs to
 * "paused", although it is as near to "waiting for you" as the 2.
 */
export function countBefore(text: string, word: string): number | undefined {
  const words = word.replaceAll(' ', '\\s+');
  const found = new RegExp(`(${COUNT.source})\\s+${words}(?![\\p{L}\\d_])`, 'iu').exec(text);
  return found ? Number(found[1]) : undefined;
}

/** Names each of the tile's two numbers that is missing or wrong; empty when both agree. */
export function needsProblems(text: string, expected: { waiting: unknown[]; paused: unknown[] }): string[] {
  const numbers = [
    ['waiting for you', expected.waiting.length],
    ['paused', expected.paused.length],
  ] as const;
  return numbers.flatMap(([word, want]) => {
    const got = countBefore(text, word);
    if (got === want) return [];
    const seen = got === undefined ? 'no number' : String(got);
    return [`${seen} directly before ${quote(word)}, expected ${want}`];
  });
}
