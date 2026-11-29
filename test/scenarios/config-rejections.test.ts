import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, MAX_ATTEMPTS, REJECTION_WAIT, configRejections } from '../../scenarios/config-rejections.ts';
import { DEADLINE } from '../../scenarios/lib/waits.ts';
import { EXEC } from './kit.ts';
import { ctxFor, iso, simulate, until } from './sim.ts';
import type { JobPlan, ListedRun } from './sim.ts';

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

test("config-rejections: each case is written in CASES order, after the previous attempt's run was read, and its Job runs on it", async () => {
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
    if (i > 0) {
      const read = sim.timeline.indexOf(`run ${opens[i - 1]}`);
      ok(read > sim.timeline.indexOf(`start ${opens[i - 1]}`), `case ${i - 1}'s run was read before its Job started`);
      ok(at > read, `case ${i} was written before case ${i - 1}'s run was read: ${sim.timeline.join(', ')}`);
    }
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
  // The comment never names the path, so the check waited the full bound and names its last read.
  equal(
    out.reason,
    'R7.7: missing file: the comment names .nibfin/skills/missing.md (observed: missing .nibfin/skills/missing.md; read 1 comment: #1 no marker "CONFIG_INVALID: .nibfin.json has a bad path"; read 300 s after the stage Job was seen completed (waited up to 300 s))',
  );
  ok(Math.max(...sim.openAtStart) > 1, 'the cases did not overlap');
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});

type Sim = ReturnType<typeof simulate>;

/** The case a fixture Issue was opened for, read from its title. */
const caseOf = (sim: Sim, issue: number) =>
  (sim.repo(EXEC).issues.find((i) => i.number === issue)?.title ?? '').replace('e2e config rejection: ', '');

/**
 * A simulation whose Job for each attempt comes from `pick(case name, attempt number, sim)`
 * (REJECTED when it returns undefined). `attempts` lists every attempt in the order its Job started.
 */
function byAttempt(pick: (name: string, attempt: number, sim: Sim) => JobPlan | undefined, runners?: number) {
  const attempts: { name: string; attempt: number; issue: number }[] = [];
  const sim: Sim = simulate(
    (_repo, issue) => {
      const name = caseOf(sim, issue);
      const attempt = attempts.filter((x) => x.name === name).length + 1;
      attempts.push({ name, attempt, issue });
      return pick(name, attempt, sim) ?? REJECTED;
    },
    { runners },
  );
  return { sim, attempts };
}

/** The entries of a failed outcome's reason, one per failing check. */
const failures = (reason: string) => reason.split(/; (?=R7\.)/);

/** The commit an attempt was opened on: main's last update before its Issue was opened. */
const commitOf = (sim: Sim, issue: number) =>
  of(sim.timeline.slice(0, sim.timeline.indexOf(`open ${issue}`)), 'main').at(-1) ?? '';

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A Job in the run `runId` on case 0's commit; the first attempt of `pair[0]` is held until `pair[1]`'s Job started, so that run lists both. */
const sharedRun = (pair: string[], attempts: { name: string }[], sim: Sim, name: string, attempt: number): JobPlan => {
  const shared: JobPlan = { ...REJECTED, runId: '9001', headSha: of(sim.timeline, 'main')[0] };
  return name === pair[0] && attempt === 1
    ? { ...shared, hold: until(() => attempts.some((x) => x.name === pair[1]), 'the second Job of the shared run') }
    : shared;
};

test('config-rejections: two cases whose Jobs share one run on an earlier commit are retried and each judged on its own commit', async () => {
  const pair = ['wrong role name', 'path outside the workspace'];
  const { sim, attempts } = byAttempt(
    (name, attempt, sim) => (attempt === 1 && pair.includes(name) ? sharedRun(pair, attempts, sim, name, attempt) : undefined),
    3,
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  for (const name of pair) {
    equal(out.reason.split(`${name}: the Issue gets pending`).length, 2, `${name} was not judged exactly once`);
    const mine = attempts.filter((x) => x.name === name);
    equal(mine.length, 2);
    // The judged Job is the retry's, and it ran on the commit written for that retry, which holds this case's .nibfin.json.
    const retry = mine[1]?.issue as number;
    const run = [...sim.runs.values()].find((r) => r.issue === retry);
    equal(run?.headSha, commitOf(sim, retry));
    const config = CASES.find((k) => k.name === name)?.files.find((f) => f.path === '.nibfin.json');
    const tree = sim.fake.trees.get(sim.repo(EXEC).commits.get(run?.headSha ?? '')?.tree ?? '');
    equal(tree?.get('.nibfin.json')?.content, config && 'content' in config ? config.content : undefined);
  }
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

/** One attempt entry of a run-out report: its Issue, its run (and where it was found), its head commit, then why it was not paired. */
const entry = (a: number, issue: number, run: string, sha: string, why: string) =>
  `attempt ${a}: o/exec#${issue} \\(run ${run}, head commit ${sha}\\): ${why}`;

test(`config-rejections: two cases whose Jobs share one run on every attempt are reported as run state, never as R7 failures, and only the run's own Issue uses it`, async () => {
  const pair = ['wrong role name', 'path outside the workspace'];
  const { sim, attempts } = byAttempt(
    (name, attempt, sim) => (pair.includes(name) ? sharedRun(pair, attempts, sim, name, attempt) : undefined),
    3,
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  const owner = attempts.find((x) => x.name === pair[0])?.issue;
  for (const [j, name] of pair.entries()) {
    const k = CASES.find((c) => c.name === name);
    const f = fs[j] ?? '';
    ok(f.startsWith(`${k?.rule}: ${name}: the case ran (observed: run state: `), f);
    const mine = attempts.filter((x) => x.name === name);
    equal(mine.length, MAX_ATTEMPTS);
    mine.forEach((x, a) =>
      match(
        f,
        new RegExp(
          // Run 9001 is titled for the Issue whose Job reported it first; every other Issue does not use it.
          x.issue === owner
            ? entry(
                a + 1,
                x.issue,
                '9001 from its container',
                esc(of(sim.timeline, 'main')[0] as string),
                `its head commit holds the \\.nibfin\\.json of case '${CASES[0]?.name}', which was already judged \\(this case's commit is ${esc(commitOf(sim, x.issue))}\\)`,
              )
            : entry(a + 1, x.issue, 'unknown', 'unknown', '') +
                `the container's run 9001 is titled "Nibfin · o/exec#${owner} · scope", not an agent stage of o/exec#${x.issue}, and its run could not be found from the Issue's runs`,
        ),
      ),
    );
    match(f, new RegExp(`no further attempt was made: ${MAX_ATTEMPTS} attempts were made\\)$`));
  }
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test("config-rejections: Jobs that ran on an already judged case's commit on every attempt are reported as run state naming the commits", async () => {
  const targets = ['symlink escape', 'missing file'];
  const source = CASES.findIndex((k) => k.name === 'wrong role name');
  const { sim, attempts } = byAttempt((name, _a, sim) =>
    targets.includes(name) ? { ...REJECTED, headSha: of(sim.timeline, 'main')[source] } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  const src = of(sim.timeline, 'main')[source] as string;
  for (const [j, name] of targets.entries()) {
    const f = fs[j] ?? '';
    ok(f.startsWith(`R7.7: ${name}: the case ran (observed: run state: `), f);
    const mine = attempts.filter((x) => x.name === name);
    equal(mine.length, MAX_ATTEMPTS);
    mine.forEach((x, a) =>
      match(
        f,
        new RegExp(
          entry(
            a + 1,
            x.issue,
            '\\d+ from its container',
            esc(src),
            `its head commit holds the \\.nibfin\\.json of case 'wrong role name', which was already judged \\(this case's commit is ${esc(commitOf(sim, x.issue))}\\)`,
          ),
        ),
      ),
    );
  }
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test("config-rejections: a Job on an earlier, not yet judged case's commit judges that case on its own Issue, and its case is retried on its own commit", async () => {
  const [a, b] = ['symlink escape', 'missing file'];
  const own = (sim: Sim, name: string) => attempts.find((x) => x.name === name && x.attempt === 1)?.issue as number;
  const closed = (sim: Sim, issue: number) => sim.repo(EXEC).issues.find((i) => i.number === issue)?.state === 'closed';
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    // A's own Job is held until B's first attempt ended, and its comment names nothing, so A passes only if judged on B's Issue.
    if (name === a)
      return { labels: ['pending'], comments: ['CONFIG_INVALID'], log: '', hold: until(() => closed(sim, own(sim, b)), "B's first attempt to end") };
    // B's first Job ran on A's commit, so it read A's .nibfin.json; its comment names A's items only.
    if (name === b && attempt === 1)
      return {
        labels: ['pending'],
        comments: ['CONFIG_INVALID: .nibfin/skills/escape.md'],
        log: '',
        headSha: commitOf(sim, own(sim, a)),
      };
    return undefined;
  }, 2);
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  for (const name of [a, b]) equal(out.reason.split(`${name}: the Issue gets pending`).length, 2, `${name} was not judged exactly once`);
  equal(attempts.filter((x) => x.name === a).length, 1);
  const mine = attempts.filter((x) => x.name === b);
  equal(mine.length, 2);
  // B's retry needed no new write: main still held B's files, and its Job ran on B's own commit.
  const retry = mine[1]?.issue as number;
  equal(commitOf(sim, retry), commitOf(sim, mine[0]?.issue as number));
  equal([...sim.runs.values()].find((r) => r.issue === retry)?.headSha, commitOf(sim, retry));
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test("config-rejections: a case's attempt that judged another case is listed as such when the case runs out of attempts", async () => {
  const [a, b] = ['symlink escape', 'missing file'];
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    if (name === a) return { ...REJECTED, hold: until(() => attempts.some((x) => x.name === b && x.attempt === 2), "B's retry") };
    if (name !== b) return undefined;
    if (attempt === 1) return { ...REJECTED, headSha: commitOf(sim, attempts.find((x) => x.name === a)?.issue as number) };
    return { ...REJECTED, gone: true, unlisted: true };
  }, 2);
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 1, out.reason);
  const f = fs[0] ?? '';
  ok(f.startsWith(`R7.7: ${b}: the case ran (observed: run state: `), f);
  const mine = attempts.filter((x) => x.name === b);
  equal(mine.length, MAX_ATTEMPTS);
  match(
    f,
    new RegExp(
      entry(1, mine[0]?.issue as number, '\\d+ from its container', esc(commitOf(sim, attempts.find((x) => x.name === a)?.issue as number)), '') +
        `it ran on the commit of case '${a}' and was judged as that case`,
    ),
  );
  for (const a2 of [2, 3])
    match(
      f,
      new RegExp(
        entry(a2, mine[a2 - 1]?.issue as number, 'unknown', 'unknown', '') +
          "the container was gone before it could be inspected, and its run could not be found from the Issue's runs",
      ),
    );
  ok(!/R7\.\d+: missing file: the (Issue gets pending|comment names|no agent ran)/.test(out.reason), out.reason);
});

test('config-rejections: a Job whose container was gone before inspection is found from its Issue\'s runs and judged on its first attempt', async () => {
  const { sim, attempts } = byAttempt((name) =>
    name === 'removed allowedDomains' ? { ...REJECTED, gone: true, listedAfterMs: 30_000 } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.filter((x) => x.name === 'removed allowedDomains').length, 1);
  ok(sim.runListings() > 1, 'the run listing was not re-read until the run showed');
});

test('config-rejections: a Job whose container was gone and whose run is not listed on its first attempt only is retried and judged', async () => {
  const { sim, attempts } = byAttempt((name, attempt) =>
    name === 'removed allowedDomains' && attempt === 1 ? { ...REJECTED, gone: true, unlisted: true } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.filter((x) => x.name === 'removed allowedDomains').length, 2);
});

test('config-rejections: a Job whose container is gone and whose run is never listed is reported as run state naming the cause', async () => {
  const { sim, attempts } = byAttempt((name) =>
    name === 'removed allowedDomains' ? { ...REJECTED, gone: true, unlisted: true } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 1, out.reason);
  const f = fs[0] ?? '';
  ok(f.startsWith('R7.4: removed allowedDomains: the case ran (observed: run state: '), f);
  const mine = attempts.filter((x) => x.name === 'removed allowedDomains');
  equal(mine.length, MAX_ATTEMPTS);
  mine.forEach((x, a) =>
    match(
      f,
      new RegExp(
        entry(a + 1, x.issue, 'unknown', 'unknown', '') +
          `the container was gone before it could be inspected, and its run could not be found from the Issue's runs: timed out .*a stage run of o/exec#${x.issue}`,
      ),
    ),
  );
});

test('config-rejections: a Job on a commit no case wrote, or whose commit cannot be read, is retried, then reported as run state', async () => {
  const { sim, attempts } = byAttempt((name) => {
    if (name === 'JSON syntax error') return { ...REJECTED, headSha: 'f'.repeat(40) };
    // Neither the run nor its stage Job names a head commit.
    if (name === 'removed writerBackend') return { ...REJECTED, headSha: '' };
    return undefined;
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  equal(attempts.filter((x) => x.name === 'JSON syntax error').length, MAX_ATTEMPTS);
  equal(attempts.filter((x) => x.name === 'removed writerBackend').length, MAX_ATTEMPTS);
  match(
    fs[0] ?? '',
    /^R7\.2: JSON syntax error: the case ran \(observed: run state: .*attempt 1: o\/exec#\d+ \(run \d+ from its container, head commit f{40}\): no case wrote its head commit \(this case's commit is \S+\), .*attempt 3: .*3 attempts were made\)$/,
  );
  match(
    fs[1] ?? '',
    /^R7\.10: removed writerBackend: the case ran \(observed: run state: .*attempt 1: o\/exec#\d+ \(run \d+ from its container, head commit unknown\): its run's head commit could not be read \(this case's commit is \S+\): its run names no head commit, .*attempt 3: .*3 attempts were made\)$/,
  );
});

test("config-rejections: with every container gone and every run's head commit fixed after its container started, no later write takes over an earlier case's attempt", async () => {
  // Each run exists, and its head commit is fixed from main, only 20 s after its container started:
  // a case written once the previous container started would become that previous run's head commit.
  // Each Job is held until the next attempt's Job started (the last one is not), so attempts overlap.
  const { sim, attempts } = byAttempt((_name, _attempt, sim) => {
    const started = sim.openAtStart.length;
    const hold = until(() => sim.openAtStart.length > started + 1 || attempts.length >= CASES.length, 'the next Job to start');
    return { ...REJECTED, gone: true, runCreatedAfterMs: 20_000, hold };
  }, 4);
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  // Every case was judged on its first attempt, on a run whose head commit is its own case's commit.
  deepEqual(
    attempts.map((x) => [x.name, x.attempt]),
    CASES.map((k) => [k.name, 1]),
  );
  for (const r of sim.runs.values()) {
    equal(r.lateSha, commitOf(sim, r.issue), `the run of ${r.issue} was fixed on another case's commit`);
    const k = CASES.find((c) => c.name === caseOf(sim, r.issue));
    const config = k?.files.find((f) => f.path === '.nibfin.json');
    const tree = sim.fake.trees.get(sim.repo(EXEC).commits.get(r.lateSha ?? '')?.tree ?? '');
    equal(tree?.get('.nibfin.json')?.content, config && 'content' in config ? config.content : undefined);
  }
  ok(Math.max(...sim.openAtStart) > 1, 'the attempts did not overlap');
  ok(Math.max(...sim.openAtStart) <= 4, String(sim.openAtStart));
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test("config-rejections: with a container reporting its own run, the next case is written only after that run was read, not at the container's start", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const { sim, attempts } = byAttempt((_name, attempt) =>
    attempts.length === 1 && attempt === 1 ? { ...REJECTED, runReadHold: held } : undefined,
  4);
  const run = configRejections(() => sim.kit).run(ctxFor());
  await until(() => of(sim.timeline, 'start').length === 1, 'the first Job to start');
  for (let t = 0; t < 200; t++) await tick();
  // The first container started, but its run read is held: no further case is written or opened.
  equal(of(sim.timeline, 'main').length, 1, sim.timeline.join(', '));
  equal(of(sim.timeline, 'open').length, 1, sim.timeline.join(', '));
  release();
  const out = await run;
  equal(out.status, 'passed', out.reason);
  const [first, second] = of(sim.timeline, 'open');
  ok(
    sim.timeline.indexOf(`run ${first}`) < sim.timeline.indexOf(`main ${of(sim.timeline, 'main')[1]}`),
    `case 1 was written before case 0's run was read: ${sim.timeline.join(', ')}`,
  );
  ok(sim.timeline.indexOf(`main ${of(sim.timeline, 'main')[1]}`) < sim.timeline.indexOf(`open ${second}`));
});

test('config-rejections: a head commit read with the run that differs from the one its stage Job names is unattributed, naming both commits', async () => {
  const other = 'e'.repeat(40);
  const { sim, attempts } = byAttempt((name) => (name === 'removed allowedDomains' ? { ...REJECTED, runHeadSha: other } : undefined));
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 1, out.reason);
  const f = fs[0] ?? '';
  ok(f.startsWith('R7.4: removed allowedDomains: the case ran (observed: run state: '), f);
  const mine = attempts.filter((x) => x.name === 'removed allowedDomains');
  equal(mine.length, MAX_ATTEMPTS);
  mine.forEach((x, a) => {
    const own = esc(commitOf(sim, x.issue));
    match(
      f,
      new RegExp(
        entry(a + 1, x.issue, '\\d+ from its container', other, '') +
          `its stage Job names head commit ${own}, not the head commit ${other} read with its run \\(this case's commit is ${own}\\)`,
      ),
    );
  });
  match(f, new RegExp(`no further attempt was made: ${MAX_ATTEMPTS} attempts were made\\)$`));
  ok(!/R7\.4: removed allowedDomains: the (Issue gets pending|comment names|no agent ran)/.test(out.reason), out.reason);
});

test('config-rejections: with retries, no more attempts than Runners are in flight and each write follows the previous Job start', async () => {
  const retried = ['path outside the workspace', 'removed allowedDomains', 'dispatch, provider, credential, workflow and script keys'];
  const total = CASES.length + retried.length;
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    // Each Job is held until the next attempt's Job started (the last one is not), so attempts overlap.
    // The plan is asked for before its own start is recorded, so the next start makes the count exceed started + 1.
    const started = sim.openAtStart.length;
    const hold = until(() => sim.openAtStart.length > started + 1 || attempts.length >= total, 'the next Job to start');
    return { ...REJECTED, hold, ...(retried.includes(name) && attempt === 1 ? { gone: true, unlisted: true } : {}) };
  }, 2);
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(attempts.length, total);
  ok(Math.max(...sim.openAtStart) <= 2, String(sim.openAtStart));
  ok(Math.max(...sim.openAtStart) > 1, 'the attempts did not overlap');
  const opens = of(sim.timeline, 'open');
  for (let j = 1; j < opens.length; j++) {
    const write = sim.timeline.slice(0, sim.timeline.indexOf(`open ${opens[j]}`)).findLastIndex((e) => e.startsWith('main '));
    // An attempt whose files main already holds makes no write.
    if (write > sim.timeline.indexOf(`open ${opens[j - 1]}`))
      ok(
        write > sim.timeline.indexOf(`start ${opens[j - 1]}`),
        `attempt ${j} was written before attempt ${j - 1}'s Job started: ${sim.timeline.join(', ')}`,
      );
  }
});

test("config-rejections: an unattributed case gets no further attempt that could not end before the scenario's work limit", async () => {
  const { sim, attempts } = byAttempt((name) => (name === 'missing file' ? { ...REJECTED, gone: true, unlisted: true } : undefined));
  // After the first attempt's run lookup (DEADLINE.jobLog) there is room for one more Job, a run lookup and a log
  // wait, but not also the rejection wait: an attempt's bound is the Job plus three waits.
  const out = await configRejections(() => sim.kit).run({
    ...ctxFor(),
    workEndsAt: DEADLINE.jobLog + DEADLINE.rejected + 2 * DEADLINE.jobLog + 60_000,
  });
  equal(out.status, 'failed');
  equal(attempts.filter((x) => x.name === 'missing file').length, 1);
  match(
    out.reason,
    /^R7\.7: missing file: the case ran \(observed: run state: .*attempt 1: .*the container was gone before it could be inspected.*no further attempt was made: another attempt could not end before the scenario's work limit \(.*\)\)$/,
  );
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

/** The one stage run of `issue` a test adds besides its Job's own run: created when the Issue was opened, so it is the oldest. */
const extraRun = (sim: Sim, id: number, issue: number, jobs?: ListedRun['jobs']): ListedRun => ({
  id,
  display_title: `Nibfin · ${EXEC}#${issue} · scope`,
  created_at: iso(sim.kit.now()),
  head_sha: 'x',
  ...(jobs ? { jobs } : {}),
});

test("config-rejections: a gone container whose Issue's first stage run never lists a local Job is judged from its second stage run on the first attempt", async () => {
  const target = 'removed allowedDomains';
  const { sim, attempts } = byAttempt((name, _a, sim) => {
    if (name !== target) return undefined;
    // An older stage run of the same Issue whose Jobs never hold a Job on a local Runner.
    sim.extraRuns.push(extraRun(sim, 50, attempts.at(-1)?.issue as number));
    return { ...REJECTED, gone: true };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.filter((x) => x.name === target).length, 1);
});

test('config-rejections: a gone container whose run lists its local Job late is judged on its first attempt', async () => {
  const target = 'removed writerBackend';
  const { sim, attempts } = byAttempt((name) => (name === target ? { ...REJECTED, gone: true, jobsListedAfterMs: 60_000 } : undefined));
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(attempts.filter((x) => x.name === target).length, 1);
});

test("config-rejections: a container reporting a run titled for another Issue is not used, and the case is judged from its own Issue's runs", async () => {
  const target = 'symlink escape';
  const { sim, attempts } = byAttempt((name, _a, sim) => {
    if (name !== target) return undefined;
    sim.extraRuns.push(extraRun(sim, 8001, 1));
    return { ...REJECTED, reportsRunId: '8001' };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.filter((x) => x.name === target).length, 1);
});

test('config-rejections: when no stage run of its Issue has a local Job, the run-state detail names each run seen and its Jobs', async () => {
  const target = 'missing file';
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    if (name !== target) return undefined;
    sim.extraRuns.push(extraRun(sim, 50 + attempt, attempts.at(-1)?.issue as number));
    return { ...REJECTED, gone: true, runner: 'GitHub Actions 9' };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 1, out.reason);
  const f = fs[0] ?? '';
  ok(f.startsWith('R7.7: missing file: the case ran (observed: run state: '), f);
  const mine = attempts.filter((x) => x.name === target);
  equal(mine.length, MAX_ATTEMPTS);
  // Runs are listed newest first: the Job's own run, whose stage Job ran on a GitHub-hosted runner, then the older one.
  mine.forEach((x, a) =>
    match(
      f,
      new RegExp(
        `waiting for a stage run of o/exec#${x.issue} in o/exec; runs seen: (run \\d+ "[^"]*", )*` +
          `run \\d+ "Nibfin · o/exec#${x.issue} · scope": route on GitHub Actions 1, stage on GitHub Actions 9, ` +
          `(run \\d+ "[^"]*", )*run ${51 + a} "Nibfin · o/exec#${x.issue} · scope": route on GitHub Actions 1`,
      ),
    ),
  );
});

test('config-rejections: pending and the comment arriving late, within the bound, pass, and the wait ends as soon as both show', async () => {
  const target = 'wrong role name';
  const { sim } = byAttempt((name) => (name === target ? { ...REJECTED, resultsAfterMs: 60_000 } : undefined), 1);
  const began = sim.kit.now();
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  // Every other case shows its rejection at once; this one only 60 s later, well within REJECTION_WAIT.
  const spent = sim.kit.now() - began;
  ok(spent >= 60_000 && spent < 60_000 + 30_000, `the run took ${spent} ms`);
  ok(spent < REJECTION_WAIT);
});

test('config-rejections: pending that never shows fails the R7 pending check, not run state, naming the read time after completion', async () => {
  const target = 'symlink escape';
  const { sim } = byAttempt((name) => (name === target ? { ...REJECTED, labels: [], comments: [] } : undefined), 1);
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  deepEqual(failures(out.reason), [
    'R7.7: symlink escape: the Issue gets pending (observed: labels: scope; read 300 s after the stage Job was seen completed (waited up to 300 s))',
    'R7.7: symlink escape: the comment names .nibfin/skills/escape.md (observed: missing .nibfin/skills/escape.md; read 0 comments; read 300 s after the stage Job was seen completed (waited up to 300 s))',
  ]);
});

test("config-rejections: a rejection wait cut by the scenario's work limit says so and after how many seconds", async () => {
  const target = 'JSON syntax error';
  const { sim } = byAttempt((name) => (name === target ? { ...REJECTED, resultsAfterMs: Infinity } : undefined), 1);
  // The first case's Job completes at once, so its wait can last only 120 s before the work limit.
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), workEndsAt: sim.kit.now() + 120_000 });
  equal(out.status, 'failed');
  const cut = "read 120 s after the stage Job was seen completed (wait cut at the scenario's work limit after 120 s of 300 s)";
  deepEqual(failures(out.reason), [
    `R7.2: JSON syntax error: the Issue gets pending (observed: labels: scope; ${cut})`,
    `R7.2: JSON syntax error: the comment names .nibfin.json (observed: missing .nibfin.json; read 0 comments; ${cut})`,
  ]);
});
