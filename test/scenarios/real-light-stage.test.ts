// config-rejections' pairing of a light-stage rejection with its case's commit, on a recorded light-stage Job.
import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { names, pendingOf, configRejections } from '../../scenarios/config-rejections.ts';
import type { ContainerEvent, Projection } from '../../scenarios/lib/containers.ts';
import { LIGHT_STAGES } from '../../scenarios/lib/containers.ts';
import type { CommitRead } from '../../scenarios/lib/single.ts';
import { readCommit } from '../../scenarios/lib/single.ts';
import { ACCEPTED_CASE, REJECTIONS, caseOf } from './config-cases.ts';
import { EXEC } from './kit.ts';
import { ctxFor, simulate } from './sim.ts';
import type { JobPlan } from './sim.ts';
import { realSamples } from '../fixtures/real/load.ts';

const sample = realSamples('config-rejections').get('light-stage-job');
const doc = JSON.parse(sample.text) as {
  projection: Projection;
  event: ContainerEvent;
  commitRead: CommitRead;
  pendingComment: { body: string; code?: string; job?: string };
};
const jobId = doc.event.labels.job as string;
/** What git printed, as the recorded read's error ends: the part after `exited 128: `. */
const gitText = /exited 128: (.*)$/s.exec(doc.commitRead.error ?? '')?.[1] ?? '';

test('real light stage: the recorded Job is a light-stage Job, and its pending comment names it', () => {
  ok(LIGHT_STAGES.includes(doc.projection.stage ?? ''), `projection stage ${doc.projection.stage}`);
  ok(LIGHT_STAGES.includes(doc.event.labels.stage ?? ''), `event stage ${doc.event.labels.stage}`);
  const pc = pendingOf([{ body: doc.pendingComment.body }]);
  equal(pc?.code, doc.pendingComment.code);
  equal(pc?.job, jobId);
});

test("real light stage: git's real output without a workspace is read as noWorkspace", async () => {
  ok(gitText.length > 0, 'the recorded commit read has no `exited 128:` text');
  const kit = { exec: async () => ({ code: 128, stdout: '', stderr: gitText }) };
  const read = await readCommit(kit as never, 'c1');
  equal(read.noWorkspace, true, read.error);
});

test('real light stage: a run pairs and judges the case the recorded pending comment belongs to', async () => {
  // The case whose names the comment all names and that has the most of them (`.nibfin/settings.json` alone fits several).
  const fits = REJECTIONS.filter((k) => k.names.every((n) => names(doc.pendingComment.body, n)));
  const most = Math.max(...fits.map((k) => k.names.length));
  const mine = fits.filter((k) => k.names.length === most);
  equal(mine.length, 1, `cases the recorded comment names: ${fits.map((k) => k.name).join(', ')}`);
  const target = mine[0]?.name as string;
  const recorded = doc.pendingComment.body.replaceAll(jobId, '{job}');
  const all = [...new Set(['.nibfin/settings.json', ...REJECTIONS.flatMap((k) => k.names)])].join(', ');
  const light = (body: string): JobPlan => ({
    route: { labels: ['pending'], comments: [body], noWorkspace: true },
    noAgent: true,
  });
  const other = light(`<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n- Run: job {job}\n\n.nibfin/settings.json ${all}`);
  const mineplan: JobPlan = {
    route: {
      labels: ['pending'],
      comments: [recorded],
      commitOutput: { code: 128, stdout: '', stderr: gitText },
    },
    noAgent: true,
  };
  const sim: ReturnType<typeof simulate> = simulate(
    (_repo, issue) => {
      const name = caseOf(sim, issue);
      return name === target ? mineplan : name === ACCEPTED_CASE.name ? { labels: ['shaped'], comments: [], log: '' } : other;
    },
    { runners: 2 },
  );
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'passed', out.reason);
  ok(!/run state/.test(out.reason ?? ''), out.reason);
  const k = mine[0] as (typeof mine)[number];
  ok(out.reason?.includes(`${k.rule}: ${target}: the comment names ${k.names.join(', ')}`), out.reason);
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});
