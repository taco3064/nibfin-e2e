import { deepEqual, doesNotMatch, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  buttonNamesFromAriaSnapshot,
  buttonsFromAriaSnapshot,
  issuesNotDrawnMessage,
  noToggleMessage,
  statusSnippets,
  viewStatus,
} from '../../scenarios/dashboard/checks.ts';

const SNAPSHOT = [
  '- listitem:',
  '  - link "Fix the thing"',
  '  - button "Pause" [disabled]',
  '  - button "Resume" [pressed] [disabled]',
  '  - button "Open"',
  '  - button [disabled]',
  '  - button "Disabled-looking name"',
].join('\n');

test('buttons are read with their name and whether the snapshot marks them disabled', () => {
  deepEqual(buttonsFromAriaSnapshot(SNAPSHOT), [
    { name: 'Pause', disabled: true },
    { name: 'Resume', disabled: true },
    { name: 'Open', disabled: false },
    { name: '(unnamed)', disabled: true },
    { name: 'Disabled-looking name', disabled: false },
  ]);
  deepEqual(buttonNamesFromAriaSnapshot(SNAPSHOT), ['Pause', 'Resume', 'Open', '(unnamed)', 'Disabled-looking name']);
  deepEqual(buttonsFromAriaSnapshot(''), []);
});

test('status snippets quote loading and error wording, collapsed and capped', () => {
  const text = `Header\n\n  No data yet  ${'x'.repeat(200)} Could not load Issues: 404 ${'y'.repeat(100)} not found. Failed. Error. Unable.`;
  const s = statusSnippets(text);
  equal(s.length, 3);
  ok(s[0]?.includes('No data yet'), s[0]);
  ok(s.every((t) => t.length <= 80 && !/\s{2}/.test(t)), JSON.stringify(s));
  ok(s[1]?.includes('Could not'), s[1]);
  deepEqual(statusSnippets('Everything is fine'), []);
  equal(statusSnippets('error error error error error', 5).length, 1);
});

test('the not-drawn failure names the titles, the wait, the view state and the status text', () => {
  const titles = Array.from({ length: 17 }, (_, i) => `Issue ${i + 1}`);
  const m = issuesNotDrawnMessage(
    { repo: 'octocat/git-consortium', titles },
    60_000,
    { open: 'octocat/git-consortium', notInNibfin: 'not in Nibfin' },
    ['Loading Issues…'],
  );
  ok(m.startsWith('R9.20: expected the repo view of octocat/git-consortium to draw its open Issues ("Issue 1"'), m);
  ok(m.includes('… and 2 more'), m);
  ok(m.includes('observed none drawn within 60 s'), m);
  ok(m.includes('the view shows octocat/git-consortium as the open repository'), m);
  ok(m.includes('marked as not using Nibfin ("not in Nibfin")'), m);
  ok(m.endsWith('loading or error text: "Loading Issues…"'), m);
  const none = issuesNotDrawnMessage({ repo: 'o/r', titles: ['A'] }, 60_000, {}, []);
  ok(none.includes('no open repository could be read, with no not-using-Nibfin marker'), none);
  ok(none.endsWith('no loading or error text'), none);
  ok(issuesNotDrawnMessage({ repo: 'o/r', titles: ['A'] }, 60_000, {}, undefined).endsWith('the page text could not be read'));
});

test('the no-control failure names each element read, its buttons and the unread count', () => {
  const m = noToggleMessage(
    { repo: 'o/r', titles: ['A', 'B', 'C', 'D'] },
    3,
    [
      { title: 'A', buttons: [{ name: 'Open', disabled: false }, { name: 'Exclude', disabled: true }] },
      { title: 'B', buttons: [] },
      { title: 'C', buttons: undefined },
    ],
    0,
  );
  ok(m.startsWith('R9.20: expected the repo view of o/r'), m);
  ok(m.includes('observed 3 of 4 Issues drawn, none with a pause or resume control'), m);
  ok(m.includes('"A": buttons "Open" (enabled), "Exclude" (disabled)'), m);
  ok(m.includes('"B": no buttons'), m);
  ok(m.includes('"C": buttons could not be read'), m);
  ok(m.endsWith('0 drawn element(s) left unread'), m);
  ok(noToggleMessage({ repo: 'o/r', titles: ['A'] }, 7, [], 2).endsWith('2 drawn element(s) left unread'));
});

// The repo view's toolbar count, run legend and section heading, as the failing run quoted them.
const LEGEND = 'Dependency graph · 0 shown as context Succeeded Failed Skipped or cancelled Running Issues without dependencies';

test('the graph legend and section headings are never read as loading or error text', () => {
  deepEqual(statusSnippets(LEGEND), []);
  deepEqual(statusSnippets('Not started · 35 Issues Last run failed Failed'), []);
  deepEqual(viewStatus([], LEGEND), []);
});

test('failure reports and loading labels are still read as status', () => {
  const refresh = statusSnippets(`${LEGEND} Refresh failed: E_X: the read timed out`);
  equal(refresh.length, 1);
  ok(refresh[0]?.includes('Refresh failed: E_X'), refresh[0]);
  ok(statusSnippets('The view failed to read blockers')[0]?.includes('failed to read'));
  const reading = statusSnippets(`${LEGEND} Reading open Issues… Reading blockers…`);
  equal(reading.length, 1);
  ok(reading[0]?.includes('Reading open Issues…'), JSON.stringify(reading));
});

test('view status puts role=status and role=alert texts first, without repeats', () => {
  deepEqual(viewStatus(undefined, undefined), undefined);
  deepEqual(viewStatus(['Reading octocat/git-consortium…'], undefined), ['Reading octocat/git-consortium…']);
  const s = viewStatus(['Refresh failed: E_X: timed out'], `${LEGEND} Refresh failed: E_X: timed out`);
  deepEqual(s, ['Refresh failed: E_X: timed out']);
  const long = viewStatus([`Open Issues could not be read: E_Y: ${'z'.repeat(200)}`], 'Loading Issues…');
  equal(long?.length, 2);
  ok(long?.every((t) => t.length <= 80), JSON.stringify(long));
  equal(long?.[1], 'Loading Issues…');
  equal(viewStatus(['a error', 'b error', 'c error', 'd error'], '')?.length, 3);
});

test('the not-drawn failure names the Issue links, sections and collapsed groups the view showed', () => {
  const m = issuesNotDrawnMessage(
    { repo: 'octocat/git-consortium', titles: ['A', 'B'] },
    60_000,
    { open: 'octocat/git-consortium', notInNibfin: 'Does not use Nibfin' },
    [],
    {
      shown: {
        links: 35,
        linkTexts: ['#1 First, stage Not started, No runs', '#2 Second', '#3 Third'],
        headings: ['Dependency graph', 'Issues without dependencies'],
        collapsed: ['Not started · 35 Issues'],
        status: [],
      },
      groupsOpened: 1,
    },
  );
  ok(m.includes('the view shows 35 Issue link(s) of octocat/git-consortium ("#1 First, stage Not started, No runs", "#2 Second", "#3 Third")'), m);
  ok(m.includes('sections: "Dependency graph", "Issues without dependencies"'), m);
  ok(m.includes('collapsed: "Not started · 35 Issues"'), m);
  ok(m.includes('opened 1 Issue group(s)'), m);
  ok(m.endsWith('no loading or error text'), m);
  doesNotMatch(m, /Succeeded|Skipped or cancelled/);

  const empty = issuesNotDrawnMessage({ repo: 'o/r', titles: ['A'] }, 60_000, {}, [], {
    shown: { links: 0, linkTexts: [], headings: [], collapsed: [], status: [] },
    groupsOpened: 0,
  });
  ok(empty.includes('the view shows no Issue links of o/r; no section headings; no collapsed disclosures; opened 0 Issue group(s)'), empty);
  const unread = issuesNotDrawnMessage({ repo: 'o/r', titles: ['A'] }, 60_000, {}, undefined, { shown: undefined, groupsOpened: 2 });
  ok(unread.includes("the view's Issue links, sections and disclosures could not be read; opened 2 Issue group(s)"), unread);
});

test('the no-control failure names how many Issue rows were opened', () => {
  ok(noToggleMessage({ repo: 'o/r', titles: ['A'] }, 1, [], 0, 3).endsWith('0 drawn element(s) left unread; opened 3 Issue row(s)'));
});
