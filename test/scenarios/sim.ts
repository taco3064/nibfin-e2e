import type { ExecOptions, ExecResult, Running } from '../../src/host/exec.ts';
import { createGitHub } from '../../src/host/github.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../host/fakes.ts';
import { setup } from './kit.ts';
import { eventLine, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

export const DIGEST = 'sha256:' + 'd'.repeat(64);
export const IMAGE = `ghcr.io/taco3064/nibfin@${DIGEST}`;

/** A later Job of a fixture Issue; `{job}` in a comment is replaced by the Job's own id. */
export interface LaterJob {
  stage?: string;
  labels?: string[];
  comments?: string[];
  commit?: string;
  commitGone?: boolean;
  noWorkspace?: boolean;
  /** The exact exit code and output of the commit read, in place of the fixed answers above (for example a recorded real git output). */
  commitOutput?: { code: number; stdout: string; stderr: string };
}

/** What simulated Nibfin does with one fixture Issue's first Job. `{job}` in a comment is replaced by the Job's own id. */
export interface JobPlan {
  /** The Job's host log. */
  log?: string;
  comments?: string[];
  labels?: string[];
  memory?: number;
  /** Runs after the container started and before it died (for example an agent pushing to main). */
  during?: () => void;
  /** What `git rev-parse HEAD` prints in the Job's container; main's head commit when the Issue was opened unless given. */
  commit?: string;
  /** The container answers the commit read only once this settles, so a test can hold that read. */
  commitHold?: Promise<void>;
  /** The container ended before the commit could be read. */
  commitGone?: boolean;
  /** The container holds no git checkout, as a light-stage Job's does: the commit read exits 128. */
  noWorkspace?: boolean;
  /** The exact exit code and output of the commit read, in place of the fixed answers of `commit`, `commitGone` and `noWorkspace`. */
  commitOutput?: { code: number; stdout: string; stderr: string };
  /** The container dies only once this settles, so a test can hold a Job in flight. */
  hold?: Promise<void>;
  /** The built-in `podman container inspect` answers "no such container" for this Job's container, as if it was gone before it could be inspected. */
  gone?: boolean;
  /** The container's events carry no job id. */
  unlabelled?: boolean;
  /**
   * Jobs of the same Issue that run after this one ended, each a container of its own with its own
   * commit (main's head when it starts, unless given), labels and comments; a container whose
   * stage is `route` or `finish` is a light Job.
   */
  later?: LaterJob[];
  /**
   * The Issue's `route` container leaves these labels and comments and answers the commit read
   * (main's head when the Issue was opened, unless given); it is then in `jobs` too.
   */
  route?: Omit<LaterJob, 'stage'>;
  /** No agent Job runs after the `route` container, nor any `later` Job. */
  noAgent?: boolean;
  /**
   * The Issue's Job runs no container, as nibfin-host rejects a bad Containerfile before it starts
   * one: status lists the job as running until `hold` settles, and then its `labels` and
   * `comments` are written and the job is no longer listed. `during` runs while it is listed.
   */
  noContainer?: boolean;
  /** `labels` and `comments` show on the Issue only this long (fake-clock ms) after the container died; Infinity for never. */
  resultsAfterMs?: number;
}

/** The ISO time of a fake-clock instant, as GitHub writes `created_at`. */
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

const tick = () => new Promise((r) => setImmediate(r));
export async function until(cond: () => boolean, what = 'the expected point') {
  for (let i = 0; i < 5000 && !cond(); i++) await tick();
  if (!cond()) throw new Error(`the simulation did not reach ${what}`);
}

/**
 * The fake host and GitHub with a simulated Nibfin: every fixture Issue opened gets a `route`
 * container, as nibfin-host runs one first, and then one agent Job container (start, then died)
 * whose host log, labels and comments `plan` returns. A finished Job has a Worker record.
 * `timeline` records, in order, `main <commit>` for each update of main, `open <n>`, `start <n>`
 * and `died <n>` for each fixture Issue and `commit <n>` when its Job's commit was read, with the
 * number of open Issues at each start in `openAtStart`. `jobs` has each agent and `later` Job by
 * container id, and a `route` Job only when the plan sets `route`.
 */
export function simulate(
  plan: (repo: string, issue: number) => JobPlan,
  extra: { respond?: (argv: string[], o: ExecOptions) => Partial<ExecResult> | undefined; runners?: number } = {},
) {
  type SimJob = { repo: string; issue: number; plan: JobPlan; commit: string; id: string };
  const jobs = new Map<string, SimJob>();
  const timeline: string[] = [];
  const openAtStart: number[] = [];
  let next = 0;
  /** The `route` containers so far: each gets its own id, also when no agent Job follows one. */
  let routes = 0;
  const h = setup({
    runners: extra.runners,
    respond: (argv, o) => {
      if (argv[1] === 'container' && argv[2] === 'inspect') {
        const job = jobs.get(argv[3] ?? '');
        if (!job || job.plan.gone) return { code: 125, stderr: 'no such container' };
        return {
          stdout: JSON.stringify([
            {
              ImageName: IMAGE,
              HostConfig: {
                Memory: job.plan.memory ?? 3e9,
                NanoCpus: job.plan.memory === 0 ? 0 : 2e9,
                PidsLimit: 2048,
              },
              Config: { Env: ['GH_TOKEN=job-token'] },
            },
          ]),
        };
      }
      return extra.respond?.(argv, o);
    },
  });
  const run = h.kit.exec;
  /** What the commit read of a Job's container ends with. */
  const readOf = async (job: SimJob, container: string): Promise<ExecResult> => {
    await job.plan.commitHold;
    timeline.push(`commit ${job.issue}`);
    if (job.plan.commitOutput) return { ...job.plan.commitOutput };
    if (job.plan.noWorkspace)
      return { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' };
    return job.plan.commitGone
      ? { code: 125, stdout: '', stderr: `Error: no container with name or ID "${container}" found: no such container` }
      : { code: 0, stdout: `${job.commit}\n`, stderr: '' };
  };
  const jobOf = (argv: string[]) => (argv[1] === 'exec' ? jobs.get(argv[2] ?? '') : undefined);
  h.kit.exec = async (argv, o) => {
    const job = jobOf(argv);
    return job ? readOf(job, argv[2] ?? '') : run(argv, o);
  };
  /** The commit reads started as stoppable children, with how often each was stopped. */
  const reads: { argv: string[]; stops: number }[] = [];
  /** The same commit read as a stoppable child; its wait ends once the child ends, as no pattern is waited for. */
  const startRead = (argv: string[]): Running => {
    const job = jobOf(argv);
    if (!job) throw new Error(`the simulation starts no child for ${argv.join(' ')}`);
    const read = { argv, stops: 0 };
    reads.push(read);
    let result: ExecResult | undefined;
    const ended = readOf(job, argv[2] ?? '').then((r) => (result = r));
    return {
      output: () => (result ? result.stdout + result.stderr : ''),
      waitFor: async (pattern) => {
        await ended;
        throw new Error(`exited before printing ${pattern}`);
      },
      stop: async () => {
        read.stops++;
        return result ?? { code: 137, stdout: '', stderr: '' };
      },
    };
  };
  const original = h.fake.fetch;
  const started: Promise<void>[] = [];
  /** The fixture Issues whose containers are still starting. */
  const starting = new Set<string>();
  /** Labels and comments a Job leaves after its container died, each shown once the fake clock reaches `at`. */
  const later: { at: number; show: () => void }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    for (let i = later.length - 1; i >= 0; i--)
      if ((later[i]?.at ?? Infinity) <= h.kit.now()) later.splice(i, 1)[0]?.show();
    const url = new URL(String(input));
    const res = await original(input, init);
    const main = /^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/main$/.exec(url.pathname);
    if (main && init?.method === 'PATCH' && res.ok) timeline.push(`main ${h.repo(main[1] as string).branches.get('main')}`);
    const created = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname);
    if (created && init?.method === 'POST' && res.status === 201) {
      const repo = created[1] as string;
      const { number } = (await res.clone().json()) as { number: number };
      timeline.push(`open ${number}`);
      const key = `${repo}#${number}`;
      starting.add(key);
      started.push(runJob(repo, number, h.repo(repo).branches.get('main') ?? '').finally(() => starting.delete(key)));
    }
    return res;
  };
  /** Adds a container and emits its event to every watch of its repository, as Podman's filter does. */
  const start = (c: FakeContainer) => {
    h.nibfin.containers.push(c);
    h.events.emitFor(c.repo, eventLine('start', c));
  };
  const end = (c: FakeContainer) => {
    c.endedAt = h.kit.now();
    h.events.emitFor(c.repo, eventLine('died', c));
  };
  /** Adds a Job's labels and comments to its Issue; `{job}` becomes the Job's id. */
  const leave = (repo: string, number: number, job: string, l: Omit<LaterJob, 'stage'>) => {
    const issue = h.repo(repo).issues.find((i) => i.number === number);
    if (!issue) return;
    issue.labels = [...new Set([...(issue.labels ?? []), ...(l.labels ?? [])])];
    issue.comments = [...(issue.comments ?? []), ...(l.comments ?? []).map((x) => x.replaceAll('{job}', job))];
  };
  async function runJob(repo: string, number: number, head: string) {
    // A watch of another Issue may be open already, so the ticks give this Issue's own watch the time to open.
    await until(() => h.events.watching(repo).length > 0, `a watch on ${repo}#${number}`);
    for (let i = 0; i < 5; i++) await tick();
    const routeId = 900 + routes++;
    const route: FakeContainer = { id: String(routeId), repo, issue: number, job: jobId(routeId), stage: 'route', startedAt: h.kit.now() };
    const p = plan(repo, number);
    const r = p.route;
    if (r) {
      const rp: JobPlan = { ...(r.commitGone ? { commitGone: true } : {}), ...(r.noWorkspace ? { noWorkspace: true } : {}), ...(r.commitOutput ? { commitOutput: r.commitOutput } : {}) };
      jobs.set(route.id, { repo, issue: number, plan: rp, commit: r.commit ?? head, id: route.job });
    }
    start(route);
    if (r) {
      await tick();
      leave(repo, number, route.job, r);
    }
    end(route);
    if (p.noAgent) return;
    if (p.noContainer) {
      const ghost = jobId(100 + ++next);
      const listed = { id: ghost, repo, issue: number, stage: 'shape', state: 'running', startedAt: new Date(h.kit.now()).toISOString() };
      h.nibfin.jobs.push(listed);
      timeline.push(`containerless ${number}`);
      await tick();
      starting.delete(`${repo}#${number}`);
      p.during?.();
      await p.hold;
      leave(repo, number, ghost, p);
      h.nibfin.jobs.splice(h.nibfin.jobs.indexOf(listed), 1);
      return;
    }
    const id = String(100 + ++next);
    const job = jobId(100 + next);
    jobs.set(id, { repo, issue: number, plan: p, commit: p.commit ?? head, id: job });
    openAtStart.push(h.repo(repo).issues.filter((i) => i.state === 'open').length);
    timeline.push(`start ${number}`);
    const c: FakeContainer = { id, repo, issue: number, job, stage: 'shape', provider: 'scripted', startedAt: h.kit.now() };
    if (p.unlabelled) c.job = '';
    start(c);
    await tick();
    starting.delete(`${repo}#${number}`);
    p.during?.();
    await p.hold;
    const show = () => {
      const issue = h.repo(repo).issues.find((i) => i.number === number);
      if (!issue) return;
      issue.labels = [...new Set([...(issue.labels ?? []), ...(p.labels ?? [])])];
      issue.comments = [...(issue.comments ?? []), ...(p.comments ?? []).map((x) => x.replaceAll('{job}', job))];
    };
    if (p.resultsAfterMs === undefined) show();
    else later.push({ at: h.kit.now() + p.resultsAfterMs, show });
    timeline.push(`died ${number}`);
    h.nibfin.logs.set(job, p.log ?? '');
    h.nibfin.records.push({
      repo,
      issue: number,
      stage: 'shape',
      host: h.nibfin.name,
      startedAt: new Date(c.startedAt).toISOString(),
      endedAt: new Date(h.kit.now()).toISOString(),
      result: 'success',
    });
    end(c);
    for (const l of p.later ?? []) {
      const lid = String(100 + ++next);
      const ljob = jobId(100 + next);
      const lp: JobPlan = { ...(l.commitGone ? { commitGone: true } : {}), ...(l.noWorkspace ? { noWorkspace: true } : {}), ...(l.commitOutput ? { commitOutput: l.commitOutput } : {}) };
      jobs.set(lid, { repo, issue: number, plan: lp, commit: l.commit ?? h.repo(repo).branches.get('main') ?? '', id: ljob });
      const lc: FakeContainer = { id: lid, repo, issue: number, job: ljob, stage: l.stage ?? 'finish', startedAt: h.kit.now() };
      start(lc);
      await tick();
      leave(repo, number, ljob, l);
      end(lc);
    }
  }
  // A re-reading wait advances the fake clock without yielding to setImmediate; one tick per
  // sleep lets the simulated Job go on, as real time would. Containers start within moments of
  // their Issue, so a sleep taken while one is still starting passes no time on the fake clock.
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    const early = starting.size > 0;
    await tick();
    await sleep(early ? 0 : ms);
  };
  h.kit.github = createGitHub(() => 'tok', fetchFn);
  h.kit.fetch = fetchFn;
  return { ...h, jobs, timeline, openAtStart, start: startRead, reads };
}

export function ctxFor(facts: Record<string, Record<string, unknown>> = {}): RunContext {
  return {
    ...fakeHostContext,
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false },
    log: () => {},
    defer: () => {},
    upcoming: () => [],
    facts: (id) => facts[id] ?? (id === 'nibfin' ? { imageDigest: DIGEST } : undefined),
  };
}
