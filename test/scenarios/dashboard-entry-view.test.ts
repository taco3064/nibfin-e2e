// dashboard-operations' entry-view checks (Proposal R9.18) judge the view the Dashboard settles
// on, and a failure names the views seen, the view at the deadline, the guide steps, nibfin-host's status and the
// page text (Proposal R1.14).
import { equal, match, doesNotMatch } from 'node:assert/strict';
import { test } from 'node:test';
import { describeEntryView, entryViewSettled } from '../../scenarios/dashboard/support.ts';
import type { EntryViewSample, View } from '../../scenarios/dashboard/support.ts';

const seq = (...views: (View | null | undefined)[]): EntryViewSample[] =>
  views.map((view, i) => ({ at: 300 + i * 500, view }));

test('the entry view is settled once two consecutive reads mark the expected view', () => {
  equal(entryViewSettled(seq('person', 'station', 'station'), 'station'), true);
  equal(entryViewSettled(seq('person', 'station'), 'station'), false);
  equal(entryViewSettled(seq('station', 'person'), 'station'), false);
  equal(entryViewSettled([], 'station'), false);
  equal(entryViewSettled(seq('station'), 'station'), false);
  equal(entryViewSettled(seq(null, null), 'station'), false);
  equal(entryViewSettled(seq(undefined, undefined), 'person'), false);
  equal(entryViewSettled(seq('station', undefined, 'station'), 'station'), false);
});

const STEPS = ['Run gh nibfin setup once', 'Run gh nibfin station add <claude|codex>', 'Run gh nibfin init in each repository'];
const STATUS = 'nibfin-host desk-1a2b3c4d: service inactive, link none, concurrent jobs 0 (0 busy) on no provider, jobs none';
const state = { text: 'This host has no station yet', lists: [['Person', 'Repositories'], STEPS], status: STATUS };

test('a guide that still says runner add is not the guide of the station view', () => {
  const old = ['Run gh nibfin setup once', 'Run gh nibfin runner add <claude|codex>', 'Run gh nibfin init in each repository'];
  const m = describeEntryView('station', seq('person'), 20_000, { ...state, lists: [old] });
  match(m, /guide steps shown: setup → init; /);
  doesNotMatch(m, /station add/);
});

test('a Dashboard that never marks the expected view is named so, with every view seen', () => {
  const m = describeEntryView('station', seq('person', 'person', 'person'), 20_000, state);
  match(m, /^never marked the station view; /);
  match(m, /views seen: person at 0\.3 s; /);
  match(m, /at the 20 s deadline: person; /);
  match(m, /guide steps shown: setup → station add → init; status before the page opened: nibfin-host desk-1a2b3c4d: service inactive/);
});

test('a late or unsteady switch names when the view first appeared and each change', () => {
  const samples: EntryViewSample[] = [
    { at: 300, view: 'person' },
    { at: 4200, view: 'station' },
    { at: 4700, view: 'person' },
    { at: 5200, view: 'person' },
  ];
  const m = describeEntryView('station', samples, 20_000, state);
  match(m, /^showed the station view \(first at 4\.2 s\) but did not stay on it; /);
  match(m, /views seen: person at 0\.3 s, station at 4\.2 s, person at 4\.7 s; /);
  match(m, /at the 20 s deadline: person/);
});

test('reads with no view marked or that failed are named', () => {
  const m = describeEntryView('person', seq(null, undefined, undefined), 20_000, state);
  match(m, /views seen: none marked at 0\.3 s, unreadable at 0\.8 s; at the 20 s deadline: unreadable/);
});

test('a page without the guide says so, and one whose text and lists cannot be read still yields a failure', () => {
  const none = describeEntryView('person', seq('station'), 20_000, { ...state, text: 'Station. See station add and init', lists: [['Claude 1 Idle']] });
  match(none, /guide steps shown: no list of guide steps; /);
  for (const text of [undefined, '']) {
    const m = describeEntryView('station', seq('person'), 20_000, { text, lists: undefined, status: STATUS });
    match(m, /guide steps shown: unread; status before the page opened: nibfin-host/);
    match(m, /page text: unread$/);
  }
});

test('the page excerpt is cut to 300 characters', () => {
  const text = 'a'.repeat(299) + 'bZZZZ';
  const m = describeEntryView('station', seq('person'), 20_000, { ...state, text });
  match(m, /page text: "a{299}b"$/);
  doesNotMatch(m, /Z/);
});
