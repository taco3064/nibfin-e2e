// Which Issues the person view holds (Proposal R9.14): the open ones assigned to the user that carry
// `scope` or `request`. The Dashboard scenarios and the MCP status scenario share this definition.

const PERSON_LABELS = ['scope', 'request'];

/** Whether an Issue's labels put it in the person view; label names match in any case. */
export const inPersonView = (labels: readonly string[]): boolean =>
  labels.some((l) => PERSON_LABELS.includes(l.toLowerCase()));

/** GitHub's issue search for `login`'s person view; the comma matches either label. */
export const personSearch = (login: string): string =>
  `is:issue is:open label:${PERSON_LABELS.join(',')} assignee:${login}`;
