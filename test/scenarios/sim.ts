import type { ExecOptions, ExecResult } from '../../src/host/exec.ts';
import { createGitHub } from '../../src/host/github.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../host/fakes.ts';
import { setup } from './kit.ts';

export const DIGEST = 'sha256:' + 'd'.repeat(64);
export const IMAGE = `ghcr.io/taco3064/nibfin@${DIGEST}`;

/** What simulated Nibfin does with one fixture Issue's first Job. */
export interface JobPlan {
  runner?: string;
  log?: string;
  comments?: string[];
  labels?: string[];
  memory?: number;
  /** Runs after the container started and before it died (for example an agent pushing to main). */
  during?: () => void;
  /** The stage Job's `head_sha`; main's head commit when the Issue was opened unless given. */
  headSha?: string;
  /** The container dies only once this settles, so a test can hold a Job in flight. */
  hold?: Promise<void>;
  /** The built-in `podman container inspect` answers "no such container" for this Job's container, as if it was gone before it could be inspected. */
  gone?: boolean;
  /**
   * The run id this Job's container reports in `NIBFIN_RUN_ID` (its container id unless
   * given). The run's Jobs list then holds a stage Job on its local Runner for every
   * container reporting that run id, so several Jobs can share one run.
   */
  runId?: string;
  /** The run is left out of the repository's runs listing, as if GitHub had not listed it yet. */
  unlisted?: boolean;
  /** The run shows in the repository's runs listing only this long (fake-clock ms) after it was created. */
  listedAfterMs?: number;
  /** The run's Jobs list holds only its route Job, no Job on a local Runner, until this long (fake-clock ms) after it was created. */
  jobsListedAfterMs?: number;
  /** `labels` and `comments` show on the Issue only this long (fake-clock ms) after the container died; Infinity for never. */
  resultsAfterMs?: number;
  /**
   * The run id the container reports in `NIBFIN_RUN_ID` while its own run (listed and holding its
   * stage Job) keeps the container id: the container reports a run that is not its own.
   */
  reportsRunId?: string;
  /**
   * The run's head commit is fixed only this long (fake-clock ms) after the container started:
   * until then the run is not listed, its GET answers 404 and its Jobs list holds no local Job.
   * Its `head_sha` (unless `headSha` is given) is main's head commit when the run is first read
   * after that time, so a write to main in between becomes its head commit.
   */
  runCreatedAfterMs?: number;
  /** The run's own `head_sha` (its GET and the runs listing), when it differs from its stage Job's. */
  runHeadSha?: string;
  /** The run's GET answers only once this settles, so a test can hold the read of the run. */
  runReadHold?: Promise<void>;
}

/** A workflow run the simulated runs listing serves besides the fixture Jobs' runs. */
export interface ListedRun {
  id: number;
  display_title: string;
  created_at: string;
  head_sha: string;
  /** The Jobs its Jobs list serves; only a route Job on a GitHub-hosted runner unless given. */
  jobs?: { id: number; name: string; runner_name: string | null; status: string; head_sha?: string }[];
}

const ROUTE_JOB = { id: 1, name: 'route', runner_name: 'GitHub Actions 1', status: 'completed' };

/** The ISO time of a fake-clock instant, as GitHub writes `created_at`. */
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

const tick = () => new Promise((r) => setImmediate(r));
export async function until(cond: () => boolean, what = 'the expected point') {
  for (let i = 0; i < 5000 && !cond(); i++) await tick();
  if (!cond()) throw new Error(`the simulation did not reach ${what}`);
}

/**
 * The fake host and GitHub with a simulated Nibfin: every fixture Issue opened gets one
 * Job container (start, then died) whose run, log, labels and comments `plan` returns.
 * `timeline` records, in order, `main <commit>` for each update of main, `open <n>`,
 * `start <n>` and `died <n>` for each fixture Issue, `run <n>` each time its run is read (its GET, or its
 * Jobs list holding its local Job), with the number of open Issues at
 * each start in `openAtStart`. `GET /repos/{r}/actions/runs` lists one stage run per Job
 * (titled `Nibfin · <repo>#<n> · scope`, created when its container started) plus `extraRuns`,
 * newest first and honouring `created>=`; `GET /repos/{r}/actions/runs/{id}` serves one of
 * those runs' `display_title` and `head_sha`; `GET /repos/{r}/issues/{n}` adds the Issue's `created_at`.
 * `runListings` counts the runs listings served.
 */
export function simulate(
  plan: (repo: string, issue: number) => JobPlan,
  extra: { respond?: (argv: string[], o: ExecOptions) => Partial<ExecResult> | undefined; runners?: number } = {},
) {
  type SimRun = { repo: string; issue: number; plan: JobPlan; headSha: string; createdAt: number; lateSha?: string };
  const runs = new Map<string, SimRun>();
  const extraRuns: ListedRun[] = [];
  const openedAt = new Map<string, number>();
  let runListings = 0;
  const timeline: string[] = [];
  const openAtStart: number[] = [];
  let next = 0;
  const h = setup({
    runners: extra.runners,
    respond: (argv, o) => {
      if (argv[1] === 'container' && argv[2] === 'inspect') {
        const run = runs.get(argv[3] ?? '');
        if (!run || run.plan.gone) return { code: 125, stderr: 'no such container' };
        return {
          stdout: JSON.stringify([
            {
              ImageName: IMAGE,
              HostConfig: {
                Memory: run.plan.memory ?? 3e9,
                NanoCpus: run.plan.memory === 0 ? 0 : 2e9,
                PidsLimit: 2048,
              },
              Config: { Env: [`NIBFIN_RUN_ID=${run.plan.reportsRunId ?? run.plan.runId ?? argv[3]}`, `NIBFIN_RUN_REPO=o/exec`] },
            },
          ]),
        };
      }
      return extra.respond?.(argv, o);
    },
  });
  const original = h.fake.fetch;
  const started: Promise<void>[] = [];
  /** Labels and comments a Job leaves after its container died, each shown once the fake clock reaches `at`. */
  const later: { at: number; show: () => void }[] = [];
  /** The first fixture Job run under `id` (its own, or the one its container reports via runId). */
  const runOf = (id: string) => [...runs].find(([c, r]) => (r.plan.runId ?? c) === id)?.[1];
  const titleOf = (r: { repo: string; issue: number }) => `Nibfin · ${r.repo}#${r.issue} · scope`;
  /** Whether the run exists on GitHub yet; a late run's head commit is fixed on its first read after it exists. */
  const exists = (r: SimRun) => {
    if (r.plan.runCreatedAfterMs === undefined) return true;
    if (h.kit.now() < r.createdAt + r.plan.runCreatedAfterMs) return false;
    r.lateSha ??= h.repo(r.repo).branches.get('main') ?? '';
    return true;
  };
  /** The run's head commit: the plan's, else main's when the run was fixed. */
  const headOf = (r: SimRun) => r.plan.headSha ?? r.lateSha ?? r.headSha;
  /** The run's own head commit, as its GET and the runs listing name it. */
  const runHeadOf = (r: SimRun) => r.plan.runHeadSha ?? headOf(r);
  /** When the run was created, as GitHub lists it. */
  const createdOf = (r: SimRun) => r.createdAt + (r.plan.runCreatedAfterMs ?? 0);
  const fetchFn: typeof fetch = async (input, init) => {
    for (let i = later.length - 1; i >= 0; i--)
      if ((later[i]?.at ?? Infinity) <= h.kit.now()) later.splice(i, 1)[0]?.show();
    const url = new URL(String(input));
    let m = /\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname);
    if (m && !runOf(m[1] as string)) {
      const extra = extraRuns.find((r) => String(r.id) === m?.[1]);
      if (extra) return new Response(JSON.stringify({ total_count: 1, jobs: extra.jobs ?? [ROUTE_JOB] }));
    }
    if (m) {
      const id = m[1] as string;
      const own = runOf(id);
      if (own && (!exists(own) || h.kit.now() < own.createdAt + (own.plan.jobsListedAfterMs ?? 0)))
        return new Response(JSON.stringify({ total_count: 1, jobs: [ROUTE_JOB] }));
      if (own) timeline.push(`run ${own.issue}`);
      // Every container that reports this run id; without a runId override that is only the one container whose id it is.
      const shared = [...runs].filter(([c, r]) => r.plan.runId === id || (c === id && r.plan.runId === undefined));
      if ([...runs.values()].some((r) => r.plan.runId === id))
        return new Response(
          JSON.stringify({
            total_count: shared.length + 1,
            jobs: [
              { id: 1, name: 'route', runner_name: 'GitHub Actions 1', status: 'completed' },
              ...shared.map(([c, r]) => ({
                id: Number(c),
                name: 'stage',
                runner_name: r.plan.runner ?? 'myhost-1a2b3c4d-claude-1',
                status: 'completed',
                head_sha: headOf(r),
              })),
            ],
          }),
        );
      const run = runs.get(id);
      return new Response(
        JSON.stringify({
          total_count: 2,
          jobs: [
            { id: 1, name: 'route', runner_name: 'GitHub Actions 1', status: 'completed' },
            {
              id: Number(m[1]),
              name: 'stage',
              runner_name: run?.plan.runner ?? 'myhost-1a2b3c4d-claude-1',
              status: 'completed',
              head_sha: run ? headOf(run) : '',
            },
          ],
        }),
      );
    }
    const method = init?.method ?? 'GET';
    const single = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/.exec(url.pathname);
    if (method === 'GET' && single) {
      const id = single[1] as string;
      const own = runOf(id);
      await own?.plan.runReadHold;
      const listedRun = extraRuns.find((r) => String(r.id) === id);
      const found = own
        ? exists(own)
          ? { title: titleOf(own), sha: runHeadOf(own) }
          : undefined
        : listedRun && { title: listedRun.display_title, sha: listedRun.head_sha };
      if (own && found) timeline.push(`run ${own.issue}`);
      return found === undefined
        ? new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
        : new Response(JSON.stringify({ id: Number(id), display_title: found.title, head_sha: found.sha }));
    }
    if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(url.pathname)) {
      runListings++;
      const from = /^>=(.+)$/.exec(url.searchParams.get('created') ?? '')?.[1];
      const byId = new Map<string, ListedRun>();
      for (const [c, r] of runs) {
        const id = r.plan.runId ?? c;
        if (r.plan.unlisted || byId.has(id) || !exists(r) || h.kit.now() < r.createdAt + (r.plan.listedAfterMs ?? 0)) continue;
        byId.set(id, {
          id: Number(id),
          display_title: titleOf(r),
          created_at: iso(createdOf(r)),
          head_sha: runHeadOf(r),
        });
      }
      const all = [...byId.values(), ...extraRuns]
        .filter((r) => !from || Date.parse(r.created_at) >= Date.parse(from))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
      const page = Number(url.searchParams.get('page') ?? '1');
      return new Response(JSON.stringify({ total_count: all.length, workflow_runs: page === 1 ? all : [] }));
    }
    const issueGet = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url.pathname);
    if (method === 'GET' && issueGet) {
      const res = await original(input, init);
      if (!res.ok) return res;
      const at = openedAt.get(`${issueGet[1]}#${issueGet[2]}`);
      const data = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify(at === undefined ? data : { ...data, created_at: iso(at) }));
    }
    m = /\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname);
    if (m) return new Response(runs.get(m[1] as string)?.plan.log ?? '');
    const res = await original(input, init);
    const main = /^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/main$/.exec(url.pathname);
    if (main && init?.method === 'PATCH' && res.ok) timeline.push(`main ${h.repo(main[1] as string).branches.get('main')}`);
    const created = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname);
    if (created && init?.method === 'POST' && res.status === 201) {
      const repo = created[1] as string;
      const { number } = (await res.clone().json()) as { number: number };
      timeline.push(`open ${number}`);
      openedAt.set(`${repo}#${number}`, h.kit.now());
      started.push(runJob(repo, number, h.repo(repo).branches.get('main') ?? ''));
    }
    return res;
  };
  async function runJob(repo: string, number: number, headSha: string) {
    await until(() => h.events.watching(repo, number).length > 0, `a watch on ${repo}#${number}`);
    const p = plan(repo, number);
    const id = String(100 + ++next);
    runs.set(id, { repo, issue: number, plan: p, headSha, createdAt: h.kit.now() });
    openAtStart.push(h.repo(repo).issues.filter((i) => i.state === 'open').length);
    timeline.push(`start ${number}`);
    h.events.emitFor(repo, number, JSON.stringify({ ID: id, Status: 'start' }));
    await tick();
    p.during?.();
    await p.hold;
    const show = () => {
      const issue = h.repo(repo).issues.find((i) => i.number === number);
      if (!issue) return;
      issue.labels = [...new Set([...(issue.labels ?? []), ...(p.labels ?? [])])];
      issue.comments = [...(issue.comments ?? []), ...(p.comments ?? [])];
    };
    if (p.resultsAfterMs === undefined) show();
    else later.push({ at: h.kit.now() + p.resultsAfterMs, show });
    timeline.push(`died ${number}`);
    h.events.emitFor(repo, number, JSON.stringify({ ID: id, Status: 'died' }));
  }
  // A re-reading wait advances the fake clock without yielding to setImmediate; one tick per
  // sleep lets the simulated Job go on, as real time would.
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    await tick();
    await sleep(ms);
  };
  h.kit.github = createGitHub(() => 'tok', fetchFn);
  h.kit.fetch = fetchFn;
  return { ...h, runs, timeline, openAtStart, extraRuns, runListings: () => runListings };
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
