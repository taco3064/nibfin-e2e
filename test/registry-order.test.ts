import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { validateRegistry } from '../src/coverage.ts';
import { orderScenarios } from '../src/order.ts';
import { provisioning, scenarios } from '../src/registry.ts';
import { MANAGEMENT_IDS, OTHER_IDS } from '../scenarios/index.ts';
import type { Platform, Scenario } from '../src/types.ts';

const legs: Platform[] = ['linux', 'windows'];
const onLeg = (p: Platform) => scenarios.filter((s) => s.platforms.includes(p));
const runOrder = (list: Scenario[], id: string) =>
  orderScenarios(list, new Map([[id, 10]]))
    .groups.flat()
    .map((s) => s.id);

test('every order declaration of the registry resolves, forms no cycle and holds in registry order', () => {
  deepEqual(validateRegistry(scenarios, provisioning), []);
  // Of the management scenarios only the two with a place after upgrade declare one; the others move freely.
  deepEqual(
    scenarios.filter((s) => !s.order).map((s) => s.id),
    MANAGEMENT_IDS.filter((id) => !['image-switch', 'image-digest'].includes(id)),
  );
});

test('no registered scenario requires the collaborator step, and no registered step is it', () => {
  deepEqual(scenarios.filter((s) => s.requires?.includes('collaborator')), []);
  equal(provisioning.some((s) => s.id === 'collaborator'), false);
});

test('with any one scenario scored high, every later scenario still runs after those of scenarios/index.ts', () => {
  const list = onLeg('linux');
  const registered = scenarios.map((s) => s.id);
  const others = new Set(OTHER_IDS);
  deepEqual(registered.filter((id) => others.has(id)), OTHER_IDS);
  const late = registered.slice(registered.indexOf(OTHER_IDS.at(-1) as string) + 1);
  ok(late.includes('live-page') && late.includes('login-command'), late.join(' '));
  for (const s of list) {
    const order = runOrder(list, s.id);
    const lastOther = Math.max(...OTHER_IDS.map((id) => order.indexOf(id)));
    for (const id of late.filter((x) => order.includes(x)))
      ok(order.indexOf(id) > lastOther, `${id} with ${s.id} scored high: ${order.join(' ')}`);
  }
});

test('with any one scenario scored high, the fixed places hold on each leg', () => {
  for (const p of legs) {
    const list = onLeg(p);
    const first = list.filter((s) => s.order?.first).map((s) => s.id);
    for (const s of list) {
      const order = runOrder(list, s.id);
      const why = `${s.id} scored high on ${p}: ${order.join(' ')}`;
      equal(order[order.length - 1], 'runner-remove', why);
      deepEqual(new Set(order.slice(0, first.length)), new Set(first), why);
      equal(order[0], 'runner-add-setup', why);
      const i = order.indexOf('podman-machine-detached');
      equal(i, first.length - 1, why);
      if (p === 'linux') {
        equal(order[order.indexOf('upgrade') + 1], 'image-switch', why);
        for (const id of ['setup', 'upgrade', 'image-switch']) ok(order.indexOf(id) < order.indexOf('image-digest'), why);
        ok(order.indexOf('dashboard-resolution') > order.indexOf('dashboard-views'), why);
        ok(order.indexOf('dashboard-resolution') > order.indexOf('dashboard-operations'), why);
        ok(order.indexOf('issue-closed-run') > order.indexOf('dashboard-views'), why);
        ok(order.indexOf('issue-closed-run') > order.indexOf('dashboard-operations'), why);
      }
    }
  }
});

test('a high-score Dashboard scenario moves ahead of the other Dashboard scenarios', () => {
  const order = runOrder(onLeg('linux'), 'dashboard-updates');
  ok(order.indexOf('dashboard-updates') < order.indexOf('dashboard-serving'), order.join(' '));
});
