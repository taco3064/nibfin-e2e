// The one reader of the text the Dashboard and site scenarios see, read the way a user sees it.
// Every other file under scenarios/ reads text through it; the ESLint guard in eslint.config.js
// rejects raw `textContent`, `innerText`, `allTextContents` and `allInnerTexts` reads elsewhere.
import type { Locator } from 'playwright-core';

/** The minimal DOM node the reader walks; the project has no DOM typings. */
export interface ReadNode {
  /** 1 for an element, 3 for a text node. */
  nodeType: number;
  nodeName: string;
  /** A text node's characters. */
  data?: string;
  childNodes: ArrayLike<ReadNode>;
}

/** The minimal DOM element the reader reads. */
export interface ReadElement extends ReadNode {
  tagName: string;
  parentElement: ReadElement | null;
  getAttribute(n: string): string | null;
  getClientRects(): { length: number };
  closest(s: string): ReadElement | null;
  querySelectorAll(s: string): ArrayLike<ReadElement>;
}

/**
 * The reader's functions, built inside the page. It must stay self-contained: `inPage` sends its
 * source text into the page, so it cannot use imports or outer names.
 *
 * - `text(el)`: the text `el` shows. Its child nodes are read in document order: a text node adds
 *   its characters, unless its element's computed `visibility` is `hidden` or `collapse`; an
 *   element adds a space, its own reading, then a space, so text in separate elements (a name
 *   and the badges drawn right after it) never runs together, while adjacent text nodes of one
 *   element (a name drawn as `{owner}/{repo}`) stay joined. Scripts, styles, `noscript` and
 *   templates are skipped, as is every element whose computed `display` is `none` (the `hidden`
 *   attribute included); `el` reads as empty when it or an ancestor is such an element. An
 *   option or option group inside a select is judged by the select alone, so how the browser
 *   styles a closed select's options never matters. Whitespace is then collapsed and trimmed.
 * - `label(el)`: `el`'s aria-label when that is non-empty, otherwise `text(el)`.
 * - `shown(el)`: whether `el` takes up space on the page and its computed `visibility` is `visible`.
 * - `ownText(el)`: whether `el` holds a text node of its own that is not only whitespace.
 */
export function pageReader() {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const win = globalThis as unknown as { getComputedStyle(e: ReadElement): { display: string; visibility: string } };
  const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  /** The element whose style decides `el`'s: the select around an option or option group, else `el`. */
  const judged = (el: ReadElement): ReadElement => {
    const tag = el.nodeName.toUpperCase();
    return (tag === 'OPTION' || tag === 'OPTGROUP') ? (el.closest('select') ?? el) : el;
  };
  const omitted = (el: ReadElement) =>
    SKIP.has(el.nodeName.toUpperCase()) || win.getComputedStyle(judged(el)).display === 'none';
  const unseen = (el: ReadElement) => {
    const v = win.getComputedStyle(judged(el)).visibility;
    return v === 'hidden' || v === 'collapse';
  };
  const walk = (el: ReadElement, parts: string[]) => {
    const seen = !unseen(el);
    for (const c of Array.from(el.childNodes)) {
      if (c.nodeType === 3) {
        if (seen) parts.push(c.data ?? '');
      } else if (c.nodeType === 1 && !omitted(c as ReadElement)) {
        parts.push(' ');
        walk(c as ReadElement, parts);
        parts.push(' ');
      }
    }
  };
  const text = (el: ReadElement): string => {
    for (let a: ReadElement | null = el; a; a = a.parentElement) if (omitted(a)) return '';
    const parts: string[] = [];
    walk(el, parts);
    return norm(parts.join(''));
  };
  return {
    text,
    label: (el: ReadElement): string => norm(el.getAttribute('aria-label')) || text(el),
    shown: (el: ReadElement): boolean =>
      el.getClientRects().length > 0 && win.getComputedStyle(el).visibility === 'visible',
    ownText: (el: ReadElement): boolean =>
      Array.from(el.childNodes).some((n) => n.nodeType === 3 && norm(n.data) !== ''),
  };
}

/** The reader as the page sees it (see `pageReader`). */
export type PageReader = ReturnType<typeof pageReader>;

/** `pageReader`'s source text, which Node keeps valid JavaScript by blanking out the type syntax. */
const READER_SOURCE = pageReader.toString();

/**
 * A page function for `evaluate`, `evaluateAll` or `evaluateHandle` that calls `fn` with the
 * reader as its third argument. Playwright sends a page function as its source text, so the
 * returned function is built from the reader's source and `fn`'s source; `fn` must be
 * self-contained like any other page function. Only these two fixed sources are composed, never
 * page content or test input, and nothing has to be installed in the page or context first.
 */
export function inPage<T, A, R>(fn: (target: T, arg: A, read: PageReader) => R): (target: T, arg: A) => R {
  const source = `return function (target, arg) { return (${fn.toString()})(target, arg, (${READER_SOURCE})()); };`;
  return (Function(source) as () => (target: T, arg: A) => R)();
}

const readOne = inPage((el, _arg: unknown, read) => read.text(el as ReadElement));
const readAll = inPage((els, _arg: unknown, read) => (els as ReadElement[]).map((el) => read.text(el)));

/** The text the first element of `l` shows (see `pageReader`), waiting for it like `Locator.evaluate`. */
export function visibleText(l: Locator): Promise<string> {
  return l.first().evaluate(readOne);
}

/** The text each element of `l` shows (see `pageReader`), without waiting, like `allInnerTexts`. */
export function visibleTexts(l: Locator): Promise<string[]> {
  return l.evaluateAll(readAll);
}
