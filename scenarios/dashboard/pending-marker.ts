// The `pending` marker of an Issue's element in the person view (Proposal R9.2, R9.52): a badge
// reading "Pending", or one naming a repair state, drawn apart from the reason sentence.
import type { Locator } from 'playwright-core';
import { check, quote } from './checks.ts';
import type { FixtureKey } from './checks.ts';
import { inPage } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

/**
 * The whole texts that mark an Issue as `pending`: the plain badge, and the three repair states a
 * badge names instead once the state is known. No rule fixes the wording, so a reworded badge is
 * updated here.
 */
const MARKER_TEXTS = [
  'Pending',
  'Repairing',
  'Waiting for your choice',
  'Needs your action',
  '自動排除中',
  '等你選擇',
  '需要你處理',
];

/**
 * Whether one of the text pieces is a marker, compared whole and without case. A sentence that
 * only contains a marker's words is not one, so a reason's wording never decides the result.
 */
export function showsPendingMarker(pieces: string[]): boolean {
  const markers = new Set(MARKER_TEXTS.map((t) => t.toLowerCase()));
  return pieces.some((p) => markers.has(p.trim().toLowerCase()));
}

/**
 * Fails unless the element of a fixture labelled `pending` shows its marker. A link's text (the
 * Issue's title, a comment link) never counts as one. The failure quotes what the element showed.
 */
export async function checkPendingMarker(el: Locator, key: FixtureKey): Promise<void> {
  // One read, so the quoted text is what was judged.
  const { text, pieces } = await el.first().evaluate(
    inPage((root, _a: unknown, read) => {
      const r = root as ReadElement;
      return {
        text: read.text(r),
        pieces: [r, ...Array.from(r.querySelectorAll('*'))]
          .filter((e) => read.shown(e) && read.ownText(e) && !e.closest('a'))
          .map((e) => read.text(e)),
      };
    }),
  );
  check(
    showsPendingMarker(pieces),
    'R9.2',
    `a pending marker on fixture ${key}`,
    // A long limit keeps the marker's line and reason in the quote, after the title and track.
    () => `none; element text: ${quote(text, 500)}`,
  );
}
