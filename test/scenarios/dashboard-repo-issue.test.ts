// The repo view's read of fixture A's own Issue element (Proposal R9.2): what had to be opened
// to draw it is noted, and a missing element names what the view showed instead (R1.14).
import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { repoIssueRead } from '../../scenarios/dashboard/checks.ts';
import type { RepoIssueOpening, RepoShown } from '../../scenarios/dashboard/checks.ts';

const issue = { number: 1230, title: '[e2e #298] Dashboard fixture A' };
const base = { repo: 'o/sandbox', issue, waitMs: 10_000 };
const opening = (o: Partial<RepoIssueOpening> = {}): RepoIssueOpening => ({
  drawn: true,
  collapsed: false,
  opened: 'not tried',
  groupsOpened: 0,
  ...o,
});
const shown: RepoShown = {
  links: 2,
  linkTexts: ['#1231 Dashboard fixture B', '#1232 Dashboard fixture C'],
  headings: ['Dependency graph'],
  collapsed: ['Paused · 3 Issues'],
  status: ['Reading open Issues…'],
  elements: 0,
};

test('an element drawn at once is found with nothing noted', () => {
  deepEqual(repoIssueRead({ ...base, opening: opening(), found: true }), { found: true });
});

test('an element drawn only after its groups opened notes how many', () => {
  const r = repoIssueRead({ ...base, opening: opening({ drawn: true, groupsOpened: 2 }), found: true });
  ok(r.found);
  equal(r.note, 'R9.2 repo view: #1230 ([e2e #298] Dashboard fixture A): opened 2 Issue group(s)');
});

test('a collapsed compact row that was opened is noted', () => {
  const r = repoIssueRead({ ...base, opening: opening({ collapsed: true, opened: 'opened' }), found: true });
  ok(r.found);
  equal(r.note, 'R9.2 repo view: #1230 ([e2e #298] Dashboard fixture A): opened its collapsed row');
});

test('a missing element fails with the view state named', () => {
  const r = repoIssueRead({
    ...base,
    opening: opening({ drawn: false, groupsOpened: 1 }),
    found: false,
    open: 'o/sandbox',
    node: { drawn: true, text: `#1230 ${issue.title}  Shape ${'x'.repeat(400)}` },
    shown,
  });
  ok(!r.found);
  equal(r.expected, 'o/sandbox#1230 ([e2e #298] Dashboard fixture A) in the repo view');
  const d = r.detail;
  ok(d.startsWith('not listed within 10 s; '), d);
  ok(d.includes('the view shows o/sandbox as the open repository'), d);
  ok(d.includes('its graph node is drawn: "#1230 [e2e #298] Dashboard fixture A Shape x'), d);
  ok(!d.includes('x'.repeat(200)), 'the node text is clipped');
  ok(d.includes('the view holds 0 Issue element(s)'), d);
  ok(d.includes('the view shows 2 Issue link(s) of o/sandbox'), d);
  ok(d.includes('#1231 Dashboard fixture B'), d);
  ok(d.includes('sections: '), d);
  ok(d.includes('Dependency graph'), d);
  ok(d.includes('collapsed: '), d);
  ok(d.includes('Paused · 3 Issues'), d);
  ok(d.includes('opened 1 Issue group(s)'), d);
  ok(d.includes('no element to open a row in'), d);
  ok(d.includes('status: '), d);
  ok(d.includes('Reading open Issues…'), d);
});

test('a missing element whose graph node is not drawn says so, and an unread count is named', () => {
  const r = repoIssueRead({
    ...base,
    opening: opening({ drawn: false }),
    found: false,
    node: { drawn: false, text: '' },
    shown: { ...shown, elements: undefined, status: [] },
  });
  ok(!r.found);
  ok(r.detail.includes('no open repository could be read'), r.detail);
  ok(r.detail.includes('no graph node with #1230 or its title is drawn'), r.detail);
  ok(r.detail.includes('the number of Issue elements could not be read'), r.detail);
  ok(r.detail.includes('no status or alert text'), r.detail);
});

test('an unreadable page is named as unreadable, with the opening facts only', () => {
  const r = repoIssueRead({ ...base, opening: opening({ drawn: false, groupsOpened: 3 }), found: false });
  deepEqual(r, {
    found: false,
    expected: 'o/sandbox#1230 ([e2e #298] Dashboard fixture A) in the repo view',
    detail: 'not listed within 10 s; the repo view could not be read; opened 3 Issue group(s); no element to open a row in',
  });
});
