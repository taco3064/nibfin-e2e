import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { scenarios } from '../src/registry.ts';
import { scenarioGroups } from '../src/run.ts';

const groups = () =>
  scenarioGroups(scenarios)
    .map((g) => g.map((s) => s.id))
    .filter((g) => g.length > 1);

test('live-page starts apart from its neighbours', () => {
  const g = scenarioGroups(scenarios).find((x) => x.some((s) => s.id === 'live-page'));
  deepEqual(g?.map((s) => s.id), ['live-page']);
});

test('scenarios that stop Runners, change shared state or scan the whole sandbox stay out of every concurrent group', () => {
  for (const g of groups())
    for (const id of ['model-choice', 'dashboard-serving'])
      equal(g.includes(id), false, `${id} is in the concurrent group ${g.join(', ')}`);
});

test('exactly the login, login-volume and model-choice scenarios are real-AI smoke scenarios (Proposal R8.27)', () => {
  deepEqual(
    scenarios
      .filter((s) => s.realAi)
      .map((s) => s.id)
      .sort(),
    ['dashboard-login-relay', 'login-command', 'login-volume', 'model-choice', 'runner-add-login'],
  );
});
