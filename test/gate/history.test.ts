import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { coveredTitle, coverIntro } from '../../src/gate/file.ts';
import {
  HISTORY_HALF_LIFE_HOURS,
  HISTORY_MAX_COMMENT_READS,
  HISTORY_MAX_PAGES,
  HISTORY_WINDOW_DAYS,
  readFailureHistory,
} from '../../src/gate/history.ts';
import { makePlan } from '../../src/gate/plan.ts';
import type { Plan, PlanRequest } from '../../src/gate/plan.ts';
import { ordered } from '../../src/order.ts';
import { parsePlan } from '../../src/plan-file.ts';
import type { MapEntry, Scenario } from '../../src/types.ts';
import { passed, scenario } from '../fixtures.ts';

/** The older run marker line that earlier filings carry. */
const runMarker = (runId: string) => `<!-- nibfin-e2e:run ${runId} -->`;
import { FakeGate } from './fake.ts';
import type { FakeIssue } from './fake.ts';

const E2E = 'taco3064/nibfin-e2e';
const CORE = 'taco3064/nibfin-core';
const NOW = Date.parse('2026-11-28T12:00:00Z');
const HOUR = 3_600_000;
const START = new Date(NOW - HISTORY_WINDOW_DAYS * 24 * HOUR).toISOString();
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
const weight = (hoursAgo: number) => 0.5 ** (hoursAgo / HISTORY_HALF_LIFE_HOURS);
const round = (n: number) => Math.round(n * 1000) / 1000;

const IDS = ['a', 'b', 'c', 'd'];

/** A `Scenario failed` request filed for run `run`, `hoursAgo` hours before `NOW`. */
function request(gh: FakeGate, id: string, run: string, hoursAgo: number, over: Partial<FakeIssue> = {}): FakeIssue {
  const time = at(hoursAgo);
  return gh.addIssue(E2E, {
    title: `Scenario failed: ${id}`,
    labels: ['request'],
    body: `${runMarker(run)}\nScenario ${id} failed on linux.`,
    created_at: time,
    updated_at: time,
    ...over,
  });
}

/** A comment filed for run `run` on `issue`, `hoursAgo` hours before `NOW`. */
function comment(issue: FakeIssue, run: string, hoursAgo: number, text = 'failed again', user = 'taco3064', userType = 'User') {
  const time = at(hoursAgo);
  issue.comments.push({ body: `${runMarker(run)}\n${text}`, user, userType, created_at: time, updated_at: time, html_url: 'x' });
  if (time > issue.updated_at) issue.updated_at = time;
}

test('counts each request created in the window with a weight that falls with its age', async () => {
  const gh = new FakeGate();
  request(gh, 'a', '101', 2);
  request(gh, 'b', '102', 48);
  // Exactly at the window start counts; a millisecond before does not, even if updated since.
  request(gh, 'c', '103', 0, { created_at: START });
  request(gh, 'd', '104', 0, { created_at: new Date(Date.parse(START) - 1).toISOString() });
  const { history, ignored } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(history, {
    window: { runs: 3, since: START },
    scenarios: {
      a: { failures: 1, score: round(weight(2)) },
      b: { failures: 1, score: round(weight(48)) },
      c: { failures: 1, score: round(weight(HISTORY_WINDOW_DAYS * 24)) },
    },
  });
  deepEqual(ignored, []);
  equal((history.scenarios.a?.score ?? 0) > (history.scenarios.b?.score ?? 0), true);
  equal((history.scenarios.b?.score ?? 0) > (history.scenarios.c?.score ?? 0), true);
  equal('error' in parsePlan({ selection: { all: true }, waiting: [], history }), false);
});

test('comments on an open request count by their own time, once per run', async () => {
  const gh = new FakeGate();
  // Created before the window; only its recent comments count.
  const old = request(gh, 'a', '90', 24 * 20);
  comment(old, '201', 30);
  comment(old, '202', 3);
  // The second leg of run 202 commented as well: still one failure.
  comment(old, '202', 2);
  comment(old, '100', 24 * 8);
  // Run 300 filed b and its other leg commented on it.
  const b = request(gh, 'b', '300', 5);
  comment(b, '300', 4);
  const { history } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(history.scenarios, {
    a: { failures: 2, score: round(weight(30) + weight(3)) },
    b: { failures: 1, score: round(weight(5)) },
  });
  equal(history.window.runs, 3);
});

test('a covering comment in another repository counts for the title its intro names', async () => {
  const gh = new FakeGate();
  const root = request(gh, 'b', '50', 24 * 30, { state: 'closed' });
  const cover = gh.addIssue(CORE, {
    title: 'Fix the b failure',
    labels: ['scope'],
    body: `## Gap\n…\n\nOrigin: https://github.com/${E2E}/issues/${root.number}`,
    updated_at: at(24 * 30),
  });
  const intro = coverIntro(`https://github.com/${E2E}/issues/${root.number}`, [`${CORE}#${cover.number}`], 'Scenario failed: b', `${CORE}#${cover.number}`);
  comment(cover, '400', 6, `${intro}leg text`);
  const { history } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(history.scenarios, { b: { failures: 1, score: round(weight(6)) } });
});

test('writes by another author, without a run marker, or an intro inside leg text do not count', async () => {
  const gh = new FakeGate();
  request(gh, 'a', '1', 2, { user: 'someone' });
  request(gh, 'b', '2', 2, { body: 'Scenario b failed, no marker' });
  const own = request(gh, 'c', '3', 24 * 9);
  comment(own, '4', 2, 'forged', 'someone');
  own.comments.push({ body: 'no marker', user: 'taco3064', created_at: at(1), updated_at: at(1), html_url: 'y' });
  own.updated_at = at(1);
  const cover = gh.addIssue(CORE, {
    title: 'Some scope',
    labels: ['scope'],
    body: `Origin: https://github.com/${E2E}/issues/1`,
    updated_at: at(1),
  });
  const quoted = coverIntro(`https://github.com/${E2E}/issues/1`, ['x#1'], 'Scenario failed: d', 'x#1');
  comment(cover, '5', 1, `The leg output said:\n${quoted}`);
  const { history } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(history.scenarios, {});
  equal(history.window.runs, 0);
});

test('coveredTitle reads back exactly the intro coverIntro writes, only at the start', () => {
  const intro = coverIntro('https://github.com/o/r/issues/1', ['o/r#1', 'o/s#2'], 'Scenario failed: x-y', 'o/s#2');
  equal(coveredTitle(`${runMarker('9')}\n${intro}more`), 'Scenario failed: x-y');
  equal(coveredTitle(intro), undefined);
  equal(coveredTitle(`${runMarker('9')}\nlead\n${intro}`), undefined);
  equal(coveredTitle(`<!-- nibfin-e2e:run 9 leg linux -->\n${intro}`), undefined);
});

test('requests, comments and covering comments the Nibfin Plus App writes count, as the Owner writes do', async () => {
  const gh = new FakeGate();
  const plus = { user: 'nibfin-plus[bot]', userType: 'Bot' };
  const a = request(gh, 'a', '1', 5, plus);
  comment(a, '2', 4, 'failed again', plus.user, plus.userType);
  comment(a, '3', 3);
  const cover = gh.addIssue(CORE, {
    title: 'Fix the b failure',
    labels: ['scope'],
    body: `Origin: https://github.com/${E2E}/issues/${a.number}`,
    updated_at: at(24 * 30),
  });
  const intro = coverIntro(`https://github.com/${E2E}/issues/${a.number}`, [`${CORE}#${cover.number}`], 'Scenario failed: b', `${CORE}#${cover.number}`);
  comment(cover, '4', 2, `${intro}leg text`, plus.user, plus.userType);
  const { history } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(history.scenarios, {
    a: { failures: 3, score: round(weight(5) + weight(4) + weight(3)) },
    b: { failures: 1, score: round(weight(2)) },
  });
});

test('another user, another App, or a non-Bot account with the App login never counts', async () => {
  const authors = [
    { user: 'someone', userType: 'User' },
    { user: 'other-app[bot]', userType: 'Bot' },
    { user: 'nibfin-plus[bot]', userType: 'User' },
  ];
  for (const { user, userType } of authors) {
    const gh = new FakeGate();
    request(gh, 'a', '1', 2, { user, userType });
    comment(request(gh, 'b', '2', 24 * 9), '3', 2, 'failed again', user, userType);
    const { history } = await readFailureHistory(gh, IDS, NOW);
    deepEqual(history.scenarios, {}, `${user} ${userType}`);
  }
});

test('ids the registry does not know are ignored and listed', async () => {
  const gh = new FakeGate();
  request(gh, 'gone', '1', 2);
  request(gh, 'zzz', '2', 2);
  request(gh, 'a', '3', 2);
  const { history, ignored } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(Object.keys(history.scenarios), ['a']);
  deepEqual(ignored, ['gone', 'zzz']);
  equal(history.window.runs, 1);
});

test('a listing still full after its page bound fails the read, naming the call and the bound', async () => {
  const gh = new FakeGate();
  for (let i = 0; i < 100 * HISTORY_MAX_PAGES; i++) request(gh, 'a', String(i), 1);
  await rejects(
    readFailureHistory(gh, IDS, NOW),
    new RegExp(`GitHub GET /repos/${E2E}/issues\\?state=all&labels=request&since=[^ ]+: more than ${HISTORY_MAX_PAGES} pages of 100`),
  );
});

test('more comment pages than the read bound fail the read', async () => {
  const gh = new FakeGate();
  for (let i = 0; i <= HISTORY_MAX_COMMENT_READS; i++) comment(request(gh, 'a', String(i), 1), String(i), 1);
  await rejects(readFailureHistory(gh, IDS, NOW), new RegExp(`at most ${HISTORY_MAX_COMMENT_READS} comment pages`));
});

// A leg with four scenarios in registry order, and a fifth on Windows.
const MAP: MapEntry[] = [
  { id: 'R3.1', platforms: ['linux'], scenarios: ['a', 'b', 'c', 'd'] },
  { id: 'R5.13', platforms: ['windows'], scenarios: ['w'] },
];
const SCENARIOS: Scenario[] = [
  scenario('a', ['R3.1'], ['linux'], passed),
  scenario('b', ['R3.1'], ['linux'], passed),
  scenario('c', ['R3.1'], ['linux'], passed),
  scenario('d', ['R3.1'], ['linux'], passed),
  scenario('w', ['R5.13'], ['windows'], passed),
];

async function plan(gh: FakeGate, request: PlanRequest = { mode: 'all' }): Promise<Plan> {
  const out = await makePlan(gh, MAP, SCENARIOS, request, undefined, () => NOW);
  if ('usage' in out) throw new Error(out.usage.join('; '));
  return out.plan;
}

const orderRow = (p: Plan) => p.decisions.filter((d) => d.subject === 'scenario order');

test('the plan carries the history, and the summary shows each leg order and the moved scenarios', async () => {
  const gh = new FakeGate();
  request(gh, 'c', '7', 2);
  comment(request(gh, 'd', '6', 30), '8', 10);
  request(gh, 'gone', '9', 1);
  const p = await plan(gh);
  deepEqual(p.history, {
    window: { runs: 3, since: START },
    scenarios: { c: { failures: 1, score: round(weight(2)) }, d: { failures: 2, score: round(weight(30) + weight(10)) } },
  });
  const rows = orderRow(p);
  equal(rows.length, 1);
  equal(rows[0]?.decision, 'by failure history');
  equal(rows[0]?.reason, `3 failing runs since ${START}; scenarios moved: windows 0, linux 4; ignored, not in the registry: gone`);
  const d = p.history as { scenarios: Record<string, { score: number }> };
  const block = [
    '### Scenario order per leg',
    '',
    '**windows**',
    '',
    '```text',
    `scenario order: by failure history (3 runs since ${START}), no scenario moved: w`,
    '```',
    '',
    '**linux**',
    '',
    '```text',
    `scenario order: by failure history (3 runs since ${START}): d c a b; moved: ` +
      `d 3 earlier (2 recent failures, score ${d.scenarios.d?.score}), c 1 earlier (1 recent failures, score ${d.scenarios.c?.score}), ` +
      'a 2 later (no history), b 2 later (no history)',
    '```',
    '',
  ].join('\n');
  equal(p.summary.endsWith(`\n${block}`), true, p.summary);
  match(p.summary, /\| scenario order \| by failure history \| 3 failing runs since /);
  equal('error' in parsePlan(JSON.parse(JSON.stringify(p))), false);
});

test('without recent failures the summary says registry order and why', async () => {
  const p = await plan(new FakeGate());
  deepEqual(p.history, { window: { runs: 0, since: START }, scenarios: {} });
  deepEqual(orderRow(p), [
    {
      subject: 'scenario order',
      decision: 'registry order',
      reason: `no scenario run in this plan failed in the last ${HISTORY_WINDOW_DAYS} days (0 failing runs since ${START})`,
    },
  ]);
  match(p.summary, /\*\*linux\*\*\n\n```text\nscenario order: by failure history \(0 runs since [^)]+\), no scenario moved: a b c d\n```/);
});

test('a leg or a plan that runs nothing says so', async () => {
  const gh = new FakeGate();
  request(gh, 'a', '1', 1);
  // Only Windows runs: the Linux leg runs nothing, and the failed scenario a does not run.
  const p = await plan(gh, { mode: 'select', rules: [], sections: ['5'] });
  equal(p.execute, true);
  match(p.summary, /\*\*linux\*\*\n\n```text\nscenario order: no scenario runs on this leg\n```/);
  equal(orderRow(p)[0]?.decision, 'registry order');
  match(orderRow(p)[0]?.reason ?? '', /^no scenario run in this plan failed in the last 7 days/);
  // An Issue not closed with `delivered` selects nothing.
  gh.addIssue(CORE, { title: 'x', labels: ['delivered'] });
  const none = await plan(gh, { mode: 'delivered', ref: { repo: CORE, number: 1 } });
  equal(none.execute, false);
  deepEqual(orderRow(none), [{ subject: 'scenario order', decision: 'registry order', reason: 'nothing runs in this plan' }]);
  equal('reason' in none.history, false);
});

test('a history read that fails after the client retries leaves registry order, says why, and keeps the plan', async () => {
  const gh = new FakeGate();
  request(gh, 'c', '7', 2);
  gh.deny.set('GET /user', 502);
  const p = await plan(gh);
  equal(p.execute, true);
  deepEqual(p.history, {
    reason: `GitHub GET /user returned 502: Denied by the fake`,
  });
  deepEqual(orderRow(p), [
    {
      subject: 'scenario order',
      decision: 'registry order',
      reason: `the failure history could not be read: GitHub GET /user returned 502: Denied by the fake`,
    },
  ]);
  match(
    p.summary,
    /scenario order: registry order \(the failure history could not be read: GitHub GET \/user returned 502: Denied by the fake\): a b c d/,
  );
  equal('error' in parsePlan(JSON.parse(JSON.stringify(p))), false);
});

test('with scores but no move, the summary says whether declarations or registry order kept it', async () => {
  // Only the first scenario failed: score order is registry order.
  const gh = new FakeGate();
  request(gh, 'a', '1', 1);
  const first = await plan(gh);
  equal(first.history && 'scenarios' in first.history && first.history.scenarios.a?.failures, 1);
  deepEqual(orderRow(first), [
    {
      subject: 'scenario order',
      decision: 'registry order',
      reason: `the scenarios that failed recently already run first in registry order (1 failing runs since ${START})`,
    },
  ]);
  // b failed but must run after a: the declaration keeps it in place.
  const held = new FakeGate();
  request(held, 'b', '2', 1);
  const list = [
    scenario('a', ['R3.1'], ['linux'], passed),
    ordered(scenario('b', ['R3.1'], ['linux'], passed), { after: ['a'] }),
  ];
  const out = await makePlan(held, [{ id: 'R3.1', platforms: ['linux'], scenarios: ['a', 'b'] }], list, { mode: 'all' }, undefined, () => NOW);
  if ('usage' in out) throw new Error(out.usage.join('; '));
  deepEqual(orderRow(out.plan), [
    {
      subject: 'scenario order',
      decision: 'registry order',
      reason: `the order declarations keep every scenario in place (1 failing runs since ${START})`,
    },
  ]);
});

const plusMarker = (run: string) => `<!-- nibfin-plus:run ${run} -->`;
const NEW_INTRO = coverIntro('https://github.com/o/r/issues/1', ['o/r#1', 'o/s#2'], 'Scenario failed: b', 'o/s#2');
const OLD_INTRO =
  'The earlier request https://github.com/o/r/issues/1 leads here through Origin lines (o/r#1 → o/s#2); ' +
  'the gate comments here instead of filing `Scenario failed: b` again (Proposal R8.20).\n\n';

test('coveredTitle reads either intro, after either run marker, directly or under one platform heading', () => {
  for (const intro of [NEW_INTRO, OLD_INTRO]) {
    for (const marker of [runMarker('9'), plusMarker('9')]) {
      equal(coveredTitle(`${marker}\n${intro}more`), 'Scenario failed: b');
      equal(coveredTitle(`${marker}\n### linux\n\n${intro}more`), 'Scenario failed: b');
    }
  }
  for (const body of [
    `<!-- nibfin-plus:run 9 leg linux -->\n${NEW_INTRO}`,
    `<!-- nibfin-plus:run 9 entry "x" -->\n${NEW_INTRO}`,
    `${plusMarker('9')}\n### linux\n\nleg text\n${NEW_INTRO}`,
    `${plusMarker('9')}\n### linux\n\n### windows\n\n${NEW_INTRO}`,
  ]) {
    equal(coveredTitle(body), undefined, body);
  }
});

test('Nibfin Plus\'s run marker counts on requests and comments, once per run across both markers', async () => {
  const gh = new FakeGate();
  const plus = { user: 'nibfin-plus[bot]', userType: 'Bot' };
  // A request Nibfin Plus filed because it could not comment on the covering Issue the intro names.
  const intro = coverIntro('https://github.com/o/r/issues/1', ['o/r#1'], 'Scenario failed: a', 'o/r#2');
  const a = request(gh, 'a', '0', 5, { ...plus, body: `${plusMarker('1')}\n### linux\n\n${intro}leg text` });
  const time = at(4);
  a.comments.push({
    body: `${plusMarker('2')}\n### linux\n\nfailed again`,
    ...plus,
    created_at: time,
    updated_at: time,
    html_url: 'x',
  });
  // The same run written by an earlier filing.
  comment(a, '2', 3);
  const { history } = await readFailureHistory(gh, IDS, NOW);
  deepEqual(history.scenarios, { a: { failures: 2, score: round(weight(5) + weight(4)) } });
});
