import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  buttonNamesFromAriaSnapshot,
  buttonsFromAriaSnapshot,
  issuesNotDrawnMessage,
  noToggleMessage,
  statusSnippets,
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
