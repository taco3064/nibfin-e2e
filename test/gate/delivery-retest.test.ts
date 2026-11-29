import { deepEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { isRetestRun, laterRetest } from '../../src/gate/delivery-retest.ts';
import type { GitHub } from '../../src/host/github.ts';
import { FakeGate } from './fake.ts';
import type { FakeWorkflowRun } from './fake.ts';

const E2E = 'taco3064/nibfin-e2e';
const CORE = 'taco3064/nibfin-core';
const SINCE = '2026-11-29T13:42:38Z';

const run = (id: number, created: string, over: Partial<FakeWorkflowRun> = {}): FakeWorkflowRun => ({
  id,
  event: 'repository_dispatch',
  status: 'completed',
  conclusion: 'success',
  display_title: `e2e · retest ${CORE}#${id}`,
  created_at: created,
  run_started_at: created,
  ...over,
});

test('isRetestRun accepts a retest run name and rejects manual and Proposal-update runs', () => {
  equal(isRetestRun({ display_title: `e2e · retest ${CORE}#1` }), true);
  equal(isRetestRun({ display_title: 'e2e · manual' }), false);
  equal(isRetestRun({ display_title: 'e2e · Proposal updated' }), false);
  equal(isRetestRun({}), false);
});

test('laterRetest returns the earliest later retest run, ignoring its own run, other runs and runs not after since', async () => {
  const gh = new FakeGate();
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    // Listed newest first, as GitHub does; the earlier later retest is still chosen.
    run(30, '2026-11-29T14:50:40Z', { html_url: `https://github.com/${E2E}/actions/runs/30` }),
    run(20, '2026-11-29T14:43:04Z', { status: 'in_progress', conclusion: null }),
    run(19, '2026-11-29T14:00:00Z', { display_title: 'e2e · Proposal updated' }),
    run(18, '2026-11-29T13:50:00Z', { display_title: 'e2e · manual' }),
    run(10, '2026-11-29T14:10:00Z'),
    run(9, SINCE),
    run(8, '2026-11-29T13:00:00Z'),
  ]);
  deepEqual(await laterRetest(gh, '10', SINCE), { id: 20, createdAt: '2026-11-29T14:43:04Z' });
  deepEqual(await laterRetest(gh, '20', '2026-11-29T14:43:04Z'), {
    id: 30,
    htmlUrl: `https://github.com/${E2E}/actions/runs/30`,
    createdAt: '2026-11-29T14:50:40Z',
  });
  equal(await laterRetest(gh, '30', '2026-11-29T14:50:40Z'), null);
  equal(
    gh.reads.every((r) =>
      r.includes('/actions/workflows/e2e.yml/runs?event=repository_dispatch&created=%3E%3D2026-11-29T'),
    ),
    true,
  );
});

test('laterRetest pages past a full page, and ties go to the lowest id', async () => {
  const gh = new FakeGate();
  const filler = Array.from({ length: 100 }, (_, i) =>
    run(1000 + i, '2026-11-29T15:00:00Z', { display_title: 'e2e · Proposal updated' }),
  );
  gh.workflowRuns.set(`${E2E}/e2e.yml`, [
    ...filler,
    run(40, '2026-11-29T14:00:00Z'),
    run(39, '2026-11-29T14:00:00Z'),
  ]);
  deepEqual(await laterRetest(gh, '1', SINCE), { id: 39, createdAt: '2026-11-29T14:00:00Z' });
  equal(gh.reads.length, 2);

  gh.workflowRuns.set(`${E2E}/e2e.yml`, filler);
  equal(await laterRetest(gh, '1', SINCE), null);
});

test('laterRetest throws on a response without workflow_runs', async () => {
  const gh = { rest: async () => ({ status: 200, data: {} }) } as unknown as GitHub;
  await rejects(laterRetest(gh, '1', SINCE), /GitHub GET e2e\.yml runs: expected workflow_runs/);
});
