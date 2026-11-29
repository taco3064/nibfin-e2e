// dashboard-updates' R9.2 Runner-view check (Proposal R9.2, R9.5): when fixture E's Issue element
// is still missing after the bounded wait, the failure names each Runner row with whether it holds
// E's link, E's title and `#n`, the view's update marker and refresh, the wait and E's run
// (Proposal R1.14), instead of a fixed "only other text".
import { doesNotMatch, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { RUNNER_ROWS_MAX, runnerIssueMissing } from '../../scenarios/dashboard/checks.ts';
import type { ERun, RunnerRead } from '../../scenarios/dashboard/checks.ts';

const T0 = Date.parse('2026-11-29T10:00:00Z');
const URL_E = 'https://github.com/taco3064/nibfin-e2e-sandbox/issues/765';
const TITLE = 'e2e fixture E: long Shape';
const inProgress: ERun = { issue: 765, runs: [{ id: 9, status: 'in_progress', conclusion: null }] };

const missing = (read: Omit<RunnerRead, 'at'>, extra: Partial<Parameters<typeof runnerIssueMissing>[0]> = {}) =>
  runnerIssueMissing({
    issue: 765,
    title: TITLE,
    url: URL_E,
    read: { at: T0, ...read },
    marker: 'live',
    markerAfter: 'live',
    waitedMs: 15_020,
    boundMs: 15_000,
    run: inProgress,
    ...extra,
  });

test('with no Runner row the failure shows the view excerpt and says no row holds the link or title', () => {
  const text = missing({ rows: [], excerpt: 'Runners claude-1 offline' });
  match(text, /^not found within 15 s \(bound 15 s\); /);
  match(text, /no Runner row \(0 elements matched [^)]+\); view text: "Runners claude-1 offline"/);
  match(text, /a row with E's link \(https:\/\/github\.com\/taco3064\/nibfin-e2e-sandbox\/issues\/765\): no; a row with E's title "e2e fixture E: long Shape": no/);
  match(text, /Runner view update marker: live \(after the wait: live\)/);
  doesNotMatch(text, /only other text/);
});

test('a busy row with #n but neither the link nor the title is named as exactly that', () => {
  const text = missing({ rows: [{ text: 'claude-1 busy #765 Shape 0:12', stage: '', link: false }] });
  match(text, /\[1\] "claude-1 busy #765 Shape 0:12" \(E's link: no, E's title: no, #765: yes\)/);
  match(text, /a row with E's link \([^)]+\): no; a row with E's title "[^"]+": no/);
});

test('a row with the link but not the title says so', () => {
  const text = missing({ rows: [{ text: 'claude-1 busy o/sandbox#765 Shape 0:12', stage: '', link: true }] });
  match(text, /\(E's link: yes, E's title: no, #765: yes\)/);
  match(text, /a row with E's link \([^)]+\): yes; a row with E's title "[^"]+": no/);
});

test('the title test is case-insensitive on collapsed whitespace, and rows read without a URL leave the link unknown', () => {
  const text = missing({ rows: [{ text: 'claude-1 busy E2E  fixture e: LONG shape 0:12', stage: '' }] });
  match(text, /\(E's link: unknown, E's title: yes, #765: no\)/);
  match(text, /a row with E's link \([^)]+\): unknown; a row with E's title "[^"]+": yes/);
});

test('an unreadable Runner view is named, never replacing the R9.2 failure', () => {
  const text = missing({ rows: undefined, error: 'Target page closed' });
  match(text, /Runner rows could not be read \(Target page closed\)/);
  match(text, /link \([^)]+\): unknown; a row with E's title "[^"]+": unknown/);
});

test('a manual view names both markers and the refresh method and time', () => {
  const text = missing(
    { rows: [{ text: 'claude-1 busy #765', stage: '', link: false }] },
    { marker: 'manual', markerAfter: 'unreadable (no header)', refresh: { method: 'Refresh control', atMs: 61_500 } },
  );
  match(text, /Runner view update marker: manual \(after the wait: unreadable \(no header\)\)/);
  match(text, /refreshed by Refresh control at \+61\.5 s after E was created/);
});

test('many rows and a long row stay bounded, and nested repeats are listed once', () => {
  const rows = Array.from({ length: RUNNER_ROWS_MAX + 5 }, (_, i) => ({ text: `runner-${i} idle ${'x'.repeat(500)}`, stage: '', link: false }));
  rows.push({ ...(rows[0] as (typeof rows)[number]) });
  const text = missing({ rows });
  match(text, new RegExp(`${RUNNER_ROWS_MAX + 6} element\\(s\\), ${RUNNER_ROWS_MAX + 5} distinct`));
  match(text, / … and 5 more/);
  match(text, /"runner-0 idle x{286}…"/);
  doesNotMatch(text, /x{301}/);
  ok(text.length < RUNNER_ROWS_MAX * 400 + 1000, `failure text is ${text.length} characters`);
});

test("E's run state is named", () => {
  match(missing({ rows: [] }), /E's run: run 9 still in_progress at the deadline; no self-hosted job/);
  match(missing({ rows: [] }, { run: { issue: 765, runs: [], error: 'HTTP 502' } }), /E's run could not be read: HTTP 502/);
});
