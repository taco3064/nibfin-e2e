// The colours the Dashboard draws, read in the page. The issue-closed-run scenario compares those of
// a stopped run with the colour the page's own "Run colors" list gives to "Failed" (Proposal R9.76),
// so no colour value or Dashboard attribute is fixed here.
import type { Locator, Page } from 'playwright-core';
import { reaches } from './support.ts';
import { inPage } from './visible-text.ts';
import type { ReadElement } from './visible-text.ts';

/** The computed style fields read of an element; the project has no DOM typings. */
interface ColourStyle {
  color: string;
  backgroundColor: string;
  fill: string;
  borderTopColor: string;
  borderTopWidth: string;
  borderTopStyle: string;
  borderBottomColor: string;
  borderBottomWidth: string;
  borderBottomStyle: string;
  borderLeftColor: string;
  borderLeftWidth: string;
  borderLeftStyle: string;
  borderRightColor: string;
  borderRightWidth: string;
  borderRightStyle: string;
}

/**
 * The colours `l`'s first element and its descendants draw: every background, every border with a
 * width, and, with `text`, the colour of each element that shows text or an icon; with `fill`, also
 * the fill of SVG shapes. Transparent colours and elements not shown are left out.
 */
function coloursOf(l: Locator, what: { text: boolean; fill: boolean }): Promise<string[]> {
  return l.first().evaluate(
    inPage((root, arg: { text: boolean; fill: boolean }, read) => {
      const win = globalThis as unknown as { getComputedStyle(e: ReadElement): ColourStyle };
      // Fully transparent: a zero alpha, as `rgba(…, 0)` or `… / 0)`. The last part of `rgb(…)` is blue.
      const clear = (c: string) => !c || c === 'none' || c === 'transparent' || /^rgba\(.*,\s*0\)$|\/\s*0%?\)$/.test(c);
      const r = root as ReadElement;
      const out: string[] = [];
      for (const e of [r, ...Array.from(r.querySelectorAll('*'))]) {
        if (!read.shown(e)) continue;
        const s = win.getComputedStyle(e);
        out.push(s.backgroundColor);
        for (const side of ['Top', 'Bottom', 'Left', 'Right'] as const)
          if (s[`border${side}Width`] !== '0px' && s[`border${side}Style`] !== 'none') out.push(s[`border${side}Color`]);
        const tag = e.nodeName.toLowerCase();
        if (arg.text && (read.ownText(e) || tag === 'svg')) out.push(s.color);
        if (arg.fill && ['path', 'rect', 'circle'].includes(tag)) out.push(s.fill);
      }
      return [...new Set(out.filter((c) => !clear(c)))];
    }),
    what,
  );
}

/** The text, background and border colours of a run's bar, row or light. */
export const drawnColours = (l: Locator) => coloursOf(l, { text: true, fill: false });

/**
 * The colour the "Run colors" list gives to "Failed": the colour of that entry's swatch, so its
 * background, border or fill and not the colour of its name. Empty when the page shows no such list
 * or entry, or its swatch has no colour. With `waitMs`, first waits up to that long for the entry,
 * which the Dashboard draws only once the runs are read.
 */
export async function failedColours(page: Page, waitMs = 0): Promise<string[]> {
  const entry = page
    .getByRole('list', { name: /^\s*run colou?rs\s*$/i })
    .first()
    .getByRole('listitem')
    .filter({ hasText: /\bfail(ed|ure)?\b|失敗/i });
  // Playwright reads a zero timeout as no bound, so no wait is made then.
  if (waitMs > 0) await reaches(entry.first(), 'attached', waitMs);
  return (await entry.count()) ? coloursOf(entry, { text: false, fill: true }) : [];
}
