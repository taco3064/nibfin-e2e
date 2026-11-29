// One shared, read-only view of the sandboxes. Waiters share a snapshot that is
// refreshed at most once per interval; detail reads are cached for the same interval,
// or for good once what they read can no longer change. After the first, each refresh
// reads only what changed since shortly before the previous one, so its GitHub calls do
// not grow with the sandboxes' history, and its log line says when it started, how long
// it took and which calls the observer itself made.
import { abortError, throwIfAborted, untilAborted } from '../../src/abort.ts';
import type { GitHub } from '../../src/host/github.ts';
import { time } from './analysis.ts';
import type { Comment, Issue, Job, Pull, Run } from './analysis.ts';

export interface Snapshot {
  gen: number;
  /** When the read finished. */
  at: number;
  /**
   * When the read's first list call began: every list in the snapshot was read at or
   * after it, so a read that blocked on any request (a peer one included) cannot make
   * old data look recent. The stall check measures recency from it, not from `at`.
   */
  startedAt: number;
  /** Runs of every observed repository created since the observer started. */
  runs: Run[];
  issues: Map<string, Issue[]>;
  pulls: Map<string, Pull[]>;
}

export interface ObserverOptions {
  /** Epoch ms; runs created before it are not read. */
  since: number;
  /** How often the full snapshot of every repository is read (default 30 s). */
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /** The run's signal: a wait ends with its reason once it aborts (the harness budget). */
  signal?: AbortSignal;
  /**
   * A wait not marked `quiet` fails once no snapshot changed and no run was in progress
   * for this long; absent, never. It fails only on a recent snapshot judged by the
   * wait's early-exit checks (its `gonePast` and the hold check) with no reason: one whose
   * read started no earlier than one interval before the decision, or one read anew for it.
   */
  stallMs?: number;
  /**
   * The hold check of a wait that names `issues`: a reason when the Issue is held (closed,
   * or with `pending` or `pause`, Proposal R4.12, R4.13) in a way the wait does not expect.
   * A wait naming `issues` on an observer without it throws.
   */
  held?: (s: Snapshot, issue: IssueRef, expects: Expects) => Promise<string | undefined>;
  /**
   * Starts a timer that calls `fire` after `ms` and returns its cancel; defaults to
   * `setTimeout`. A read still running one interval after it started logs, once, what it
   * read so far and the call it is waiting on.
   */
  timer?: (ms: number, fire: () => void) => () => void;
}

/** An Issue a wait is about; `repo` is the full `owner/name`. */
export interface IssueRef {
  repo: string;
  n: number;
}

/** What holds an Issue so a wait on its progress can no longer succeed. */
export type Hold = 'closed' | 'pause' | 'pending';
/** The holds a wait expects, each with why. */
export type Expects = Partial<Record<Hold, string>>;

interface CommonOptions {
  /** A reason when the goal is out of reach; checked on each snapshot after `fn`, before the hold check. */
  gonePast?: (s: Snapshot) => string | undefined | Promise<string | undefined>;
  /** This wait expects silence; the stall check does not apply. */
  quiet?: boolean;
}

/**
 * Every wait decides whether it is about Issues' progress. With `issues`, the observer's
 * hold check ends it once one of them is held, except for the holds `expects` names with
 * why. With `noIssue`, it says why it waits on no Issue's progress (runs to complete, a
 * harness PR's check) and gets no hold check.
 */
export type UntilOptions = CommonOptions
  & (
    | { issues: [IssueRef, ...IssueRef[]]; expects?: Expects; noIssue?: never }
    | { noIssue: string; issues?: never; expects?: never }
  );

/** What a snapshot shows of the sandboxes' activity; two equal fingerprints mean nothing changed. */
function fingerprint(s: Pick<Snapshot, 'runs' | 'issues' | 'pulls'>): string {
  const runs = s.runs
    .map((r) => [r.repo, r.id, r.status, r.conclusion, r.run_attempt, r.updated_at])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || Number(a[1]) - Number(b[1]));
  const issues = [...s.issues].map(([repo, list]) => [
    repo,
    list
      .map((i) => [i.number, i.state, i.updated_at, (i.labels ?? []).map((l) => l.name).sort()])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
  ]);
  const pulls = [...s.pulls].map(([repo, list]) => [
    repo,
    list
      .map((p) => [p.number, p.state, p.head?.sha, p.updated_at, p.merged_at])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
  ]);
  return JSON.stringify([runs, issues.sort(), pulls.sort()]);
}

const DONE_JOB = (j: Job) => j.status === 'completed';

interface MemoEntry {
  gen: number;
  final: boolean;
  value: Promise<unknown>;
}
/**
 * How far before the previous listing a refresh lists again, for runs GitHub creates
 * late, Issues and pull requests it updates late, or a clock skew.
 */
const RELIST_MARGIN_MS = 10 * 60_000;
/** The run statuses of a run not yet completed, each a filter of the run list. */
const UNFINISHED_STATUSES = ['queued', 'in_progress', 'requested', 'waiting', 'pending'] as const;
/** The page size of every list the observer reads (`createGitHub().list` pages by 100 as well). */
const PAGE = 100;

/** The kinds of GitHub call one snapshot read makes, as its log line names them. */
const KINDS = ['run-list pages', 'run re-reads', 'Issue pages', 'PR pages'] as const;
type Kind = (typeof KINDS)[number];

/** What one snapshot read has done so far: its calls per repository and kind, and its slowest and pending call. */
interface ReadStats {
  startedAt: number;
  calls: Map<string, Record<Kind, number>>;
  slowest?: { path: string; ms: number };
  pending?: { path: string; since: number };
  /** Whether the read was still running one interval after it started. */
  slow: boolean;
}

/** An API path without its query string, as the log lines name it. */
const bare = (path: string) => path.split('?')[0] ?? path;
/** A timestamp as the list filters take it: ISO 8601 to the second. */
const filterTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const seconds = (ms: number) => (ms / 1000).toFixed(1);
const defaultTimer = (ms: number, fire: () => void) => {
  const id = setTimeout(fire, ms);
  return () => clearTimeout(id);
};

export class Observer {
  private gen = 0;
  private snap?: Snapshot;
  private pending?: Promise<Snapshot>;
  private lastAt?: number;
  private readonly cache = new Map<string, MemoEntry>();
  /** Every run seen since the start, by "repo id". */
  private readonly seen = new Map<string, Run>();
  private readonly listedAt = new Map<string, number>();
  /** Every Issue (no pull requests) seen since the start, per repository and by number. */
  private readonly issueCache = new Map<string, Map<number, Issue>>();
  /** When the latest successful Issue listing of each repository started. */
  private readonly issuesListedAt = new Map<string, number>();
  /** Every pull request seen since the start, per repository and by number. */
  private readonly pullCache = new Map<string, Map<number, Pull>>();
  /** When the latest successful pull request listing of each repository started. */
  private readonly pullsListedAt = new Map<string, number>();
  /** The read in flight, or the latest one: a failed read's log line names what it did. */
  private reading?: ReadStats;
  /** Detail reads (`jobs`, `comments`) that went to GitHub since the latest snapshot was logged. */
  private detailReads = 0;
  private lastPrint?: string;
  /** When the latest snapshot that showed activity was taken: a change from the one before, or a run in progress. */
  private lastActivityAt?: number;
  /** When a refresh last failed: a failed read shows nothing, so the stall check counts calm only from after it. */
  private lastFailedAt?: number;
  /** The latest failed refresh: when and why. An abort of the run is never recorded here. */
  private lastFailure?: { at: number; message: string };
  readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly interval: number;

  private readonly gh: GitHub;
  private readonly repos: string[];
  private readonly opts: ObserverOptions;

  constructor(gh: GitHub, repos: string[], opts: ObserverOptions) {
    this.gh = gh;
    this.repos = repos;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.sleep = (ms) => untilAborted(sleep(ms), opts.signal);
    this.interval = opts.intervalMs ?? 30_000;
  }

  /** A snapshot newer than generation `seen`, refreshing at most once per interval. */
  next(seen = -1): Promise<Snapshot> {
    if (this.snap && this.snap.gen > seen) return Promise.resolve(this.snap);
    this.pending ??= (async () => {
      const wait = this.lastAt === undefined ? 0 : this.lastAt + this.interval - this.now();
      if (wait > 0) await this.sleep(wait);
      try {
        const s = await this.read();
        this.snap = s;
        return s;
      } catch (error) {
        // An abort of the run is not a failed read: it is neither logged nor recorded.
        if (this.opts.signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        this.lastFailedAt = this.now();
        this.lastFailure = { at: this.lastFailedAt, message };
        // Logged once per read, however many waits share it.
        const r = this.reading;
        const did = r
          ? `; read started at ${new Date(r.startedAt).toISOString()}, failed after ${seconds(this.now() - r.startedAt)} s, ${this.describe(r)} so far`
          : '';
        this.opts.log?.(`observer: snapshot read failed: ${message}${did}`);
        throw error;
      } finally {
        this.lastAt = this.now();
        this.pending = undefined;
      }
    })();
    return this.pending;
  }

  /** The next snapshot after the current one (at most one interval away). */
  fresh(): Promise<Snapshot> {
    return this.next(this.snap?.gen ?? -1);
  }

  /**
   * Runs are merged across snapshots: GitHub answers a `created`-filtered run list with
   * at most 1,000 results, so each refresh lists only runs created since shortly before
   * the previous listing (`RELIST_MARGIN_MS`) and re-reads the runs seen earlier that had
   * not completed. Up to one per unfinished status, those are read one by one; more are
   * read from one status-filtered list per status, and only those still neither listed
   * nor completed (most just completed) are then read one by one. So the calls follow
   * the runs active or just finished, not every run seen.
   */
  private async readRuns(repo: string, stats: ReadStats): Promise<void> {
    const r = `/repos/${repo}`;
    const from = Math.max(this.opts.since, (this.listedAt.get(repo) ?? -Infinity) - RELIST_MARGIN_MS);
    const listingAt = this.now();
    const listed = new Set<number>();
    const listRuns = async (query: string) => {
      const runs = await this.call(stats, repo, 'run-list pages', `${r}/actions/runs?${query}`, (path) =>
        this.gh.list<Omit<Run, 'repo'>>(path, 'workflow_runs'),
      );
      for (const run of runs) {
        this.merge({ ...run, repo });
        listed.add(run.id);
      }
    };
    await listRuns(`created=${encodeURIComponent('>=' + filterTime(from))}`);
    // Advanced only after a successful listing, so a failed one is listed again next time.
    this.listedAt.set(repo, listingAt);
    const unfinished = () =>
      [...this.seen.values()].filter((run) => run.repo === repo && run.status !== 'completed' && !listed.has(run.id));
    const stale = unfinished();
    if (stale.length > UNFINISHED_STATUSES.length) {
      const oldest = Math.min(...stale.map((run) => time(run.created_at)).filter((t) => !Number.isNaN(t)));
      const created = encodeURIComponent('>=' + filterTime(Number.isFinite(oldest) ? oldest : from));
      for (const status of UNFINISHED_STATUSES) await listRuns(`status=${status}&created=${created}`);
    }
    for (const run of stale.length > UNFINISHED_STATUSES.length ? unfinished() : stale) {
      const { data } = await this.call(stats, repo, 'run re-reads', `${r}/actions/runs/${run.id}`, (path) =>
        this.gh.rest<Omit<Run, 'repo'>>('GET', path),
      );
      this.merge({ ...data, repo });
    }
  }

  /**
   * Issues are merged across snapshots by number: the first read lists every one, later
   * reads only those updated since shortly before the previous listing began (labelling,
   * closing and a new comment all update an Issue). Pull requests the list also returns
   * are left out.
   */
  private async readIssues(repo: string, stats: ReadStats): Promise<Issue[]> {
    const cache = this.issueCache.get(repo) ?? new Map<number, Issue>();
    const last = this.issuesListedAt.get(repo);
    const listingAt = this.now();
    const query = last === undefined ? '' : `&since=${encodeURIComponent(filterTime(last - RELIST_MARGIN_MS))}`;
    const items = await this.call(stats, repo, 'Issue pages', `/repos/${repo}/issues?state=all${query}`, (path) =>
      this.gh.list<Issue>(path),
    );
    for (const i of items) if (i.pull_request === undefined) cache.set(i.number, i);
    this.issueCache.set(repo, cache);
    this.issuesListedAt.set(repo, listingAt);
    return [...cache.values()].sort((a, b) => b.number - a.number);
  }

  /**
   * Pull requests are merged across snapshots by number. The pulls list has no `since`,
   * so later reads page it newest-updated first and stop at a short page or one whose
   * last item was updated before shortly before the previous listing began.
   */
  private async readPulls(repo: string, stats: ReadStats): Promise<Pull[]> {
    const cache = this.pullCache.get(repo) ?? new Map<number, Pull>();
    const last = this.pullsListedAt.get(repo);
    const listingAt = this.now();
    const r = `/repos/${repo}/pulls?state=all`;
    if (last === undefined) {
      for (const p of await this.call(stats, repo, 'PR pages', r, (path) => this.gh.list<Pull>(path))) cache.set(p.number, p);
    } else {
      const cutoff = last - RELIST_MARGIN_MS;
      for (let page = 1; ; page++) {
        const { data } = await this.call(
          stats,
          repo,
          'PR pages',
          `${r}&sort=updated&direction=desc&per_page=${PAGE}&page=${page}`,
          (path) => this.gh.rest<Pull[]>('GET', path),
        );
        if (!Array.isArray(data)) throw new Error(`GitHub GET ${bare(r)}: expected a list`);
        for (const p of data) cache.set(p.number, p);
        // A missing `updated_at` counts as old, so the paging always ends.
        if (data.length < PAGE || !(time(data[data.length - 1]?.updated_at) >= cutoff)) break;
      }
    }
    this.pullCache.set(repo, cache);
    this.pullsListedAt.set(repo, listingAt);
    return [...cache.values()].sort((a, b) => b.number - a.number);
  }

  /**
   * One GitHub call (a request or a whole list) of a snapshot read: counted for its
   * repository and kind, a list as one call per page, and timed for the slow-read lines.
   */
  private async call<T>(
    stats: ReadStats,
    repo: string,
    kind: Kind,
    path: string,
    fn: (path: string) => Promise<T>,
  ): Promise<T> {
    const since = this.now();
    stats.pending = { path: bare(path), since };
    const counts = stats.calls.get(repo) ?? Object.fromEntries(KINDS.map((k) => [k, 0]));
    stats.calls.set(repo, counts as Record<Kind, number>);
    try {
      const v = await fn(path);
      // `list` reads pages of 100 until a short one.
      counts[kind] += Array.isArray(v) ? Math.floor(v.length / PAGE) + 1 : 1;
      return v;
    } catch (error) {
      counts[kind] += 1;
      throw error;
    } finally {
      const ms = this.now() - since;
      if (!stats.slowest || ms > stats.slowest.ms) stats.slowest = { path: bare(path), ms };
      stats.pending = undefined;
    }
  }

  /** The calls a read made: their total, then per repository and kind. */
  private describe(stats: ReadStats): string {
    let total = 0;
    const parts: string[] = [];
    for (const [repo, counts] of stats.calls) {
      total += KINDS.reduce((n, k) => n + counts[k], 0);
      parts.push(`${repo}: ${KINDS.map((k) => `${counts[k]} ${k}`).join(', ')}`);
    }
    return `${total} GitHub calls by the observer${parts.length ? ` (${parts.join('; ')})` : ''}`;
  }

  /**
   * Records a run read, unless the one already seen is newer: a later attempt or a later
   * `updated_at` wins, and a completed attempt is never replaced by an unfinished read of
   * the same one.
   */
  private merge(run: Run): void {
    const key = `${run.repo} ${run.id}`;
    const old = this.seen.get(key);
    const attempt = (x: Run) => x.run_attempt ?? 1;
    if (old && attempt(old) > attempt(run)) return;
    if (old && attempt(old) === attempt(run)) {
      if (old.status === 'completed' && run.status !== 'completed') return;
      if (time(old.updated_at) > time(run.updated_at)) return;
    }
    this.seen.set(key, run);
  }

  /**
   * Reads one snapshot of every repository. Its log line says when it started, how long
   * it took, the observer's own calls per repository and kind, the waiters' detail reads
   * since the previous snapshot and, apart from those, the token's total use. A read
   * still running one interval after it started says so once, while it runs; it is not
   * cancelled.
   */
  private async read(): Promise<Snapshot> {
    const issues = new Map<string, Issue[]>();
    const pulls = new Map<string, Pull[]>();
    const startedAt = this.now();
    const gen = this.gen + 1;
    const stats: ReadStats = { startedAt, calls: new Map(), slow: false };
    this.reading = stats;
    const cancel = (this.opts.timer ?? defaultTimer)(this.interval, () => {
      stats.slow = true;
      const p = stats.pending;
      const waiting = p ? `; now waiting on GET ${p.path} for ${seconds(this.now() - p.since)} s` : '';
      this.opts.log?.(
        `observer: snapshot ${gen} still reading after ${seconds(this.now() - startedAt)} s (started at ${new Date(startedAt).toISOString()}): ${this.describe(stats)} so far${waiting}`,
      );
    });
    try {
      for (const repo of this.repos) {
        await this.readRuns(repo, stats);
        issues.set(repo, await this.readIssues(repo, stats));
        pulls.set(repo, await this.readPulls(repo, stats));
      }
    } finally {
      cancel();
    }
    const runs = [...this.seen.values()];
    const s: Snapshot = { gen: ++this.gen, at: this.now(), startedAt, runs, issues, pulls };
    const print = fingerprint(s);
    if (print !== this.lastPrint || runs.some((r) => r.status === 'in_progress')) this.lastActivityAt = s.at;
    this.lastPrint = print;
    const since = s.gen > 1 ? `since snapshot ${s.gen - 1}` : 'since the observer started';
    const head =
      `read started at ${new Date(startedAt).toISOString()}, took ${seconds(s.at - startedAt)} s, ${this.describe(stats)}; ` +
      `${this.detailReads} detail reads for waiters ${since}`;
    this.detailReads = 0;
    const slow = stats.slow && stats.slowest ? `; slow: the longest call was GET ${stats.slowest.path}, ${seconds(stats.slowest.ms)} s` : '';
    try {
      const { data } = await this.gh.rest<{
        resources?: { core?: { limit?: number; used?: number; remaining?: number; reset?: number } };
      }>('GET', '/rate_limit');
      const core = data.resources?.core ?? {};
      // `reset` is in UTC epoch seconds.
      const reset = typeof core.reset === 'number' ? new Date(core.reset * 1000).toISOString() : '?';
      this.opts.log?.(
        `observer: snapshot ${s.gen}, ${runs.length} runs; ${head}; token total: ${core.used ?? '?'} used, ${core.remaining ?? '?'} remaining of ${core.limit ?? '?'} this hour, resets at ${reset}${slow}`,
      );
    } catch (error) {
      // The rate limit is only logged; the snapshot is still used.
      const message = error instanceof Error ? error.message : String(error);
      this.opts.log?.(
        `observer: snapshot ${s.gen}: reading the GitHub API rate limit failed: ${message}; ${runs.length} runs; ${head}${slow}`,
      );
    }
    return s;
  }

  /**
   * Waits until `fn` returns a value other than `undefined`. On each snapshot after
   * `fn` it ends early when `opts.gonePast` gives a reason the goal is out of reach or,
   * for a wait naming `opts.issues`, when the observer's `held` check finds one of them
   * held in a way `opts.expects` does not name (the scenario's reason first, then each
   * Issue in order; only snapshots read after the wait began are judged), or
   * when the sandboxes showed no activity for `stallMs` (unless the wait is `quiet`).
   * A wait naming `issues` on an observer without `held` throws at once.
   * The stall check fails only on a recent snapshot read after the wait began and, when
   * the wait has early-exit checks, judged by them with no reason: one whose read started (its
   * `startedAt`, not `at`) no earlier than one interval before the decision. Without
   * one, as after a pass or read that blocked for long, it first reads a snapshot anew,
   * newer than every read made or in flight at the decision, judges it, and fails only if
   * the calm still lasts.
   * At the deadline it fails naming what it waited for and, through `show`, the last
   * observed state. It ends with the abort reason once the run's signal aborts.
   *
   * A wait only reads, so a failed read is logged and the wait goes on to its next
   * snapshot; the last such error is named if the wait fails. A failed refresh is logged
   * once by the refresh itself, a failed read inside `fn`, `gonePast` or the hold check
   * once per wait. With `stallMs`, also for a `quiet` wait, snapshots that stopped end
   * the wait: when the latest refresh failed and no snapshot was read for `stallMs`
   * since the later of the last snapshot and the wait's start, it fails naming the last
   * snapshot and the time and cause of the last failed read. Harness writes are never
   * repeated.
   */
  async until<T>(
    desc: string,
    fn: (s: Snapshot) => T | undefined | Promise<T | undefined>,
    timeoutMs: number,
    show: ((s: Snapshot) => string | Promise<string>) | undefined,
    opts: UntilOptions,
  ): Promise<T> {
    const signal = this.opts.signal;
    const held = this.opts.held;
    const issues = opts.issues;
    if (issues && !held) throw new Error(`waiting for ${desc}: no hold check installed for the Issues it names`);
    const expects = opts.expects ?? {};
    // The scenario's own reason first (it knows more), then the hold check of each Issue in order.
    const gone =
      opts.gonePast || issues
        ? async (s: Snapshot): Promise<string | undefined> => {
          const reason = await opts.gonePast?.(s);
          if (reason !== undefined || !issues || !held) return reason;
          for (const i of issues) {
            const r = await held(s, i, expects);
            if (r !== undefined) return r;
          }
          return undefined;
        }
        : undefined;
    const start = this.now();
    // Snapshots read (or being read) before the wait began may predate the caller's own
    // last write, such as removing `pending`; only later ones can show the goal out of reach.
    const staleUpTo = this.gen + (this.pending ? 1 : 0);
    const end = start + timeoutMs;
    let seen = -1;
    let lastError: string | undefined;
    let last: Snapshot | undefined;
    // The `startedAt` of the latest snapshot after `staleUpTo` that the early-exit checks (when any) judged with no reason.
    let checkedAt = -Infinity;
    const fail = async (message: string): Promise<never> => {
      let state = '';
      if (show && last) state = await Promise.resolve(show(last)).catch(() => '');
      const err = lastError ? `; last read error: ${lastError}` : '';
      throw new Error(`${message}${state ? `; observed: ${state}` : ''}${err}`);
    };
    // A failed refresh logs itself; the wait keeps only its message. An abort ends the wait.
    const snapshotError = (error: unknown) => {
      if (signal?.aborted) throw abortError(signal);
      lastError = error instanceof Error ? error.message : String(error);
    };
    const isoAt = (ms: number) => new Date(ms).toISOString();
    // Snapshots stopped: the latest refresh failed after the last snapshot, and none was read for `stallMs`.
    const stopped = async (stall: number) => {
      const failure = this.lastFailure;
      const snap = this.snap;
      if (!failure || failure.at <= (snap?.at ?? -Infinity)) return;
      const since = Math.max(snap?.at ?? start, start);
      if (this.now() - since < stall) return;
      const lastSnap = snap
        ? `last snapshot ${snap.gen} at ${isoAt(snap.at)}`
        : 'no snapshot read since the wait began';
      await fail(
        `snapshots stopped while waiting for ${desc}: no snapshot read for ${Math.round((this.now() - since) / 60_000)} min (${lastSnap}); last failed read at ${isoAt(failure.at)}: ${failure.message}; check GitHub's status and the runner's network`,
      );
    };
    const readError = (error: unknown) => {
      if (signal?.aborted) throw abortError(signal);
      lastError = error instanceof Error ? error.message : String(error);
      // The next call to next() waits one interval before reading again.
      this.opts.log?.(`observer: a read while waiting for ${desc} failed: ${lastError}`);
    };
    const calmSince = () => Math.max(this.lastActivityAt ?? start, start, this.lastFailedAt ?? start);
    const stalled = (): Promise<never> =>
      fail(`no sandbox activity for ${Math.round((this.now() - calmSince()) / 60_000)} min while waiting for ${desc}`);
    // Whether the early-exit checks (when any) judged the snapshot with no reason; a reason ends the wait, a failed read is logged.
    const judge = async (s: Snapshot): Promise<boolean> => {
      if (!gone) return true;
      let reason: string | undefined;
      try {
        reason = await gone(s);
      } catch (error) {
        readError(error);
        return false;
      }
      if (reason !== undefined) await fail(`gave up waiting for ${desc}: ${reason}`);
      return true;
    };
    for (;;) {
      throwIfAborted(signal);
      let fresh: Snapshot | undefined;
      try {
        const s = await this.next(seen);
        seen = s.gen;
        last = fresh = s;
      } catch (error) {
        snapshotError(error);
      }
      if (fresh) {
        try {
          const v = await fn(fresh);
          if (v !== undefined) return v;
        } catch (error) {
          readError(error);
        }
      }
      if (fresh && fresh.gen > staleUpTo && (await judge(fresh))) checkedAt = Math.max(checkedAt, fresh.startedAt);
      const stall = this.opts.stallMs;
      if (stall !== undefined) await stopped(stall);
      if (stall !== undefined && !opts.quiet && this.now() - calmSince() >= stall) {
        if (checkedAt >= this.now() - this.interval) await stalled();
        // No recent judged snapshot: read one that starts after this decision, judge it, and fail only if the calm still lasts.
        const decidedUpTo = this.gen + (this.pending ? 1 : 0);
        let s: Snapshot | undefined;
        try {
          do s = await this.next(decidedUpTo);
          while (s.gen <= decidedUpTo);
        } catch (error) {
          snapshotError(error);
          s = undefined;
        }
        if (s) {
          seen = s.gen;
          last = s;
          if (await judge(s)) {
            if (this.now() - calmSince() >= stall) await stalled();
            checkedAt = Math.max(checkedAt, s.startedAt);
          }
        }
      }
      if (this.now() >= end) await fail(`timed out after ${Math.round(timeoutMs / 60_000)} min waiting for ${desc}`);
    }
  }

  /**
   * Caches `fn` for this snapshot generation, or for good once `final` says the value can
   * no longer change.
   */
  private memo<T>(key: string, fn: () => Promise<T>, final: (v: T) => boolean = () => false): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && (hit.final || hit.gen === this.gen)) return hit.value as Promise<T>;
    this.detailReads++;
    const entry: MemoEntry = { gen: this.gen, final: false, value: fn() as Promise<unknown> };
    this.cache.set(key, entry);
    entry.value.then(
      (v) => {
        entry.final = final(v as T);
      },
      () => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
      },
    );
    return entry.value as Promise<T>;
  }

  /**
   * Every job of every attempt of a run. The list is cached per attempt of the run last
   * seen, so a re-run's new jobs are read even after every job of an earlier attempt completed.
   */
  jobs(repo: string, runId: number): Promise<Job[]> {
    const attempt = this.seen.get(`${repo} ${runId}`)?.run_attempt ?? 1;
    return this.memo(
      `jobs ${repo} ${runId} ${attempt}`,
      () => this.gh.list<Job>(`/repos/${repo}/actions/runs/${runId}/jobs?filter=all`, 'jobs'),
      (js) => js.length > 0 && js.every(DONE_JOB),
    );
  }

  comments(repo: string, n: number): Promise<Comment[]> {
    return this.memo(`comments ${repo} ${n}`, () => this.gh.list<Comment>(`/repos/${repo}/issues/${n}/comments`));
  }
}
