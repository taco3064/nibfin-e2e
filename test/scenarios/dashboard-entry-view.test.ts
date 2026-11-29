// dashboard-operations' entry-view checks (Proposal R9.18) judge the view the Dashboard settles
// on, and a failure names the views seen, the view at the deadline, the Runner state and the
// page text (Proposal R1.14).
import { equal, match, doesNotMatch } from 'node:assert/strict';
import { test } from 'node:test';
import { describeEntryView, entryViewSettled } from '../../scenarios/dashboard/support.ts';
import type { EntryViewSample, View } from '../../scenarios/dashboard/support.ts';

const seq = (...views: (View | null | undefined)[]): EntryViewSample[] =>
  views.map((view, i) => ({ at: 300 + i * 500, view }));

test('the entry view is settled once two consecutive reads mark the expected view', () => {
  equal(entryViewSettled(seq('person', 'runner', 'runner'), 'runner'), true);
  equal(entryViewSettled(seq('person', 'runner'), 'runner'), false);
  equal(entryViewSettled(seq('runner', 'person'), 'runner'), false);
  equal(entryViewSettled([], 'runner'), false);
  equal(entryViewSettled(seq('runner'), 'runner'), false);
  equal(entryViewSettled(seq(null, null), 'runner'), false);
  equal(entryViewSettled(seq(undefined, undefined), 'person'), false);
  equal(entryViewSettled(seq('runner', undefined, 'runner'), 'runner'), false);
});

const state = { text: 'Runners No Runner yet: run runner add, then init', runnerNames: ['nibfin-host-claude-1'] };

test('a Dashboard that never marks the expected view is named so, with every view seen', () => {
  const m = describeEntryView('runner', seq('person', 'person', 'person'), 20_000, state);
  match(m, /^never marked the runner view; /);
  match(m, /views seen: person at 0\.3 s; /);
  match(m, /at the 20 s deadline: person; /);
  match(m, /runner add → init guide shown/);
});

test('a late or unsteady switch names when the view first appeared and each change', () => {
  const samples: EntryViewSample[] = [
    { at: 300, view: 'person' },
    { at: 4200, view: 'runner' },
    { at: 4700, view: 'person' },
    { at: 5200, view: 'person' },
  ];
  const m = describeEntryView('runner', samples, 20_000, state);
  match(m, /^showed the runner view \(first at 4\.2 s\) but did not stay on it; /);
  match(m, /views seen: person at 0\.3 s, runner at 4\.2 s, person at 4\.7 s; /);
  match(m, /at the 20 s deadline: person/);
});

test('reads with no view marked or that failed are named', () => {
  const m = describeEntryView('person', seq(null, undefined, undefined), 20_000, state);
  match(m, /views seen: none marked at 0\.3 s, unreadable at 0\.8 s; at the 20 s deadline: unreadable/);
});

test('the Runner state names the guide and the Runner names found by full name or slot', () => {
  const names = ['nibfin-host-claude-1', 'nibfin-host-claude-2'];
  const full = describeEntryView('person', seq('runner', 'runner'), 20_000, { text: 'Runner nibfin-host-claude-1 online', runnerNames: names });
  match(full, /runner add → init guide not shown, Runner names listed: nibfin-host-claude-1;/);
  const slots = describeEntryView('person', seq('runner'), 20_000, { text: 'claude-1 online claude-2 idle', runnerNames: names });
  match(slots, /Runner names listed: nibfin-host-claude-1, nibfin-host-claude-2;/);
  const none = describeEntryView('person', seq('runner'), 20_000, { text: 'Issues waiting for you', runnerNames: names });
  match(none, /Runner names listed: none;/);
});

test('a page whose text cannot be read still yields a failure, with the text unread', () => {
  for (const text of [undefined, '']) {
    const m = describeEntryView('runner', seq('person'), 20_000, { text, runnerNames: ['claude-1'] });
    match(m, /Runner state: unread/);
    match(m, /page text: unread$/);
  }
});

test('the page excerpt is cut to 300 characters', () => {
  const text = 'a'.repeat(299) + 'bZZZZ';
  const m = describeEntryView('runner', seq('person'), 20_000, { text, runnerNames: [] });
  match(m, /page text: "a{299}b"$/);
  doesNotMatch(m, /Z/);
});
