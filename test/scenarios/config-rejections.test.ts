import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, configRejections } from '../../scenarios/config-rejections.ts';
import { EXEC } from './kit.ts';
import { ctxFor, simulate, until } from './sim.ts';
import type { JobPlan } from './sim.ts';

const ALL_NAMES = [...new Set(['.nibfin.json', ...CASES.flatMap((k) => k.names)])].join(', ');
const REJECTED: JobPlan = { labels: ['pending'], comments: [`CONFIG_INVALID: .nibfin.json ${ALL_NAMES}`], log: '' };
const tick = () => new Promise((r) => setImmediate(r));

/** Every check of a passing run, in CASES order, as a one-case-after-another run lists them. */
const SEQUENTIAL = CASES.flatMap((k) => [
  `${k.rule}: ${k.name}: the Issue gets pending`,
  `${k.rule}: ${k.name}: the comment names ${k.names.join(', ')}`,
  `${k.rule}: ${k.name}: no agent ran`,
]);
const listed = (reason: string) => SEQUENTIAL.filter((w) => reason.includes(w));

/** The timeline entries starting with `kind`, without the kind. */
const of = (timeline: string[], kind: string) =>
  timeline.filter((e) => e.startsWith(`${kind} `)).map((e) => e.slice(kind.length + 1));

test('config-rejections: with two Runners, two cases are in flight together and never more', async () => {
  const releases: (() => void)[] = [];
  const sim = simulate(
    () => ({ ...REJECTED, hold: new Promise<void>((r) => releases.push(r)) }),
    { runners: 2 },
  );
  const run = configRejections(() => sim.kit).run(ctxFor());
  for (let i = 0; i < CASES.length; i++) {
    const expected = Math.min(i + 2, CASES.length);
    await until(() => of(sim.timeline, 'start').length === expected, `${expected} started Jobs`);
    // While both Jobs are held, no further case is written or opened.
    for (let t = 0; t < 200; t++) await tick();
    equal(of(sim.timeline, 'open').length, expected);
    equal(of(sim.timeline, 'start').length - of(sim.timeline, 'died').length, Math.min(2, CASES.length - i));
    releases[i]?.();
  }
  const out = await run;
  equal(out.status, 'passed', out.reason);
  equal(Math.max(...sim.openAtStart), 2);
  deepEqual(listed(out.reason), SEQUENTIAL);
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});

test('config-rejections: with one Runner, the cases run one at a time', async () => {
  const sim = simulate(() => REJECTED, { runners: 1 });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(Math.max(...sim.openAtStart), 1);
  const opens = of(sim.timeline, 'open');
  for (let i = 1; i < opens.length; i++)
    ok(
      sim.timeline.indexOf(`died ${opens[i - 1]}`) < sim.timeline.indexOf(`open ${opens[i]}`),
      `case ${i} was opened before case ${i - 1}'s Job ended: ${sim.timeline.join(', ')}`,
    );
});

test('config-rejections: each case is written in CASES order, after the previous Job started, and its Job runs on it', async () => {
  const sim = simulate(() => REJECTED, { runners: 4 });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  const repo = sim.repo(EXEC);
  const writes = of(sim.timeline, 'main');
  const opens = of(sim.timeline, 'open');
  equal(writes.length, CASES.length);
  equal(opens.length, CASES.length);
  CASES.forEach((k, i) => {
    const tree = sim.fake.trees.get(repo.commits.get(writes[i] as string)?.tree ?? '');
    const config = k.files.find((f) => f.path === '.nibfin.json');
    equal(tree?.get('.nibfin.json')?.content, config && 'content' in config ? config.content : undefined);
    const at = sim.timeline.indexOf(`main ${writes[i]}`);
    ok(at < sim.timeline.indexOf(`open ${opens[i]}`), `case ${i} was opened before its write`);
    if (i > 0)
      ok(at > sim.timeline.indexOf(`start ${opens[i - 1]}`), `case ${i} was written before case ${i - 1}'s Job started`);
    const run = [...sim.runs.values()][i];
    equal(run?.headSha, writes[i]);
  });
});

test('config-rejections: one case failing among concurrent cases fails only that case, and every Issue is closed', async () => {
  const target = CASES.findIndex((k) => k.name === 'missing file');
  let n = 0;
  // Each Job is held until the next case's Job started, so the cases overlap.
  const next = (i: number) =>
    i === CASES.length - 1
      ? undefined
      : until(() => of(sim.timeline, 'start').length > i + 1, `case ${i + 1}'s Job to start`);
  const sim = simulate(
    () => {
      const i = n++;
      const plan =
        i === target ? { labels: ['pending'], comments: ['CONFIG_INVALID: .nibfin.json has a bad path'], log: '' } : REJECTED;
      return { ...plan, hold: next(i) };
    },
    { runners: 3 },
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  equal(
    out.reason,
    'R7.7: missing file: the comment names .nibfin/skills/missing.md (observed: missing .nibfin/skills/missing.md)',
  );
  ok(Math.max(...sim.openAtStart) > 1, 'the cases did not overlap');
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});

test("config-rejections: a Job that ran on another case's commit fails as the case ran, naming the commit and that case", async () => {
  const target = CASES.findIndex((k) => k.name === 'symlink escape');
  const source = CASES.findIndex((k) => k.name === 'wrong role name');
  let n = 0;
  const sim = simulate(
    () => (n++ === target ? { ...REJECTED, headSha: of(sim.timeline, 'main')[source] } : REJECTED),
    { runners: 2 },
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const writes = of(sim.timeline, 'main');
  const issue = of(sim.timeline, 'open')[target];
  match(
    out.reason,
    new RegExp(
      `^R7\\.7: symlink escape: the case ran \\(observed: the Job of o/exec#${issue} ran on commit ${writes[source]} \\(run \\d+\\), which holds the \\.nibfin\\.json of case 'wrong role name', not this case's commit ${writes[target]}\\)$`,
    ),
  );
  // The case's own checks are not recorded, so the mismatch is never a pass.
  equal(out.reason.includes('symlink escape: the Issue gets pending'), false);
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});

test('config-rejections: a Job on a commit no case wrote, or whose commit cannot be read, fails as the case ran', async () => {
  const unknown = CASES.findIndex((k) => k.name === 'JSON syntax error');
  const unread = CASES.findIndex((k) => k.name === 'removed writerBackend');
  let n = 0;
  const sim = simulate(() => {
    const i = n++;
    if (i === unknown) return { ...REJECTED, headSha: 'f'.repeat(40) };
    if (i === unread) return { ...REJECTED, runner: 'GitHub Actions 9' };
    return REJECTED;
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /R7\.2: JSON syntax error: the case ran \(observed: the Job of o\/exec#\d+ ran on commit f{40} \(run \d+\), which holds a commit no case wrote, not this case's commit \S+\)/);
  match(
    out.reason,
    /R7\.10: removed writerBackend: the case ran \(observed: the Job of o\/exec#\d+ \(run \d+\) could not be attributed to a commit: .*expected one Job on a local Runner/,
  );
  equal(out.reason.match(/: (the case ran|the Issue gets pending|the comment names|no agent ran)/g)?.length, 2, out.reason);
});

test('config-rejections: after an abort no further case is written or opened, and every case fails with the reason', async () => {
  const sim = simulate(() => ({ ...REJECTED, hold: new Promise<void>(() => {}) }), { runners: 2 });
  const run = configRejections(() => sim.kit).run(ctxFor());
  await until(() => of(sim.timeline, 'start').length === 2, 'two started Jobs');
  const at = sim.timeline.length;
  sim.abort();
  const out = await run;
  equal(out.status, 'failed');
  deepEqual(
    sim.timeline.slice(at).filter((e) => e.startsWith('main ') || e.startsWith('open ')),
    [],
  );
  const failures = out.reason.split(/; (?=R7\.)/);
  equal(failures.length, CASES.length, out.reason);
  CASES.forEach((k, i) =>
    match(failures[i] ?? '', new RegExp(`^${k.rule.replace('.', '\\.')}: ${k.name}: the case ran \\(observed: .*harness budget of 190 min ran out`)),
  );
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    ['closed', 'closed'],
  );
});
