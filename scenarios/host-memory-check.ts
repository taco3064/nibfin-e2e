import type { KitFor } from './lib/kit.ts';
import type { Scenario } from '../src/types.ts';
import { Checks, excerpt } from './lib/checks.ts';
import { close, comments, labels, prepareFixture } from './lib/fixture.ts';
import { agentRan } from './lib/analysis.ts';
import { causeCodes } from './lib/joblog.ts';
import { changeHostSettings, withJobMemory, withRestoredSettings } from './lib/runner-env.ts';
import { runFirstJob } from './lib/single.ts';
import { DEADLINE } from './lib/waits.ts';

/**
 * Proposal R6.3 (and R6.1 on Windows): the host memory check sets pending when the host has
 * less memory free than one job's estimate. The estimate is the station's `jobMemory`, which Core checks
 * before it runs an agent (NIBFIN_MEMORY_REQUIRED). It is put back, and nibfin-host restarted, however
 * the scenario ends, so no later Job is stopped by the memory check; a failed
 * restore fails this scenario and keeps any failure of its own.
 */
export function hostMemoryCheck(kitFor: KitFor): Scenario {
  return {
    id: 'host-memory-check',
    rules: ['R6.1', 'R6.3'],
    platforms: ['linux', 'windows'],
    requires: ['nibfin'],
    async run(ctx) {
      const kit = kitFor(ctx);
      const repo = kit.sandbox.execution;
      const c = new Checks(kit.secrets());
      let n: number | undefined;
      // No .nibfin/settings.json, so no config or tool step can stop the Job first.
      await prepareFixture(kit, repo, { files: [] });
      return withRestoredSettings(kit, async () => {
        try {
          // More memory than any host has, so the check before the agent must stop the stage.
          await changeHostSettings(kit, (s) => withJobMemory(s, '1024g'));
          const job = await runFirstJob(kit, repo, {
            title: 'e2e host memory check: add double(n)',
            file: 'host-memory-check',
            deadlineMs: DEADLINE.rejected,
            stage: 'memory-checked',
            onOpen: (i) => (n = i),
          });
          n = job.issue;
          const p = job.projection;
          c.hold(
            'R6.1',
            'a labelled Podman container ran the Job',
            true,
            p ? `image ${p.imageName}` : 'started and ended before it could be inspected',
          );
          if (p)
            c.hold(
              'R6.3',
              'the container has no memory or CPU limit of its own (the station budget and the memory check protect the host)',
              p.memory === 0 && p.nanoCpus === 0 && p.cpuQuota === 0,
              JSON.stringify({ memory: p.memory, nanoCpus: p.nanoCpus, cpuQuota: p.cpuQuota }),
            );
          const l = await labels(kit, repo, n);
          const cs = await comments(kit, repo, n);
          const comment = cs.map((x) => x.body).join('\n');
          c.hold('R6.3', 'the Issue gets pending', l.includes('pending'), l.join(', '));
          c.hold(
            'R6.3',
            'a comment explains the host memory shortage with a cause code',
            /memory/i.test(comment) && causeCodes(comment).length > 0,
            excerpt(comment, 300, kit.secrets()) || 'no comment',
          );
          const ran = agentRan(l, cs);
          c.hold('R6.3', 'no agent ran', ran === undefined, ran ?? 'no shaped label, no Shape comment');
          return c.outcome();
        } finally {
          // Closed before the settings are restored, so no further stage of it starts after it.
          if (n !== undefined) await close(kit, repo, n).catch(() => {});
        }
      });
    },
  };
}
