import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { GitHub } from '../../src/host/github.ts';
import { HOLD_PATH, installHold, readHoldJob, removeHold } from '../../scenarios/lib/hold.ts';
import { EXEC, setup } from './kit.ts';

const CONTENTS = `/repos/${EXEC}/contents/${HOLD_PATH}`;

/** The writes of a call, without the sandbox's other traffic. */
const writesOf = (writes: string[]) => writes.filter((w) => w.includes('/rulesets') || w.includes('/contents/'));

test('the hold is installed and removed by the direct write alone', async () => {
  const h = setup();
  await installHold(h.kit.github, EXEC);
  ok(h.repo(EXEC).mainFiles.has(HOLD_PATH));
  await removeHold(h.kit.github, EXEC);
  equal(h.repo(EXEC).mainFiles.has(HOLD_PATH), false);
  deepEqual(writesOf(h.fake.writes), [`PUT ${CONTENTS}`, `DELETE ${CONTENTS}`]);
});

test('a failed hold write fails with the GitHub error', async () => {
  const h = setup();
  h.fake.failures.set(`PUT ${CONTENTS}`, 500);
  await rejects(installHold(h.kit.github, EXEC), /PUT .*e2e-hold\.yml returned 500: refused by fake/);
  equal(h.repo(EXEC).mainFiles.has(HOLD_PATH), false);
});

test("readHoldJob reads the hold's first job once, with its start and end times; no job throws", async () => {
  const paths: string[] = [];
  const answers: unknown[][] = [
    [
      {
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-11-28T08:35:20Z',
        completed_at: '2026-11-28T08:37:21Z',
        runner_name: 'host-claude-3',
      },
    ],
    [],
  ];
  const gh = {
    list: async (path: string, key: string) => (paths.push(`${path} ${key}`), answers.shift() ?? []),
  } as unknown as GitHub;
  deepEqual(await readHoldJob(gh, EXEC, { runId: 7, runnerName: 'host-claude-3' }), {
    status: 'completed',
    conclusion: 'success',
    startedAt: '2026-11-28T08:35:20Z',
    completedAt: '2026-11-28T08:37:21Z',
    runnerName: 'host-claude-3',
  });
  deepEqual(paths, [`/repos/${EXEC}/actions/runs/7/jobs jobs`]);
  await rejects(readHoldJob(gh, EXEC, { runId: 7, runnerName: 'x' }), /hold run 7 lists no job/);
});
