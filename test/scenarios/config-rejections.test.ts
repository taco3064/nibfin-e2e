import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { DEADLINE } from '../../scenarios/lib/waits.ts';
import { ATTEMPT_BOUND, CASES, MARGIN, MAX_ATTEMPTS, REJECTION_WAIT, buildFailureOf, configRejections, containerlessUnsettled } from '../../scenarios/config-rejections.ts';
import { ACCEPTED, ACCEPTED_CASE, ACCEPTED_CASES, ACCEPTED_CONTAINERFILE, REJECTIONS, caseOf, isAccepted, withAccepted } from './config-cases.ts';
import { EXEC } from './kit.ts';
import { ctxFor, simulate, until } from './sim.ts';
import type { JobPlan } from './sim.ts';

/** The last `.nibfin/settings.json` rejection case, which the tests that fail one case's pairing use. */
const LAST_REJECTED = 'unknown models item';
const ALL_NAMES = [...new Set(['.nibfin/settings.json', ...REJECTIONS.flatMap((k) => k.names)])].join(', ');
/** Nibfin's marked pending comment, naming the Job that wrote it (`{job}` becomes the Job's id) and, in `text`, what the diagnostic says. */
const pendingText = (text: string, code = 'CONFIG_INVALID') =>
  `<!-- nibfin:pending -->\n- Code: ${code}\n- Run: job {job}\n\n${text}`;
const STEP_LINE = 'Building the image of .nibfin/Containerfile (blob 0123abcd) failed at step build: the step exited 1';
const BUILD_LINES = Array.from({ length: 30 }, (_, i) => `build output line ${i + 1}`);
/** A pending comment in Core's documented format whose fenced message is the step line and the given output lines. */
const buildComment = (out: string[], step = STEP_LINE) =>
  `<!-- nibfin:pending -->\nNibfin stopped and needs a person.\n\n- Code: \`STAGE_IMAGE_BUILD_FAILED\`\n- Run: job {job}\n\n\`\`\`text\n${[step, ...out].join('\n')}\n\`\`\`\n\nRemove the \`pending\` label to continue.`;
const REJECTED: JobPlan = { labels: ['pending'], comments: [pendingText(`.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
const tick = () => new Promise((r) => setImmediate(r));
/** The scenario's context, whose commit reads are the simulation's stoppable children. */
const ctxOf = (sim: ReturnType<typeof simulate>, workEndsAt?: number) => ({
  ...ctxFor(),
  start: sim.start,
  ...(workEndsAt === undefined ? {} : { workEndsAt }),
});

/** Every rejection case's checks of a passing run, in CASES order, as a one-case-after-another run lists them. */
const SEQUENTIAL = REJECTIONS.flatMap((k) => [
  `${k.rule}: ${k.name}: the Issue gets pending`,
  `${k.rule}: ${k.name}: the comment names ${k.names.join(', ')}`,
  `${k.rule}: ${k.name}: no agent ran`,
]);
const listed = (reason: string) => SEQUENTIAL.filter((w) => reason.includes(w));

/** The timeline entries starting with `kind`, without the kind. */
const of = (timeline: string[], kind: string) =>
  timeline.filter((e) => e.startsWith(`${kind} `)).map((e) => e.slice(kind.length + 1));

test('config-rejections: with two Runners, no more than two attempts are in flight, and the next case is written only after the previous rejection was attributed', async () => {
  const releases: (() => void)[] = [];
  const sim = withAccepted(
    () => ({ ...REJECTED, hold: new Promise<void>((r) => releases.push(r)) }),
    { runners: 2 },
  );
  const run = configRejections(() => sim.kit).run(ctxOf(sim));
  for (let i = 0; i < CASES.length; i++) {
    await until(() => of(sim.timeline, 'start').length === i + 1, `${i + 1} started Jobs`);
    // While the Job is held its rejection cannot be attributed, so no further case is written or opened, Runner free or not.
    for (let t = 0; t < 200; t++) await tick();
    equal(of(sim.timeline, 'open').length, i + 1);
    equal(of(sim.timeline, 'main').length, i + 1);
    releases[i]?.();
  }
  const out = await run;
  equal(out.status, 'passed', out.reason);
  ok(Math.max(...sim.openAtStart) <= 2);
  deepEqual(listed(out.reason), SEQUENTIAL);
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});
test('config-rejections: with one Runner, the cases run one at a time', async () => {
  const sim = withAccepted(() => REJECTED, { runners: 1 });
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  equal(Math.max(...sim.openAtStart), 1);
  const opens = of(sim.timeline, 'open');
  for (let i = 1; i < opens.length; i++)
    ok(
      sim.timeline.indexOf(`died ${opens[i - 1]}`) < sim.timeline.indexOf(`open ${opens[i]}`),
      `case ${i} was opened before case ${i - 1}'s Job ended: ${sim.timeline.join(', ')}`,
    );
});

test("config-rejections: each case is written in CASES order, after the previous attempt's rejection was attributed, and its Job runs on it", async () => {
  const sim = withAccepted(() => REJECTED, { runners: 4 });
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  const repo = sim.repo(EXEC);
  const writes = of(sim.timeline, 'main');
  const opens = of(sim.timeline, 'open');
  equal(writes.length, CASES.length);
  equal(opens.length, CASES.length);
  CASES.forEach((k, i) => {
    const tree = sim.fake.trees.get(repo.commits.get(writes[i] as string)?.tree ?? '');
    const config = k.files.find((f) => f.path === '.nibfin/settings.json');
    equal(tree?.get('.nibfin/settings.json')?.content, config && 'content' in config ? config.content : undefined);
    const at = sim.timeline.indexOf(`main ${writes[i]}`);
    ok(at < sim.timeline.indexOf(`open ${opens[i]}`), `case ${i} was opened before its write`);
    if (i > 0) {
      const read = sim.timeline.indexOf(`commit ${opens[i - 1]}`);
      ok(read > sim.timeline.indexOf(`start ${opens[i - 1]}`), `case ${i - 1}'s commit was read before its Job started`);
      ok(at > read, `case ${i} was written before case ${i - 1}'s commit was read: ${sim.timeline.join(', ')}`);
    }
    equal([...sim.jobs.values()][i]?.commit, writes[i]);
  });
});

test('config-rejections: one case failing among the cases fails only that case, naming the pending comment judged, and every Issue is closed', async () => {
  const target = CASES.findIndex((k) => k.name === 'missing file');
  let n = 0;
  const sim = withAccepted(
    () => (n++ === target ? { labels: ['pending'], comments: [pendingText('.nibfin/settings.json has a bad path')], log: '' } : REJECTED),
    { runners: 3 },
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  // The pending comment never names the path; it is the rejection, so the check did not wait for another.
  match(
    out.reason,
    /^R7\.7: missing file: the comment names \.nibfin\/skills\/missing\.md \(observed: missing \.nibfin\/skills\/missing\.md; judged the pending comment of job [0-9a-f-]{36}: read 1 comment: #1 marker pending "\.nibfin\/settings\.json has a bad path"; read 0 s after the stage Job was seen completed \(waited up to 300 s\)\)$/,
  );
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});
type Sim = ReturnType<typeof simulate>;

/**
 * A simulation whose Job for each attempt comes from `pick(case name, attempt number, sim)`
 * (when it returns undefined: ACCEPTED for the accepted case, else REJECTED). `attempts` lists every attempt in the order its Job started.
 */
function byAttempt(pick: (name: string, attempt: number, sim: Sim) => JobPlan | undefined, runners?: number) {
  const attempts: { name: string; attempt: number; issue: number }[] = [];
  const sim: Sim = simulate(
    (_repo, issue) => {
      const name = caseOf(sim, issue);
      const attempt = attempts.filter((x) => x.name === name).length + 1;
      attempts.push({ name, attempt, issue });
      return pick(name, attempt, sim) ?? (isAccepted(name) ? ACCEPTED : REJECTED);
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

/** One attempt entry of a run-out report: its Issue, its job and its commit, then why it was not paired. */
const entry = (a: number, issue: number, commit: string, why: string) =>
  `attempt ${a}: o/exec#${issue} \\(job [0-9a-f-]{36}, commit ${commit}\\): (?:the pending comment \\(code CONFIG_INVALID\\) names this job; )?${why}`;

/** The unattributed detail of a Job whose container ended before its commit was read. */
const GONE = 'the commit of the Job could not be read: podman exec \\d+ git -C /workspace rev-parse HEAD exited 125: .*no such container';

test("config-rejections: Jobs that ran on an already judged case's commit on every attempt are reported as run state naming the commits", async () => {
  const targets = ['symlink escape', 'missing file'];
  const source = CASES.findIndex((k) => k.name === 'wrong role name');
  const { sim, attempts } = byAttempt((name, _a, sim) =>
    targets.includes(name) ? { ...REJECTED, commit: of(sim.timeline, 'main')[source] } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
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
            esc(src),
            `its commit holds the files of case 'wrong role name', which was already judged \\(this case's commit is ${esc(commitOf(sim, x.issue))}\\)`,
          ),
        ),
      ),
    );
  }
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test("config-rejections: a rejection from a Job on an earlier, not yet judged case's commit judges that case on its own Issue, and its case is retried on its own commit", async () => {
  const [a, b] = ['symlink escape', 'missing file'];
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    // A's first rejection cannot be attributed (its Job's container is gone), which releases the next case's write.
    if (name === a && attempt === 1) return { ...REJECTED, commitGone: true };
    // B's first Job ran on A's commit, so it read A's .nibfin/settings.json; its pending comment names A's items only.
    if (name === b && attempt === 1)
      return {
        labels: ['pending'],
        comments: [pendingText('.nibfin/skills/escape.md')],
        log: '',
        commit: commitOf(sim, attempts.find((x) => x.name === a)?.issue as number),
      };
    return undefined;
  }, 2);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  for (const name of [a, b]) equal(out.reason.split(`${name}: the Issue gets pending`).length, 2, `${name} was not judged exactly once`);
  equal(attempts.filter((x) => x.name === a).length, 1);
  const mine = attempts.filter((x) => x.name === b);
  equal(mine.length, 2);
  // B's retry ran on its own commit: the one main held when the retry was opened.
  const retry = mine[1]?.issue as number;
  equal([...sim.jobs.values()].find((r) => r.issue === retry)?.commit, commitOf(sim, retry));
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});
test("config-rejections: a case's attempt that judged another case is listed as such when the case runs out of attempts", async () => {
  const [a, b] = ['symlink escape', 'missing file'];
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    if (name === a) return { ...REJECTED, commitGone: true };
    if (name !== b) return undefined;
    if (attempt === 1) return { ...REJECTED, commit: commitOf(sim, attempts.find((x) => x.name === a)?.issue as number) };
    return { ...REJECTED, commitGone: true };
  }, 2);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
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
      entry(1, mine[0]?.issue as number, esc(commitOf(sim, attempts.find((x) => x.name === a)?.issue as number)), '') +
        `it ran on the commit of case '${a}' and was judged as that case`,
    ),
  );
  for (const a2 of [2, 3]) match(f, new RegExp(entry(a2, mine[a2 - 1]?.issue as number, 'unknown', GONE)));
  ok(!/R7\.\d+: missing file: the (Issue gets pending|comment names|no agent ran)/.test(out.reason), out.reason);
});
test('config-rejections: a Job whose container was gone before inspection is judged on its first attempt', async () => {
  const { sim, attempts } = byAttempt((name) =>
    name === 'removed allowedDomains' ? { ...REJECTED, gone: true } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.filter((x) => x.name === 'removed allowedDomains').length, 1);
});

test('config-rejections: a Job on a commit no case wrote, or whose commit cannot be read, is retried, then reported as run state', async () => {
  const { sim, attempts } = byAttempt((name) => {
    if (name === 'JSON syntax error') return { ...REJECTED, commit: 'f'.repeat(40) };
    if (name === 'removed writerBackend') return { ...REJECTED, commit: 'HEAD' };
    return undefined;
  });
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  equal(attempts.filter((x) => x.name === 'JSON syntax error').length, MAX_ATTEMPTS);
  equal(attempts.filter((x) => x.name === 'removed writerBackend').length, MAX_ATTEMPTS);
  match(
    fs[0] ?? '',
    /^R7\.2: JSON syntax error: the case ran \(observed: run state: .*attempt 1: o\/exec#\d+ \(job \S+, commit f{40}\): the pending comment \(code CONFIG_INVALID\) names this job; no case wrote its commit \(this case's commit is \S+\), .*attempt 3: .*3 attempts were made\)$/,
  );
  match(
    fs[1] ?? '',
    /^R7\.10: removed writerBackend: the case ran \(observed: run state: .*attempt 1: o\/exec#\d+ \(job \S+, commit unknown\): the pending comment \(code CONFIG_INVALID\) names this job; the commit of the Job could not be read: podman exec \d+ git -C \/workspace rev-parse HEAD did not print a 40-digit commit id \(this case's commit is \S+\), .*attempt 3: .*3 attempts were made\)$/,
  );
});

test("config-rejections: the next case is written only after the previous rejection's Job commit was read, not at its container's start", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const { sim, attempts } = byAttempt((_name, attempt) =>
    attempts.length === 1 && attempt === 1 ? { ...REJECTED, commitHold: held } : undefined,
  4);
  const run = configRejections(() => sim.kit).run(ctxOf(sim));
  await until(() => of(sim.timeline, 'start').length === 1, 'the first Job to start');
  for (let t = 0; t < 200; t++) await tick();
  // The first container started, but the read of its commit is held: no further case is written or opened.
  equal(of(sim.timeline, 'main').length, 1, sim.timeline.join(', '));
  equal(of(sim.timeline, 'open').length, 1, sim.timeline.join(', '));
  release();
  const out = await run;
  equal(out.status, 'passed', out.reason);
  const [first, second] = of(sim.timeline, 'open');
  ok(
    sim.timeline.indexOf(`commit ${first}`) < sim.timeline.indexOf(`main ${of(sim.timeline, 'main')[1]}`),
    `case 1 was written before case 0's commit was read: ${sim.timeline.join(', ')}`,
  );
  ok(sim.timeline.indexOf(`main ${of(sim.timeline, 'main')[1]}`) < sim.timeline.indexOf(`open ${second}`));
});
test('config-rejections: with retries, no more attempts than Runners are in flight and every retried case passes', async () => {
  const retried = ['path outside the workspace', 'removed allowedDomains', 'dispatch, provider, credential, workflow and script keys'];
  const total = CASES.length + retried.length;
  // The first Job of a retried case cannot be attributed (its container is gone), so the case is attempted again.
  const { sim, attempts } = byAttempt((name, attempt) => (retried.includes(name) && attempt === 1 ? { ...REJECTED, commitGone: true } : undefined), 2);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  equal(attempts.length, total);
  ok(Math.max(...sim.openAtStart) <= 2, String(sim.openAtStart));
  deepEqual(listed(out.reason), SEQUENTIAL);
});
/** A time limit whose cutoff leaves `spare` ms more than one attempt's bound from the start of the fake clock. */
const limitWith = (spare: number) => ATTEMPT_BOUND + MARGIN + spare;

test("config-rejections: an unattributed case gets no further attempt that could not end before the scenario's cutoff", async () => {
  const target = LAST_REJECTED;
  const { sim, attempts } = byAttempt((name) => (name === target ? { ...REJECTED, commitGone: true, resultsAfterMs: 60_000 } : undefined), 1);
  // The target's first attempt takes 60 s, after which another could not end before the cutoff.
  const out = await configRejections(() => sim.kit).run(ctxOf(sim, limitWith(30_000)));
  equal(out.status, 'failed');
  equal(attempts.filter((x) => x.name === target).length, 1);
  match(
    out.reason,
    /^R7\.13: unknown models item: the case ran \(observed: run state: not judged in time: stopped at opening on o\/exec \(no Issue opened\); \d+ s remained before the scenario's time limit \(.*\); an attempt \(up to 1500 s\) could not end before the cutoff \(.*\); earlier attempts: attempt 1: .*the commit of the Job could not be read.*\)$/,
  );
});

/** Every case's run state of a not-started attempt, by the start of its failing check. */
const NOT_STARTED = /: the case ran \(observed: run state: not judged in time: stopped at opening on o\/exec \(no Issue opened\); \d+ s remained before the scenario's time limit \(.*\); an attempt \(up to 1500 s\) could not end before the cutoff /;
const CHECKS_PER_RUN = CASES.flatMap((k) => (k.expect === 'accepted' ? k.rules : [k.rule])).length;

test('config-rejections: first attempts that would overrun the limit are not opened and are reported as run state', async () => {
  const none = byAttempt(() => undefined, 1);
  const out = await configRejections(() => none.sim.kit).run(ctxOf(none.sim, limitWith(-1)));
  equal(out.status, 'failed');
  equal(none.attempts.length, 0);
  deepEqual(of(none.sim.timeline, 'open'), []);
  deepEqual(of(none.sim.timeline, 'main'), []);
  const fs = failures(out.reason);
  equal(fs.length, CHECKS_PER_RUN, out.reason);
  for (const f of fs) match(f, NOT_STARTED);

  // Only the first case's attempt fits: it takes 60 s, so none of the others is written or opened.
  const first = CASES[0]?.name as string;
  const some = byAttempt((name) => (name === first ? { ...REJECTED, resultsAfterMs: 60_000 } : undefined), 1);
  const end = limitWith(30_000);
  const partly = await configRejections(() => some.sim.kit).run(ctxOf(some.sim, end));
  equal(partly.status, 'failed');
  deepEqual(some.attempts.map((x) => x.name), [first]);
  equal(of(some.sim.timeline, 'main').length, 1);
  const rest = failures(partly.reason);
  equal(rest.length, CHECKS_PER_RUN - 1, partly.reason);
  for (const f of rest) match(f, NOT_STARTED);
  ok(some.sim.kit.now() < end);
});

/** Advances the fake clock to `at`. */
const advanceTo = (sim: Sim, at: number) => sim.kit.sleep(at - sim.kit.now());

/** A Job that moves the fake clock to `at` while it runs, then ends unless `never`. */
const jumping = (sim: Sim, at: number, plan: JobPlan, never = false): JobPlan => {
  const p: JobPlan = {
    ...plan,
    during: () => {
      const moved = advanceTo(sim, at);
      p.hold = never ? new Promise<void>(() => {}) : moved;
    },
  };
  return p;
};

/** The one attempt's check of the first case and, after it, every other case's not-started check. */
function cutRun(out: { status: string; reason: string }) {
  equal(out.status, 'failed');
  const [cut = '', ...rest] = failures(out.reason);
  equal(rest.length, CHECKS_PER_RUN - 1, out.reason);
  for (const f of rest) match(f, NOT_STARTED);
  ok(cut.startsWith('R7.2: JSON syntax error: the case ran (observed: run state: not judged in time: '), cut);
  return cut;
}

const END = limitWith(0);
const LEFT = `120 s remained before the scenario's time limit \\(${esc(new Date(END).toISOString())}\\)`;

test('config-rejections: a rejection wait cut at the margin is run state naming the wait, never an R7 verdict', async () => {
  const { sim, attempts } = byAttempt((_name, _a, sim) =>
    jumping(sim, ATTEMPT_BOUND - 120_000, { ...REJECTED, resultsAfterMs: Infinity }), 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim, END));
  const cut = cutRun(out);
  const issue = attempts[0]?.issue as number;
  const job = [...sim.jobs].find(([, j]) => j.issue === issue) as [string, { id: string }];
  match(
    cut,
    new RegExp(`stopped at the rejection wait on o/exec#${issue} \\(job ${job[1].id}, commit ${commitOf(sim, issue)}\\) in container ${job[0]}; ${LEFT}\\)$`),
  );
  ok(!/the (Issue gets pending|comment names|no agent ran)/.test(out.reason), out.reason);
  ok(sim.kit.now() < END);
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test('config-rejections: a Job that never ends is cut, and the scenario returns its own outcome before its limit', async () => {
  const { sim, attempts } = byAttempt((_name, _a, sim) => jumping(sim, ATTEMPT_BOUND, REJECTED, true), 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim, END));
  const cut = cutRun(out);
  equal(attempts.length, 1);
  match(cut, new RegExp(`stopped at the Job on o/exec#${attempts[0]?.issue} \\(job [0-9a-f-]{36}, commit [0-9a-f]+\\) in container \\d+; ${LEFT}`));
  ok(sim.kit.now() < END);
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test('config-rejections: a commit read that never returns is stopped at the cut and reported with the commit unknown', async () => {
  const { sim } = byAttempt((_name, _a, sim) =>
    jumping(sim, ATTEMPT_BOUND, { ...REJECTED, commitHold: new Promise<void>(() => {}) }), 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim, END));
  const cut = cutRun(out);
  match(cut, new RegExp(`stopped at (the Job|the rejection wait) on o/exec#\\d+ \\(job [0-9a-f-]{36}, commit unknown\\) in container \\d+; ${LEFT}`));
  const mine = sim.reads.filter((r) => sim.jobs.has(r.argv[2] ?? ''));
  equal(mine.length, 1);
  equal(mine[0]?.stops, 1);
  ok(sim.kit.now() < END);
});

/** Keeps the process alive while a test waits on a request that never answers. */
async function alive<T>(p: Promise<T>): Promise<T> {
  const timer = setInterval(() => {}, 1000);
  try {
    return await p;
  } finally {
    clearInterval(timer);
  }
}

/** Replaces the answer of the requests `pick` names with what `answer` returns. */
function onRequest(sim: Sim, pick: (method: string, path: string) => boolean, answer: (send: () => Promise<unknown>) => Promise<unknown>) {
  const real = sim.kit.github.rest;
  sim.kit.github.rest = ((method: string, path: string, ...rest: unknown[]) => {
    const send = () => (real as (...a: unknown[]) => Promise<unknown>)(method, path, ...rest);
    return pick(method, path) ? answer(send) : send();
  }) as typeof real;
}

test('config-rejections: an Issue read and a close that never answer are both cut before the limit', async () => {
  const { sim } = byAttempt(() => undefined, 1);
  const never = () => new Promise<never>(() => {});
  // The rejection wait's first read of the labels never answers.
  const list = sim.kit.github.list;
  sim.kit.github.list = (async (path: string, ...rest: unknown[]) => {
    if (!/\/issues\/\d+\/labels/.test(path)) return (list as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    await advanceTo(sim, END - 5_000);
    return never();
  }) as typeof list;
  onRequest(sim, (m, path) => m === 'PATCH' && /\/issues\/\d+$/.test(path), never);
  const out = await alive(configRejections(() => sim.kit).run(ctxOf(sim, END)));
  const cut = cutRun(out);
  match(cut, /stopped at the rejection wait on o\/exec#\d+ .*; 5 s remained .*; the close was cut too\)$/);
  ok(sim.kit.now() < END);
  ok(sim.logs.some((l) => /o\/exec#\d+ was left open: the close had not ended/.test(l)), sim.logs.join('\n'));
});

test('config-rejections: an attempt without a verdict that the cut reaches while closing is run state naming the close', async () => {
  const { sim, attempts } = byAttempt(() => ({ ...REJECTED, commitGone: true }), 1);
  onRequest(sim, (m, path) => m === 'PATCH' && /\/issues\/\d+$/.test(path), async (send) => {
    await advanceTo(sim, ATTEMPT_BOUND);
    // Longer than the cut's timer takes to re-read the clock.
    await new Promise((r) => setTimeout(r, 1_200));
    return send();
  });
  const out = await configRejections(() => sim.kit).run(ctxOf(sim, END));
  equal(attempts.length, 1);
  match(cutRun(out), new RegExp(`stopped at the close on o/exec#${attempts[0]?.issue} .*; ${LEFT}\\)$`));
});

test('config-rejections: after an abort no further case is written or opened, and every case fails with the reason', async () => {
  const sim = withAccepted(() => ({ ...REJECTED, hold: new Promise<void>(() => {}) }), { runners: 2 });
  const run = configRejections(() => sim.kit).run(ctxOf(sim));
  await until(() => of(sim.timeline, 'start').length === 1, 'a started Job');
  const at = sim.timeline.length;
  sim.abort();
  const out = await run;
  equal(out.status, 'failed');
  deepEqual(
    sim.timeline.slice(at).filter((e) => e.startsWith('main ') || e.startsWith('open ')),
    [],
  );
  const failures = out.reason.split(/; (?=R7\.)/);
  const expected = CASES.flatMap((k) => (k.expect === 'accepted' ? k.rules : [k.rule]).map((rule) => ({ rule, name: k.name })));
  equal(failures.length, expected.length, out.reason);
  expected.forEach((k, i) =>
    match(failures[i] ?? '', new RegExp(`^${k.rule.replace('.', '\\.')}: ${k.name}: the case ran \\(observed: .*harness budget of 190 min ran out`)),
  );
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    ['closed'],
  );
});

test('config-rejections: pending and the comment arriving late, within the bound, pass, and the wait ends as soon as both show', async () => {
  const target = 'wrong role name';
  const { sim } = byAttempt((name) => (name === target ? { ...REJECTED, resultsAfterMs: 60_000 } : undefined), 1);
  const began = sim.kit.now();
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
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
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  deepEqual(failures(out.reason), [
    'R7.7: symlink escape: the Issue gets pending (observed: labels: scope; read 300 s after the stage Job was seen completed (waited up to 300 s))',
    'R7.7: symlink escape: the comment names .nibfin/skills/escape.md (observed: missing .nibfin/skills/escape.md; no pending comment; read 0 comments; read 300 s after the stage Job was seen completed (waited up to 300 s))',
  ]);
});

/** A rejection from a Job whose container the Issue's first Job did not use: a later light Job writes the pending comment. */
test('config-rejections: a rejection written by a later Job of the Issue is judged on the commit that Job read, for an R7.7 case too', async () => {
  const targets = ['path outside the workspace', 'symlink escape', 'missing file'];
  const { sim, attempts } = byAttempt((name) =>
    targets.includes(name) ? { labels: [], comments: [], log: '', later: [{ stage: 'finish', ...REJECTED }] } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.length, CASES.length);
});

test("config-rejections: a pending comment written by a Job on another case's commit is run state naming the code, the job, the commit and the case, not an R7.7 failure", async () => {
  const target = 'missing file';
  const other = CASES[0]?.name as string;
  const { sim, attempts } = byAttempt((name, _a, sim) =>
    name === target
      ? {
          labels: [],
          comments: [],
          log: '',
          later: [{ stage: 'finish', labels: ['pending'], comments: [pendingText('.nibfin/settings.json is not valid JSON')], commit: of(sim.timeline, 'main')[0] }],
        }
      : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 1, out.reason);
  const f = fs[0] ?? '';
  ok(f.startsWith(`R7.7: ${target}: the case ran (observed: run state: `), f);
  equal(attempts.filter((x) => x.name === target).length, MAX_ATTEMPTS);
  const src = of(sim.timeline, 'main')[0] as string;
  match(
    f,
    new RegExp(
      `attempt 1: o/exec#\\d+ \\(job [0-9a-f-]{36}, commit ${src}\\): the pending comment \\(code CONFIG_INVALID\\) names this job; its commit holds the files of case '${other}', which was already judged`,
    ),
  );
  ok(!/R7\.\d+: missing file: the (Issue gets pending|comment names|no agent ran)/.test(out.reason), out.reason);
});

/** A job nibfin-host still lists as running, which no container of the watch matches; a light stage, so it takes no Runner slot. */
const LISTED = '11111111-2222-3333-4444-555555555555';
/** Lists the job on nibfin-host until the Issue is closed, so the Runner-idle check of a later attempt does not see it. */
function listJob(sim: Sim, issue: number, id = LISTED) {
  const job = { id, repo: EXEC, issue, stage: 'route', state: 'running', startedAt: new Date(0).toISOString() };
  sim.nibfin.jobs.push(job);
  const closed = () => sim.repo(EXEC).issues.find((i) => i.number === issue)?.state === 'closed';
  void until(closed, 'its Issue closed').then(() => sim.nibfin.jobs.splice(sim.nibfin.jobs.indexOf(job), 1));
}

test('config-rejections: a pending comment that names no job, or a job nibfin-host still lists but never seen, is run state, not an R7 failure', async () => {
  const lacking = new Map([
    ['missing file', '- Run: https://example.test/run/1'],
    ['symlink escape', '- Run: job 11111111-2222-3333-4444-555555555555'],
  ]);
  const { sim, attempts } = byAttempt((name) => {
    const run = lacking.get(name);
    if (run?.includes(LISTED)) listJob(sim, attempts.at(-1)?.issue as number);
    return run
      ? { labels: ['pending'], comments: [`<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n${run}\n\n.nibfin/skills/escape.md`], log: '' }
      : undefined;
  });
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  match(fs[0] ?? '', /^R7\.7: symlink escape: the case ran \(observed: run state: .*the pending comment \(code CONFIG_INVALID\) names this job; the job was not seen among the repository's Job containers/);
  match(fs[1] ?? '', /^R7\.7: missing file: the case ran \(observed: run state: .*\(job unknown, commit unknown\): the pending comment \(code CONFIG_INVALID\) names no job/);
  ok(!/R7\.\d+: (symlink escape|missing file): the (Issue gets pending|comment names|no agent ran)/.test(out.reason), out.reason);
});

/** The accepted case's checks of one rule, as a run lists them. */
const acceptedChecks = (rule: string) =>
  [
    'the Issue does not get pending',
    'no rejection comment names verify, workflow or run',
    'the Job went past the configuration check (an agent ran)',
  ].map((what) => `${rule}: ${ACCEPTED_CASE.name}: ${what}`);

/** The Issue's labels, as the simulated repository holds them after the run. */
const labelsOf = (sim: Sim, issue: number) => sim.repo(EXEC).issues.find((i) => i.number === issue)?.labels ?? [];

test('config-rejections: the accepted case declares a verify workflow, a verify command and waitForCi, and no deploy', () => {
  const [file] = ACCEPTED_CASE.files;
  equal(file?.path, '.nibfin/settings.json');
  deepEqual(JSON.parse(file && 'content' in file ? file.content : ''), {
    waitForCi: true,
    verify: { test: { workflow: 'ci.yml' }, e2e: { run: 'npm test' } },
  });
});

test('config-rejections: the accepted case passes under R7.1 and R7.15 when the Job on its commit publishes a Shape and sets no pending', async () => {
  const { sim, attempts } = byAttempt(() => undefined, 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  for (const check of [...acceptedChecks('R7.1'), ...acceptedChecks('R7.15')]) ok(out.reason.includes(check), check);
  const mine = attempts.filter((x) => x.name === ACCEPTED_CASE.name);
  equal(mine.length, 1);
  const issue = mine[0]?.issue as number;
  equal([...sim.jobs.values()].find((r) => r.issue === issue)?.commit, commitOf(sim, issue));
  // Only the accepted cases' Issues are paused; no rejection case's attempt is.
  deepEqual(
    attempts.filter((x) => labelsOf(sim, x.issue).includes('pause')).map((x) => x.name),
    ACCEPTED_CASES.map((k) => k.name),
  );
});

test('config-rejections: the accepted case fails when its Job is rejected naming verify, naming the job, the commit and the comment', async () => {
  const { sim, attempts } = byAttempt((name) =>
    name === ACCEPTED_CASE.name
      ? { labels: ['pending'], comments: [pendingText('.nibfin/settings.json: $.verify: unknown key')], log: '' }
      : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const issue = attempts.find((x) => x.name === ACCEPTED_CASE.name)?.issue as number;
  const job = [...sim.jobs.values()].find((r) => r.issue === issue)?.id as string;
  const at = `o/exec#${issue} (job ${job}, commit ${commitOf(sim, issue)})`;
  const fs = failures(out.reason);
  equal(fs.length, 6, out.reason);
  for (const [i, rule] of ['R7.1', 'R7.15'].entries()) {
    const mine = fs.slice(3 * i, 3 * i + 3);
    mine.forEach((f, j) => {
      ok(f.startsWith(`${acceptedChecks(rule)[j]} (observed: ${at}: `), f);
      ok(f.includes('$.verify: unknown key'), f);
    });
    ok(mine[1]?.includes(`the pending comment of job ${job} (code CONFIG_INVALID) names verify: `), mine[1]);
  }
});

test("config-rejections: the pending comment's own Run line is not counted as naming run", async () => {
  const { sim } = byAttempt((name) =>
    name === ACCEPTED_CASE.name
      ? { labels: ['shaped', 'pending'], comments: [pendingText('the Job could not finish')], log: '' }
      : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  deepEqual(
    failures(out.reason).map((f) => f.slice(0, f.indexOf(' (observed: '))),
    [acceptedChecks('R7.1')[0], acceptedChecks('R7.15')[0]],
  );
});

test('config-rejections: the accepted case fails when its Issue has no pending but no agent ran by the end of the wait', async () => {
  const { sim, attempts } = byAttempt((name) => (name === ACCEPTED_CASE.name ? { labels: [], comments: [], log: '' } : undefined), 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const issue = attempts.find((x) => x.name === ACCEPTED_CASE.name)?.issue as number;
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  for (const [i, rule] of ['R7.1', 'R7.15'].entries()) {
    const f = fs[i] ?? '';
    ok(f.startsWith(`${acceptedChecks(rule)[2]} (observed: o/exec#${issue} (job `), f);
    ok(f.includes(`commit ${commitOf(sim, issue)}): labels: `), f);
    ok(f.endsWith('read 0 comments; read 300 s after the stage Job was seen completed (waited up to 300 s))'), f);
  }
});

test("config-rejections: a rejection case's Job on the accepted case's commit judges the accepted case, and the rejection case is retried", async () => {
  const other = 'unknown models provider';
  const { sim, attempts } = byAttempt((name, attempt, sim) => {
    // The accepted case's first Job cannot be attributed, which releases the next case's write.
    if (name === ACCEPTED_CASE.name && attempt === 1) return { ...ACCEPTED, commitGone: true };
    // That next case's first Job ran on the accepted case's commit, so it read a valid .nibfin/settings.json.
    if (name === other && attempt === 1)
      return { ...ACCEPTED, commit: commitOf(sim, attempts.find((x) => x.name === ACCEPTED_CASE.name)?.issue as number) };
    return undefined;
  }, 2);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  for (const check of acceptedChecks('R7.15')) equal(out.reason.split(check).length, 2, check);
  equal(attempts.filter((x) => x.name === ACCEPTED_CASE.name).length, 1);
  equal(attempts.filter((x) => x.name === other).length, 2);
});

/** Nibfin rejects on the `route` container and starts no agent-stage container. */
const AT_ROUTE: JobPlan = { route: REJECTED, noAgent: true };

test('config-rejections: a rejection with no agent-stage container is judged on its first attempt, long before the agent Job bound', async () => {
  const { sim, attempts } = byAttempt((name) => (isAccepted(name) ? undefined : AT_ROUTE), 1);
  const began = sim.kit.now();
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.length, CASES.length);
  // Each rejected case took at most one re-read interval, not DEADLINE.rejected.
  const spent = sim.kit.now() - began;
  ok(spent <= REJECTIONS.length * 10_000, `the run took ${spent} ms`);
  ok(spent < DEADLINE.rejected);
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test('config-rejections: a rejection written by the route Job is judged on that Job and its commit', async () => {
  const target = 'missing file';
  const { sim, attempts } = byAttempt((name) =>
    name === target ? { route: { labels: ['pending'], comments: [pendingText('.nibfin/settings.json has a bad path')] }, noAgent: true } : undefined,
  1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const issue = attempts.find((x) => x.name === target)?.issue as number;
  const [, route] = [...sim.jobs].find(([, j]) => j.issue === issue) as [string, { id: string; commit: string }];
  equal(route.commit, commitOf(sim, issue));
  equal(failures(out.reason).length, 1, out.reason);
  match(
    out.reason,
    new RegExp(
      `^R7\\.7: missing file: the comment names \\.nibfin/skills/missing\\.md \\(observed: .*judged the pending comment of job ${route.id}: .*; read \\d+ s after the Issue was opened, before any agent-stage Job container started\\)$`,
    ),
  );
});

test('config-rejections: the accepted case rejected before any agent-stage container fails on pending and on no agent', async () => {
  const { sim } = byAttempt((name) => (name === ACCEPTED_CASE.name ? AT_ROUTE : undefined), 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  match(out.reason, /R7\.1: verify declared with waitForCi: the Issue does not get pending/);
  match(out.reason, /R7\.15: verify declared with waitForCi: the Job went past the configuration check \(an agent ran\)/);
});

test('config-rejections: the accepted case with an agent Job is paused at its start and judged on its published Shape', async () => {
  const { sim, attempts } = byAttempt(() => undefined, 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  const issue = attempts.find((x) => x.name === ACCEPTED_CASE.name)?.issue as number;
  const labels = sim.repo(EXEC).issues.find((i) => i.number === issue)?.labels ?? [];
  ok(labels.includes('pause') && labels.includes('shaped'), labels.join(', '));
});

test('config-rejections: a comment naming a job nibfin-host still lists but never seen, with no agent-stage container, is run state at the bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = LAST_REJECTED;
  const { sim, attempts } = byAttempt((name) => {
    if (name === target) listJob(sim, attempts.at(-1)?.issue as number);
    return name === target
      ? { route: { labels: ['pending'], comments: ['<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n- Run: job 11111111-2222-3333-4444-555555555555'] }, noAgent: true }
      : undefined;
  }, 1);
  const out = await pastBound(t, sim, configRejections(() => sim.kit).run(ctxOf(sim)));
  equal(out.status, 'failed');
  equal(attempts.filter((x) => x.name === target).length, MAX_ATTEMPTS);
  equal(failures(out.reason).length, 1, out.reason);
  match(out.reason, /^R7\.13: unknown models item: the case ran \(observed: run state: .*the job was not seen among the repository's Job containers/);
});

test('config-rejections: with neither a rejection nor an agent Job by the bound, the case fails naming the labels, the latest comment and the containers seen', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = LAST_REJECTED;
  const { sim, attempts } = byAttempt((name) =>
    name === target ? { route: { comments: ['Routing the Issue.'] }, noAgent: true } : undefined,
  1);
  const out = await pastBound(t, sim, configRejections(() => sim.kit).run(ctxOf(sim)));
  equal(out.status, 'failed');
  equal(attempts.filter((x) => x.name === target).length, 1);
  const issue = attempts.find((x) => x.name === target)?.issue as number;
  const [container, route] = [...sim.jobs].find(([, j]) => j.issue === issue) as [string, { id: string }];
  equal(failures(out.reason).length, 1, out.reason);
  match(
    out.reason,
    new RegExp(
      `^R7\\.13: unknown models item: the case ran \\(observed: timed out after 900 s waiting for the rejected Job container of o/exec#${issue} to start; o/exec#${issue} labels \\[scope\\]; latest comment: Routing the Issue\\.; Job containers seen for it: route \\(job ${route.id}, container ${container}\\)\\)$`,
    ),
  );
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

/** A light-stage container: it leaves the rejection and holds no git checkout. */
const LIGHT = { labels: ['pending'], comments: [pendingText(`.nibfin/settings.json ${ALL_NAMES}`)], noWorkspace: true };
const NO_GIT = /exited 128: fatal: not a git repository/;

test('config-rejections: a rejection written by a route Job without a git workspace is judged as its own case on the first attempt', async () => {
  const { sim, attempts } = byAttempt((name) => (isAccepted(name) ? undefined : { route: LIGHT, noAgent: true }), 2);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.length, CASES.length);
});

test('config-rejections: a failing check of a Job without a git workspace names its commit and where it came from', async () => {
  const target = 'missing file';
  const { sim, attempts } = byAttempt((name) =>
    name === target
      ? { route: { ...LIGHT, comments: [pendingText('.nibfin/settings.json has a bad path')] }, noAgent: true }
      : isAccepted(name)
        ? { route: LIGHT, noAgent: true }
        : undefined,
  1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  equal(attempts.length, CASES.length);
  // The rejected case is judged on its own .nibfin/settings.json.
  match(out.reason, /R7\.7: missing file: the comment names \.nibfin\/skills\/missing\.md/);
  const issue = attempts.find((x) => x.name === ACCEPTED_CASE.name)?.issue as number;
  const job = [...sim.jobs.values()].find((r) => r.issue === issue)?.id as string;
  ok(
    out.reason.includes(
      `o/exec#${issue} (job ${job}, commit ${commitOf(sim, issue)}) [commit taken as main's only unpaired case commit: the job's container has no git workspace]: `,
    ),
    out.reason,
  );
});

test('config-rejections: a rejection written by a later light Job without a git workspace is judged as its own case', async () => {
  const targets = ['path outside the workspace', 'symlink escape', 'missing file'];
  const { sim, attempts } = byAttempt((name) =>
    targets.includes(name) ? { labels: [], comments: [], log: '', later: [{ stage: 'finish', ...LIGHT }] } : undefined,
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(attempts.length, CASES.length);
});

test("config-rejections: another Issue's Job without a git workspace pairs nothing: retried, then run state naming both sources", async () => {
  const target = LAST_REJECTED;
  const { sim, attempts } = byAttempt((name, _a, sim) => {
    if (name === CASES[0]?.name) return { route: LIGHT, noAgent: true };
    if (name !== target) return undefined;
    // The pending comment names the route Job of the first fixture Issue.
    const [other] = [...sim.jobs.values()];
    const comment = `<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n- Run: job ${other?.id}`;
    return { route: { labels: ['pending'], comments: [comment], noWorkspace: true }, noAgent: true };
  }, 1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  equal(attempts.filter((x) => x.name === target).length, MAX_ATTEMPTS);
  equal(failures(out.reason).length, 1, out.reason);
  const other = attempts[0]?.issue as number;
  ok(out.reason.startsWith(`R7.13: ${target}: the case ran (observed: run state: `), out.reason);
  match(out.reason, /the pending comment \(code CONFIG_INVALID\) names this job; /);
  match(out.reason, NO_GIT);
  ok(out.reason.includes(`.git; the job's container names Issue #${other}, not this Issue (this case's commit is `), out.reason);
});

/** Fires the mocked agent Job bound whenever the run opened no further Issue for a while, until it ends. */
async function pastBound<T>(t: TestContext, sim: Sim, run: Promise<T>): Promise<T> {
  let over = false;
  const done = run.finally(() => (over = true));
  while (!over) {
    const opened = of(sim.timeline, 'open').length;
    for (let i = 0; i < 2000 && !over; i++) await tick();
    if (!over && of(sim.timeline, 'open').length === opened) t.mock.timers.tick(DEADLINE.rejected);
  }
  return done;
}

test('config-rejections: a light-stage Job that paired an attempt is kept as a light-stage-job sample, and the verdict is the same', async () => {
  const pick = (name: string) => (isAccepted(name) ? undefined : { route: LIGHT, noAgent: true });
  const samples: { name: string; source: string; text: string }[] = [];
  const plain = byAttempt(pick, 2);
  const without = await configRejections(() => plain.sim.kit).run(ctxOf(plain.sim));
  const { sim } = byAttempt(pick, 2);
  const out = await configRejections(() => sim.kit).run({
    ...ctxOf(sim),
    sample: (name, source, text) => void samples.push({ name, source, text }),
  });
  deepEqual(out, without);
  const kept = samples.filter((s) => s.name === 'light-stage-job');
  ok(kept.length >= 1);
  const last = kept.at(-1) as { source: string; text: string };
  const doc = JSON.parse(last.text) as Record<string, { id?: string; labels?: { stage?: string }; stage?: string; noWorkspace?: boolean; job?: string } | null>;
  equal(doc.commitRead?.noWorkspace, true);
  ok(doc.event?.id);
  ok(last.source.includes(doc.event?.id as string));
  // The projection the simulated watch inspected for this container, and the pending comment that paired it.
  ok(doc.projection && typeof doc.projection === 'object', 'the watch projection is kept');
  ok((doc.projection as { imageName?: string }).imageName, 'the projection names its image');
  ok(doc.pendingComment && typeof doc.pendingComment === 'object', 'the pending comment is kept');
  equal((doc.pendingComment as { job?: string }).job, (doc.event as { labels?: { job?: string } }).labels?.job);
});

/** A rejection from a job nibfin-host ran with no container, as it does for an invalid Containerfile. */
const BEFORE_CONTAINER: JobPlan = { noContainer: true, labels: ['pending'], comments: [pendingText(`.nibfin/Containerfile ${ALL_NAMES}`)] };

test('config-rejections: a rejection from a job that ran no container is judged as its own case on the first attempt, long before the agent Job bound', async () => {
  const { sim, attempts } = byAttempt((name) => (isAccepted(name) ? undefined : BEFORE_CONTAINER), 1);
  const began = sim.kit.now();
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  equal(attempts.length, CASES.length);
  deepEqual(listed(out.reason), SEQUENTIAL);
  equal(of(sim.timeline, 'containerless').length, REJECTIONS.length);
  ok(sim.kit.now() - began <= REJECTIONS.length * 30_000, `the run took ${sim.kit.now() - began} ms`);
  ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'));
});

test('config-rejections: a failing check of a job that ran no container names the commit and where it came from', async () => {
  const { sim, attempts } = byAttempt((name) =>
    name === ACCEPTED_CONTAINERFILE.name
      ? { ...BEFORE_CONTAINER, comments: [pendingText('.nibfin/Containerfile: line 2: RUN is wrong')] }
      : isAccepted(name)
        ? undefined
        : BEFORE_CONTAINER,
  1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const issue = attempts.find((x) => x.name === ACCEPTED_CONTAINERFILE.name)?.issue as number;
  ok(out.reason.includes(`o/exec#${issue} (job `), out.reason);
  ok(out.reason.includes(`, commit ${commitOf(sim, issue)}) [commit taken as main's only unpaired case commit: the job ran no container]: `), out.reason);
  match(out.reason, /R7\.18: Containerfile FROM nibfin with a trivial RUN: the Issue does not get pending/);
});

test("config-rejections: a job that ran no container is not paired while nibfin-host's status cannot be read, and is once it can", async () => {
  let failing = 0;
  const target = 'Containerfile COPY';
  const sim: Sim = simulate(
    (_repo, issue) => {
      const name = caseOf(sim, issue);
      if (name === target) return { ...BEFORE_CONTAINER, during: () => (failing = 3) };
      return isAccepted(name) ? ACCEPTED : REJECTED;
    },
    {
      runners: 1,
      respond: (argv) => (argv.join(' ').includes('status --json') && failing > 0 ? (failing--, { code: 1, stderr: 'status failed' }) : undefined),
    },
  );
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'passed', out.reason);
  equal(failing, 0);
  ok(sim.logs.some((l) => /reading nibfin-host's status for job .* failed: gh nibfin status --json exited 1/.test(l)), sim.logs.join('\n'));
});

test('config-rejections: the accepted Containerfile case passes on a published Shape, and a CONFIG_INVALID rejection of it fails R7.18 naming the file', async () => {
  const pass = byAttempt(() => undefined, 1);
  const good = await configRejections(() => pass.sim.kit).run(ctxOf(pass.sim));
  equal(good.status, 'passed', good.reason);
  for (const rule of ['R7.1', 'R7.18']) ok(good.reason.includes(`${rule}: ${ACCEPTED_CONTAINERFILE.name}: the Job went past the configuration check (an agent ran)`));
  const { sim } = byAttempt((name) =>
    name === ACCEPTED_CONTAINERFILE.name ? { labels: ['pending'], comments: [pendingText('.nibfin/Containerfile: line 2: RUN is wrong')], log: '' } : undefined,
  1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  match(out.reason, /R7\.18: Containerfile FROM nibfin with a trivial RUN: the Issue does not get pending/);
  match(out.reason, /R7\.18: Containerfile FROM nibfin with a trivial RUN: no rejection comment names .*names \.nibfin\/Containerfile, RUN/);
});

test('config-rejections: the accepted Containerfile case whose project environment did not build is run state, not an R7.18 failure', async () => {
  const { sim } = byAttempt((name) =>
    name === ACCEPTED_CONTAINERFILE.name
      ? { labels: ['pending'], comments: [buildComment(BUILD_LINES)], log: '' }
      : undefined,
  1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  for (const [i, rule] of ['R7.1', 'R7.18'].entries())
    match(fs[i] ?? '', new RegExp(`^${esc(rule)}: ${esc(ACCEPTED_CONTAINERFILE.name)}: the case ran \\(observed: run state: the project environment of job [0-9a-f-]{36} did not build \\(STAGE_IMAGE_BUILD_FAILED: R7\\.19-R7\\.22 are not judged here\\)`));
  for (const f of fs) {
    ok(f.includes(STEP_LINE), f);
    ok(f.includes('build output line 30'), f);
    ok(!f.includes('build output line 5 '), f);
    ok(f.length < 1500, `${f.length}`);
  }
  ok(!/the Issue does not get pending/.test(out.reason), out.reason);
});

test('buildFailureOf: quotes the step line whole and a bounded tail', () => {
  const r = buildFailureOf(buildComment(BUILD_LINES), []);
  equal(r?.step, STEP_LINE);
  ok(r?.tail.endsWith('build output line 30'));
  ok(!r?.tail.includes('build output line 5\n'));
  match(r?.tail ?? '', /^\(… 20 earlier lines not quoted\)/);
  ok((r?.tail.length ?? 0) <= 700);
});

test('buildFailureOf: a character cut inside a line is marked, with the dropped lines counted', () => {
  const r = buildFailureOf(buildComment(['first', 'x'.repeat(700), 'last']), []);
  match(r?.tail ?? '', /^\(… 1 earlier lines and the start of a line not quoted\)\n/);
  ok(r?.tail.endsWith('xxx\nlast'));
});

test('buildFailureOf: a character cut at a line start counts only the lines it drops', () => {
  const lines = ['y'.repeat(10), ...Array(8).fill('x'.repeat(66)), 'z'.repeat(64)];
  const r = buildFailureOf(buildComment(lines), []);
  match(r?.tail ?? '', /^\(… 1 earlier lines not quoted\)\nx/);
  ok(r?.tail.endsWith('z'.repeat(64)));
});

test('buildFailureOf: a fence line inside the output does not end the message early', () => {
  const r = buildFailureOf(buildComment(['a', '```', 'b', 'last line']), []);
  ok(r?.tail.endsWith('last line'));
});

test('buildFailureOf: redacts secrets before cutting, in the output and in the step line', () => {
  const secret = 'SECRETVALUE12345';
  // The raw line is 606 characters: a front cut to 600 made before redaction would drop the secret's first 6
  // characters and keep 'UE12345'.
  const cutInside = buildFailureOf(buildComment([`${secret}${'z'.repeat(590)}`]), [secret]);
  const cutAll = JSON.stringify(cutInside);
  ok(cutInside !== undefined, cutAll);
  for (const fragment of ['UE12345', '12345', 'SECRET']) ok(!cutAll.includes(fragment), cutAll);
  // The cut falls inside the only output line, so the report says the start of a line is not quoted.
  match(cutInside?.tail ?? '', /^\(… the start of a line not quoted\)\n/);
  const inStep = JSON.stringify(buildFailureOf(buildComment(['tail'], `${STEP_LINE} ${secret}`), [secret]));
  ok(!inStep.includes('SECRETVALUE'), inStep);
  ok(inStep.includes('secret value removed'), inStep);
});

test('buildFailureOf: nothing for a body without the message', () => {
  equal(buildFailureOf('<!-- nibfin:pending -->\n- Code: `X`\n\nThe full message is in the run log.\n', []), undefined);
});

test('config-rejections: the accepted Containerfile case whose job nibfin-host still runs with no container at the bound is run state naming the job', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sim, attempts } = byAttempt((name) => {
    if (name !== ACCEPTED_CONTAINERFILE.name) return undefined;
    listJob(sim, attempts.at(-1)?.issue as number, 'aaaaaaaa-2222-3333-4444-555555555555');
    return { route: { comments: ['Routing the Issue.'] }, noAgent: true };
  }, 1);
  const out = await pastBound(t, sim, configRejections(() => sim.kit).run(ctxOf(sim)));
  equal(out.status, 'failed');
  const fs = failures(out.reason);
  equal(fs.length, 2, out.reason);
  const issue = attempts.find((x) => x.name === ACCEPTED_CONTAINERFILE.name)?.issue as number;
  for (const f of fs) {
    ok(f.includes(`the case ran (observed: run state: job aaaaaaaa-2222-3333-4444-555555555555 (route) of o/exec#${issue} was still running on nibfin-host with no container after 900 s`), f);
    ok(f.includes('R7.19 is not judged here'), f);
  }
});

test("config-rejections: a job that ran no container is paired only while the attempt's commit is main's last case commit", () => {
  equal(containerlessUnsettled('a'.repeat(40), 'a'.repeat(40)), undefined);
  equal(
    containerlessUnsettled('b'.repeat(40), 'a'.repeat(40)),
    `the job ran no container and main's last case commit is now ${'b'.repeat(40)}, not this case's`,
  );
  match(containerlessUnsettled(undefined, 'a'.repeat(40)) ?? '', /main's last case commit is now unknown/);
});

/** The `checks` accepted case, which the simulations below target. */
const CHECKS_ACCEPTED = ACCEPTED_CASES.find((k) => k.name === 'checks declared as commands') as (typeof ACCEPTED_CASES)[number];
const CHECKS_REJECTED = 'checks not an array of commands';

test('config-rejections: the rejected checks case passes R7.23 on a pending comment naming both items, and fails when checks is missing or an agent ran', async () => {
  const pass = byAttempt(() => undefined, 1);
  const good = await configRejections(() => pass.sim.kit).run(ctxOf(pass.sim));
  equal(good.status, 'passed', good.reason);
  ok(good.reason.includes(`R7.23: ${CHECKS_REJECTED}: the comment names .nibfin/settings.json, checks`));
  const missing = byAttempt((name) => (name === CHECKS_REJECTED ? { labels: ['pending'], comments: [pendingText('.nibfin/settings.json is invalid')], log: '' } : undefined), 1);
  const bad = await configRejections(() => missing.sim.kit).run(ctxOf(missing.sim));
  equal(bad.status, 'failed');
  match(bad.reason, new RegExp(`R7\\.23: ${CHECKS_REJECTED}: the comment names`));
  const ran = byAttempt((name) => (name === CHECKS_REJECTED ? ACCEPTED : undefined), 1);
  const out = await configRejections(() => ran.sim.kit).run(ctxOf(ran.sim));
  equal(out.status, 'failed');
  match(out.reason, /R7\.23: .*/);
});

test('config-rejections: the accepted checks case passes under R7.1 and R7.23, and a CONFIG_INVALID rejection of it fails both naming checks', async () => {
  const pass = byAttempt(() => undefined, 1);
  const good = await configRejections(() => pass.sim.kit).run(ctxOf(pass.sim));
  equal(good.status, 'passed', good.reason);
  for (const rule of ['R7.1', 'R7.23']) ok(good.reason.includes(`${rule}: ${CHECKS_ACCEPTED.name}: the Job went past the configuration check (an agent ran)`));
  const { sim } = byAttempt((name) =>
    name === CHECKS_ACCEPTED.name ? { labels: ['pending'], comments: [pendingText('.nibfin/settings.json is invalid:\n- $.checks: expected a non-empty array of commands')], log: '' } : undefined,
  1);
  const out = await configRejections(() => sim.kit).run(ctxOf(sim));
  equal(out.status, 'failed');
  for (const rule of ['R7.1', 'R7.23']) {
    match(out.reason, new RegExp(`${esc(rule)}: ${esc(CHECKS_ACCEPTED.name)}: the Issue does not get pending`));
    match(out.reason, new RegExp(`${esc(rule)}: ${esc(CHECKS_ACCEPTED.name)}: no rejection comment names .*names \\.nibfin/settings\\.json, checks`));
  }
});
