import { deepEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { authorityCitations } from '../../src/gate/citations.ts';
import type { MapEntry } from '../../src/types.ts';

const entries: MapEntry[] = [
  'R1.1',
  'R1.15',
  'R1.16',
  'R2.12',
  'R2.16',
  'R3.31',
  'R3.46',
  'R4.1',
  'R4.60',
  'R6.36',
  'R14.1',
  'R14.3',
  'R14.25',
  'R14.26',
].map((id) => ({ id, platforms: ['linux'], scenarios: [] }));

/** Trimmed copy of the body of taco3064/nibfin-core#1101: the paragraph form. */
const PARAGRAPH_ISSUE = `## Outcome and ownership

Gap: token usage per Issue exists only as Nibfin's marked comment on each Issue (Proposal R6.36, written by \`src/stages/usage.ts\`).

Authority (approved, Owner 2026-12-13 Taipei): R14.25 (new: read-only token usage tools; sum the R6.36 usage comments, plus the delivered results of its closing comment (R3.31); only usage comments written by the Nibfin App bot (R4.60), only repositories the user can see where the App is installed (R14.1); nothing stored in the Worker (R2.12)), R14.26 (new: suggest only existing settings), R14.3 (edited: the tools cover token usage queries), R14.1, R6.36, R2.12, R1.15, R1.16.

Owning repository: nibfin-core (the Worker's MCP server, \`src/worker/\`).

## Boundaries and feasibility

- New module names must not reuse \`src/worker/usage*.ts\`, which are the R2.16 daily counts.

## Inputs

- Blocked by taco3064/nibfin-core#1099 (conflict edge; R3.46).
`;

/** Trimmed copy of the body of taco3064/nibfin-core#776: the heading form. */
const HEADING_ISSUE = `## Outcome

Each rule the Nibfin workflows carry exists once, in Core's tested TypeScript.

## Authority

- Proposal §1 (single delivery core; logs show the cause), §4 (\`pending\`: one comment,
  removing the label continues; events only wake an Issue, Core decides).
- Owner (2026-11-27): this duplication must be converged.

## Ownership and boundaries

- Owning repository: \`taco3064/nibfin-core\`. R14.1 is not cited as authority.
`;

test('the `Authority (…):` paragraph counts; ids elsewhere in the body do not', () => {
  const expected = {
    ids: ['R1.15', 'R1.16', 'R2.12', 'R3.31', 'R4.60', 'R6.36', 'R14.1', 'R14.3', 'R14.25', 'R14.26'],
    sections: [],
  };
  deepEqual(authorityCitations(PARAGRAPH_ISSUE, entries), expected);
  deepEqual(authorityCitations(PARAGRAPH_ISSUE.replaceAll('\n', '\r\n'), entries), expected);
});

test('the `## Authority` heading expands its sections', () => {
  const expected = { ids: ['R1.1', 'R1.15', 'R1.16', 'R4.1', 'R4.60'], sections: [1, 4] };
  deepEqual(authorityCitations(HEADING_ISSUE, entries), expected);
  deepEqual(authorityCitations(HEADING_ISSUE.replaceAll('\n', '\r\n'), entries), expected);
});

test('where the paragraph starts and ends', () => {
  const ids = (body: string) => authorityCitations(body, entries).ids;
  deepEqual(ids('Authority (approved): R14.1, R6.36.'), ['R6.36', 'R14.1']);
  deepEqual(ids('Authority: R1.1–R1.15'), ['R1.1', 'R1.15']);
  deepEqual(ids('Authority (approved):\nR1.1,\nR1.15\n \t\nR1.16'), ['R1.1', 'R1.15']);
  deepEqual(ids('Authority (approved): R1.1\n## Inputs\nR1.16'), ['R1.1']);
  deepEqual(ids('Authority (approved): R1.1\n\n## Authority\nR1.16'), ['R1.1', 'R1.16']);
});

test('other mentions of Authority are not citations', () => {
  const body = [
    'The Authority (approved): R1.1',
    '- Authority (approved): R1.15',
    '> Authority: R1.16',
    '  Authority: R2.12',
    'Authority of R2.16: none',
    '## Inputs',
    '- R3.31',
  ].join('\n');
  deepEqual(authorityCitations(body, entries), { ids: [], sections: [] });
});
