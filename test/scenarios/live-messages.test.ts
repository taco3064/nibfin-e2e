// live-page's judgement of the messages the Live page receives (Proposal R9.44): which ones answer a
// real check and whether the checked time advanced. A connection is greeted with stored status and
// then the stored snapshot. Times and errors are made up.
import { equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { WATCH_MS, judgeMessages } from '../../scenarios/site/live-messages.ts';
import type { LiveMessage } from '../../scenarios/site/live-messages.ts';

const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1) + seconds * 1000).toISOString();
const on = (connection: number, data: unknown): LiveMessage => ({ connection, data });
const checked = (seconds: number, connection = 1) => on(connection, { event: 'checked', at: at(seconds) });
const snapshot = (connection = 1) => on(connection, { event: 'snapshot', at: at(0), result: {} });
const failedCheck = (message: string, connection = 1) =>
  on(connection, { event: 'error', source: 'github', error: { code: 'github_api_failed', message } });

test('a stored checked, the snapshots and a newer answer pass', () => {
  const got = judgeMessages([checked(0), snapshot(), snapshot(), checked(30)]);
  ok(got.snapshot);
  equal(got.answers, 1);
  ok(got.advanced);
});

test('a stored checked with no later answer proves no check, and neither does a run without a snapshot', () => {
  const greeting = judgeMessages([checked(0), snapshot()]);
  equal(greeting.answers, 0);
  equal(greeting.advanced, false);
  match(greeting.observed, /^kinds checked, snapshot; checked times stored 2027-01-01T00:00:00\.000Z$/);
  const none = judgeMessages([checked(0), checked(30)]);
  equal(none.snapshot, false);
  equal(none.answers, 0);
  equal(none.advanced, false);
});

test("a reconnect's stored checked, before its own snapshot, is no answer", () => {
  const got = judgeMessages([checked(0), snapshot(), checked(30, 2), snapshot(2)]);
  equal(got.answers, 0);
  equal(got.advanced, false);
});

test('an answer that repeats the stored time has not advanced, and the next newer one has', () => {
  const repeated = [checked(0), snapshot(), checked(0)];
  equal(judgeMessages(repeated).advanced, false);
  ok(judgeMessages([...repeated, checked(30)]).advanced);
});

test('after stored errors, or with nothing stored, two answers with advancing times pass', () => {
  for (const greeting of [[failedCheck('old'), snapshot()], [snapshot()]]) {
    equal(judgeMessages([...greeting, checked(30)]).advanced, false);
    const got = judgeMessages([...greeting, checked(30), checked(60)]);
    equal(got.answers, 2);
    ok(got.advanced);
  }
});

test('a checked time that stays, goes back or cannot be read does not advance', () => {
  for (const data of [{ event: 'checked', at: at(30) }, { event: 'checked', at: at(0) }, { event: 'checked', at: 'soon' }, { event: 'checked' }])
    equal(judgeMessages([snapshot(), checked(30), on(1, data)]).advanced, false, JSON.stringify(data));
  const unread = judgeMessages([on(1, { event: 'checked' }), snapshot(), checked(30)]);
  equal(unread.advanced, false);
  match(unread.observed, /checked times stored unreadable, answer 2027-01-01T00:00:30\.000Z/);
});

test('each distinct error is named once, marked as stored or answer, shortened and without tokens', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const got = judgeMessages([
    failedCheck('rate limited'),
    snapshot(),
    failedCheck('rate limited'),
    failedCheck('rate limited'),
    failedCheck(`${token} ${'x'.repeat(500)}`),
  ]);
  match(got.observed, /errors stored github_api_failed: rate limited, answer github_api_failed: rate limited, answer github_api_failed: <token> x+…$/);
  equal(got.observed.split('answer github_api_failed: rate limited').length, 2);
  ok(!got.observed.includes(token));
  ok(got.observed.length < 500);
  match(got.observed, /^kinds error, snapshot, error, error, error; checked times none;/);
});

test('a Worker answering every 60 seconds advances within the watch, even with no stored time', () => {
  // The slowest pace, each check taking some seconds.
  const answers = [75, 135].filter((s) => s * 1000 <= WATCH_MS).map((s) => checked(s));
  ok(judgeMessages([snapshot(), ...answers]).advanced);
});
