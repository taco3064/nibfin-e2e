/** `text` without HTML comments; no `<!--` is left, also when a removal joins one or a comment never ends. */
export function withoutHtmlComments(text: string): string {
  let out = text;
  let previous: string;
  do {
    previous = out;
    out = out.replace(/<!--(?:[\s\S]*?-->)?/g, '');
  } while (out !== previous);
  return out;
}
