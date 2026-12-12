// Proposal R9.40, R9.44, R9.11 and R9.57: the public site's Live page.
import type { GitHub } from '../../src/host/github.ts';
import {
  TOKEN_PATTERN,
  check,
  liveLeaks,
  messageKind,
  snapshotOpenIssues,
  snapshotRepos,
} from '../dashboard/checks.ts';
import { openIssues, sleep, until } from '../dashboard/github.ts';
import { bodyText, defineScenario, openPage, readRunnerRows } from '../dashboard/support.ts';
import { message, precondition, redact } from '../lib/check.ts';
import { latestImageCommit, mainDigest, placeAgainstImage, placeBuild } from '../lib/image.ts';
import type { BuildFact, ImageFact } from '../lib/image.ts';
import { WorkerLiveError, readLiveBuild } from '../lib/worker-live.ts';
import {
  GRID_NOT_JUDGED,
  PRODUCTION_WORKER_URL,
  cells,
  dataProblems,
  gridMismatch,
  judgeUnlisted,
  liveRunners,
  pageJobs,
  pageProblems,
  pageStep,
  runnerSummary,
  watchJobs,
  withoutWork,
} from './live-runners.ts';
import type { PageWatch } from './live-runners.ts';

export const LIVE_URL = 'https://taco3064.github.io/gh-nibfin/live/';
export const NIBFIN_REPOS = ['nibfin-core', 'gh-nibfin', 'nibfin-e2e', 'nibfin-plugin'];
const OWNER = 'taco3064';
/** How long the page has to show the grid and a job of the latest data. */
const PAGE_JOB_MS = 10_000;

/** Self-hosted runner names from the R9.40 repositories' recent Nibfin job records. */
async function selfHostedRunnerNames(gh: GitHub): Promise<string[]> {
  const names = new Set<string>();
  for (const repo of NIBFIN_REPOS) {
    const { data } = await gh.rest<{ workflow_runs: { id: number; name: string }[] }>(
      'GET',
      `/repos/${OWNER}/${repo}/actions/runs?per_page=30`,
    );
    for (const run of data.workflow_runs.filter((r) => /^nibfin\b/i.test(r.name)).slice(0, 15)) {
      const jobs = await gh.rest<{ jobs: { runner_name: string | null; labels: string[] }[] }>(
        'GET',
        `/repos/${OWNER}/${repo}/actions/runs/${run.id}/jobs`,
      );
      for (const j of jobs.data.jobs) if (j.runner_name && j.labels.includes('self-hosted')) names.add(j.runner_name);
    }
  }
  return [...names];
}

export interface PlaceReads {
  github: Pick<GitHub, 'rest'>;
  fetch: typeof fetch;
  signal: AbortSignal;
}

/**
 * Where the build of the production Nibfin Worker (Proposal R2.11), which serves the Live page, stands
 * against the latest image, GHCR `:main`. Only public facts are read, and the Worker gets no
 * credential. `runState` is set when the Worker answers 404 (not deployed yet) or is behind the latest
 * image: production is deployed only after the gate passes (R8.39). A failed read is a fact of the
 * placement; only an abort of the run is thrown.
 */
export async function placeProductionWorker({
  github,
  fetch: fetchFn,
  signal,
}: PlaceReads): Promise<{ runState: boolean; text: string }> {
  const fact = async <T>(read: () => Promise<T>): Promise<T | { error: string }> => {
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) throw error;
      return { error: message(error) };
    }
  };
  let notDeployed = false;
  const build: BuildFact = await fact(async () => {
    try {
      return { commit: await readLiveBuild(fetchFn, { workerUrl: PRODUCTION_WORKER_URL }, signal) };
    } catch (error) {
      if (error instanceof WorkerLiveError && error.status === 404) notDeployed = true;
      throw error;
    }
  });
  const readImage = async (): Promise<ImageFact> => {
    const digest = await fact(() => mainDigest(fetchFn));
    if (typeof digest !== 'string') return digest;
    return { digest, ...(await fact(() => latestImageCommit(github, digest, fetchFn))) };
  };
  const image = await readImage();
  const place = await placeAgainstImage(github, build, image, signal);
  const placed = placeBuild({ build, image, ...(place && { place }) });
  if (!notDeployed) return { runState: placed.behind, text: placed.text };
  const latest =
    'error' in image
      ? `the commit of the latest image${image.digest ? ` ${image.digest}` : ''} could not be found: ${image.error}`
      : `the latest image ${image.digest} is of the commit ${image.newSha}`;
  return {
    runState: true,
    text: `the production Worker ${PRODUCTION_WORKER_URL} answers 404 on /live; it is not deployed yet (Proposal R8.39); ${latest}`,
  };
}

/**
 * The R9.57 verdict on the data of every snapshot: what fails it, and what was not judged because the
 * production Worker is behind or not deployed. The Worker is placed once, and only when a snapshot lacks
 * station fields an older build does not send.
 */
export async function judgeData(
  snapshots: unknown[],
  reads: PlaceReads,
): Promise<{ problems: string[]; notReached: string[] }> {
  const found = snapshots.map((data) => dataProblems(data, NIBFIN_REPOS));
  const problems = found.flatMap((f) => f.problems);
  const unlisted = found.flatMap((f) => f.unlisted);
  if (!unlisted.length) return { problems, notReached: [] };
  const judged = judgeUnlisted(unlisted, await placeProductionWorker(reads));
  return { problems: [...problems, ...judged.problems], notReached: judged.notReached };
}

/**
 * Why the run did not pass: the rule failures, then what was not judged as a precondition not reached;
 * undefined when there is neither.
 */
export function failureReason(failures: string[], notReached: string[]): string | undefined {
  if (!notReached.length) return failures.length ? failures.join(' | ') : undefined;
  if (!failures.length) return precondition(notReached.join('; ')).reason;
  return `${failures.join(' | ')}; precondition not reached: ${redact(notReached.join('; '))}`;
}

export const livePage = defineScenario({
  id: 'live-page',
  // Only reads the R9.40 repositories' open Issues, Actions runs and jobs and the public Live page in its own browser
  // profile; it writes no Issue, Runner, label, setting or branch, so it runs alongside the other site scenario.
  concurrent: true,
  rules: ['R9.40', 'R9.44', 'R9.11', 'R9.57'],
  async run(ctx) {
    const { page } = await openPage(ctx);
    const sockets: string[] = [];
    const frames: { at: number; data: unknown; raw: string }[] = [];
    const scripts: string[] = [];
    page.on('websocket', (ws) => {
      sockets.push(ws.url());
      ws.on('framereceived', (f) => {
        const raw = typeof f.payload === 'string' ? f.payload : f.payload.toString('utf8');
        let data: unknown;
        try {
          data = JSON.parse(raw);
        } catch {
          data = undefined;
        }
        frames.push({ at: Date.now(), data, raw });
      });
    });
    page.on('response', (r) => {
      if (r.request().resourceType() === 'script')
        r.text().then(
          (t) => scripts.push(t),
          () => {},
        );
    });
    await page.goto(LIVE_URL, { waitUntil: 'networkidle' });
    const kinds = () => frames.map((f) => messageKind(f.data));
    const latest = () => [...frames].reverse().find((f) => messageKind(f.data) === 'snapshot')?.data;
    // The station grid on the page, one cell per concurrent job (R9.57), is matched with the latest data
    // until one read agrees; a busy cell's job (R9.11) is tried whenever the latest data has one the
    // page can be judged for, until one try has judged a job. Jobs and counts change at any time.
    const capacity = page.getByRole('region', { name: /^capacity$/i });
    let gridMatched = false;
    let gridMiss: string | undefined;
    const judgeGrid = async () => {
      if (gridMatched || !cells(liveRunners(latest()))) return;
      const miss = await until(
        async () => {
          // A missing region reads as no rows, which would match a station with no cells.
          if (!(await capacity.count())) return 'the Live page has no Capacity region';
          const rows = await readRunnerRows(capacity);
          return gridMismatch(rows, latest());
        },
        (m) => m === undefined || m === GRID_NOT_JUDGED,
        PAGE_JOB_MS,
        1000,
      );
      if (miss === undefined) gridMatched = true;
      else if (miss !== GRID_NOT_JUDGED) gridMiss = miss;
    };
    let judged: PageWatch | undefined;
    const judgePage = async () => {
      await judgeGrid();
      const jobs = pageJobs(latest());
      if (judged || !jobs.length) return;
      let watch = watchJobs(jobs);
      await until(
        async () => {
          const rows = await readRunnerRows(capacity);
          watch = pageStep(watch, rows, latest());
          return watch;
        },
        (w) => !w.waiting.length,
        PAGE_JOB_MS,
        1000,
      );
      if (watch.shown || watch.waiting.length) judged = watch;
    };
    const end = Date.now() + 90_000;
    while (Date.now() < end && frames.filter((f) => messageKind(f.data) === 'checked').length < 2) {
      await judgePage();
      await sleep(1000);
    }
    await judgePage();

    // R9.44: the Worker pushes over WebSocket; no token reaches the browser.
    check(sockets.length, 'R9.44', 'the Live page to open a WebSocket', 'none');
    for (const s of sockets)
      check(
        !/(^|\.)github(usercontent)?\.com$/.test(new URL(s).hostname),
        'R9.44',
        'the socket to go to the Worker, not GitHub',
        s,
      );
    const snapIdx = kinds().indexOf('snapshot');
    check(snapIdx >= 0, 'R9.44', 'a snapshot message', `kinds ${kinds().join(', ') || 'none'}`);
    // A page check may run past the watch; a message that arrived after it does not count.
    const checked = frames.filter((f) => messageKind(f.data) === 'checked' && f.at <= end);
    check(
      checked.length >= 1 && frames.indexOf(checked[0] as (typeof frames)[number]) > snapIdx,
      'R9.44',
      'checked events after the snapshot',
      `kinds ${kinds().join(', ')}`,
    );
    const ats = checked.map((f) => Date.parse(String((f.data as Record<string, unknown>).at ?? '')));
    check(
      ats.length >= 2 && (ats[ats.length - 1] as number) > (ats[0] as number),
      'R9.44',
      'checked.at advancing within 90 s',
      ats.map((a) => (Number.isFinite(a) ? new Date(a).toISOString() : 'none')).join(', ') || 'one checked event',
    );
    const storage = await page.evaluate(() => {
      const g = globalThis as unknown as {
        localStorage: { length: number; key(i: number): string | null; getItem(k: string): string | null };
        sessionStorage: { length: number; key(i: number): string | null; getItem(k: string): string | null };
      };
      const dump = (s: typeof g.localStorage) =>
        Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i) ?? '')}`).join('\n');
      return `${dump(g.localStorage)}\n${dump(g.sessionStorage)}`;
    });
    const html = await page.content();
    for (const [where, text] of [
      ['messages', frames.map((f) => f.raw).join('\n')],
      ['scripts', scripts.join('\n')],
      ['storage', storage],
      ['page', html],
    ] as const) {
      check(!TOKEN_PATTERN.test(text), 'R9.44', `no GitHub token in the ${where}`, 'a token pattern was found');
    }
    const snapshots = frames.filter((f) => messageKind(f.data) === 'snapshot');
    const diff = async () => {
      const got = snapshotOpenIssues(latest(), NIBFIN_REPOS);
      const out: string[] = [];
      for (const repo of NIBFIN_REPOS) {
        const issues = await openIssues(ctx.github, `${OWNER}/${repo}`);
        const want = issues.map((i) => i.number).sort((a, b) => a - b);
        const have = got.get(repo) ?? [];
        if (want.join(',') !== have.join(','))
          out.push(`${repo}: Live [${have.join(', ')}] vs GitHub [${want.join(', ')}]`);
      }
      return out;
    };
    let mismatch = await diff();
    if (mismatch.length) {
      const n = frames.length;
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !frames.slice(n).some((f) => messageKind(f.data) === 'checked')) await sleep(1000);
      mismatch = await diff();
    }
    check(
      !mismatch.length,
      'R9.44',
      "each repository's open Issues in the Live snapshot equal GitHub's",
      mismatch.join('; '),
    );

    // R9.40: read-only repo views of exactly the four R9.40 repositories.
    const repos = snapshotRepos(snapshots[0]?.data);
    check(
      repos.join(',') === [...NIBFIN_REPOS].sort().join(','),
      'R9.40',
      `Live data for exactly ${NIBFIN_REPOS.join(', ')}`,
      repos.join(', ') || 'none',
    );
    const text = await bodyText(page);
    for (const r of NIBFIN_REPOS) check(text.includes(r), 'R9.40', `a repo view of ${r}`, 'not shown');
    const ops = page.getByRole('button', { name: /^(pause|resume|init|upgrade|(runner )?(add|remove)|log ?in)\b/i });
    check((await ops.count()) === 0, 'R9.40', 'no operation controls', `${await ops.count()} controls`);
    check((await page.getByRole('dialog').count()) === 0, 'R9.40', 'no dialog', 'a dialog');
    // R9.57, R9.11: the station data of every snapshot, the grid and busy cells on the page, and no
    // station or host name in either. All their failures are reported together.
    const failures: string[] = [];
    const failed = (rule: string, expected: string, observed: string[]) => {
      if (observed.length) failures.push(`${rule}: expected ${expected}; observed ${[...new Set(observed)].join('; ')}`);
    };
    const received = frames.filter((f) => messageKind(f.data) === 'snapshot').map((f) => f.data);
    const runnerData = await judgeData(received, { github: ctx.github, fetch, signal: ctx.signal });
    failed(
      'R9.57',
      'busy or idle for each concurrent job of the station, the queued and running counts, and the Repository, Issue number, Issue title and stage of a busy cell in the Live data',
      runnerData.problems,
    );
    failed(
      'R9.57',
      "one cell on the Live page for each of the station's concurrent jobs, as many busy as the data says",
      gridMatched || gridMiss === undefined ? [] : [gridMiss],
    );
    failed(
      'R9.11',
      'the page to show the Repository, Issue number, Issue title and stage of a busy cell',
      judged ? pageProblems(judged, NIBFIN_REPOS) : [],
    );
    const runnerNames = await selfHostedRunnerNames(ctx.github);
    const messages = frames.flatMap((f) => (f.data === undefined ? [] : [f.data]));
    const leaks = messages.flatMap((m) => liveLeaks(m, runnerNames));
    const shownText = withoutWork(text, messages);
    for (const n of runnerNames) if (shownText.includes(n)) leaks.push(`Runner name ${n} on the page`);
    failed('R9.11', 'no station or host name in the Live data or page', leaks);
    const reason = failureReason(failures, runnerData.notReached);
    if (reason !== undefined) throw new Error(reason);
    return `Live page: ${frames.length} messages (${checked.length} checked) from ${new URL(sockets[0] as string).host}; ${NIBFIN_REPOS.length} read-only repo views; open Issues match; no token, station or host names (${runnerNames.length} self-hosted runner names checked); ${runnerSummary(received, Boolean(judged), gridMatched)}`;
  },
});
