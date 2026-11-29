// The shared observer of the issue-fixture kit: one snapshot per interval for every waiter,
// cached detail reads, merged run, Issue and pull request listings whose calls stay
// bounded as the sandboxes grow, failed and slow reads, and the API-usage log.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue, Pull, Run } from '../../scenarios/lib/analysis.ts';
import { Observer } from '../../scenarios/lib/observer.ts';
import type { Snapshot } from '../../scenarios/lib/observer.ts';
import { createGitHub } from '../../src/host/github.ts';
import { clock, routes } from './fake.ts';

/** The options of a test wait that exercises the observer itself, not an Issue. */
const NO_ISSUE = { noIssue: 'the test exercises the observer itself' };
const T0 = Date.parse('2026-11-26T10:00:00Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();

const empty = {
  'GET /repos/o/exec/actions/runs': { workflow_runs: [] },
  'GET /repos/o/exec/issues': [],
  'GET /repos/o/exec/pulls': [],
  'GET /repos/o/peer/actions/runs': { workflow_runs: [] },
  'GET /repos/o/peer/issues': [],
  'GET /repos/o/peer/pulls': [],
  'GET /rate_limit': { resources: { core: { remaining: 4999 } } },
};

test('waiters share one snapshot, refreshed at most once per interval', async () => {
  const f = routes(empty);
  const c = clock();
  const obs = new Observer(f.github, ['o/exec', 'o/peer'], {
    since: c.now(),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 60_000,
  });
  let polls = 0;
  const waiter = (after: number) => obs.until('x', () => (++polls >= after ? true : undefined), 600_000, undefined, NO_ISSUE);
  await Promise.all([waiter(3), waiter(4), waiter(5)]);
  const reads = f.calls.filter((x) => x.startsWith('GET /repos/o/exec/actions/runs'));
  equal(reads.length <= 3, true, `${reads.length} snapshots for three waiters`);
  match(reads[0] ?? '', /created=%3E%3D2026-11-26T10%3A00%3A00Z/);
});

test('until fails at its deadline naming what it waited for and the observed state', async () => {
  const c = clock();
  const obs = new Observer(routes(empty).github, ['o/exec'], { since: c.now(), now: c.now, sleep: c.sleep });
  await rejects(
    obs.until(
      'A to close',
      () => undefined,
      5 * 60_000,
      () => 'o/exec#1 open [scope]',
      NO_ISSUE,
    ),
    /timed out after 5 min waiting for A to close; observed: o\/exec#1 open \[scope\]/,
  );
});

test('jobs are read again each snapshot until they complete, then cached', async () => {
  let status = 'in_progress';
  const f = routes({ ...empty, 'GET /repos/o/exec/actions/runs/7/jobs': () => ({ jobs: [{ id: 1, status }] }) });
  const c = clock();
  const obs = new Observer(f.github, ['o/exec'], { since: c.now(), now: c.now, sleep: c.sleep });
  const count = () => f.calls.filter((x) => x.startsWith('GET /repos/o/exec/actions/runs/7/jobs')).length;
  await obs.next();
  await obs.jobs('o/exec', 7);
  await obs.jobs('o/exec', 7);
  equal(count(), 1);
  status = 'completed';
  await obs.fresh();
  await obs.jobs('o/exec', 7);
  await obs.fresh();
  await obs.jobs('o/exec', 7);
  equal(count(), 2);
});

test('runs once seen are kept; later listings cover only recent runs and unfinished older runs are re-read', async () => {
  const run = (id: number, status: string, created: string) => ({
    id,
    display_title: `Nibfin · o/exec#${id} · shape`,
    status,
    created_at: created,
  });
  let listing = [run(1, 'in_progress', '2026-11-26T10:00:30Z'), run(2, 'completed', '2026-11-26T10:00:40Z')];
  let one = run(1, 'in_progress', '2026-11-26T10:00:30Z');
  const f = routes({
    'GET /repos/o/exec/actions/runs': () => ({ data: { workflow_runs: listing } }),
    'GET /repos/o/exec/actions/runs/1': () => ({ data: one }),
    'GET /repos/o/exec/issues': [],
    'GET /repos/o/exec/pulls': [],
    'GET /rate_limit': {},
  });
  const c = clock();
  const obs = new Observer(f.github, ['o/exec'], { since: c.now(), now: c.now, sleep: c.sleep, intervalMs: 60_000 });
  await obs.next();
  c.advance(30 * 60_000);
  listing = [run(3, 'queued', '2026-11-26T10:30:00Z')];
  one = run(1, 'completed', '2026-11-26T10:00:30Z');
  const s = await obs.fresh();
  deepEqual(s.runs.map((r) => [r.id, r.status]).sort(), [
    [1, 'completed'],
    [2, 'completed'],
    [3, 'queued'],
  ]);
  c.advance(30 * 60_000);
  await obs.fresh();
  const lists = f.calls.filter((x) => x.startsWith('GET /repos/o/exec/actions/runs?'));
  match(lists[0] ?? '', /created=%3E%3D2026-11-26T10%3A00%3A00Z/);
  match(lists[1] ?? '', /created=%3E%3D2026-11-26T10%3A00%3A00Z/, 'never before the start');
  match(lists[2] ?? '', /created=%3E%3D2026-11-26T10%3A20%3A00Z/, 'ten minutes before the previous listing');
  equal(
    f.calls.filter((x) => x === 'GET /repos/o/exec/actions/runs/1').length,
    1,
    'only the unfinished run missing from the listing is re-read',
  );
});

test('a failed read during a wait is logged and the wait goes on; the deadline names the last error', async () => {
  let fail = 2;
  const logs: string[] = [];
  const f = routes({
    ...empty,
    'GET /repos/o/exec/issues': () => (fail-- > 0 ? { status: 502, data: { message: 'Bad Gateway' } } : { data: [] }),
  });
  const c = clock();
  const obs = new Observer(f.github, ['o/exec'], {
    since: c.now(),
    now: c.now,
    sleep: c.sleep,
    log: (m) => logs.push(m),
  });
  const started = c.now();
  equal(await obs.until('anything', () => true, 10 * 60_000, undefined, NO_ISSUE), true);
  equal(c.now() - started >= 2 * 30_000, true, 'each retry of the read waits one interval (30 s by default)');
  equal(logs.filter((l) => /^observer: snapshot read failed: .*502/.test(l)).length, 2);
  match(
    logs.find((l) => l.includes('snapshot read failed')) ?? '',
    /; read started at 2026-11-26T10:00:00\.000Z, failed after 0\.0 s, 2 GitHub calls by the observer \(o\/exec: 1 run-list pages, 0 run re-reads, 1 Issue pages, 0 PR pages\) so far$/,
  );
  equal(logs.filter((l) => /a read while waiting for/.test(l)).length, 0, 'a failed refresh is logged once, by the refresh');
  const broken = routes({ ...empty, 'GET /repos/o/exec/issues': { status: 502, data: { message: 'Bad Gateway' } } });
  const obs2 = new Observer(broken.github, ['o/exec'], { since: c.now(), now: c.now, sleep: c.sleep });
  await rejects(
    obs2.until('B', () => true, 3 * 60_000, undefined, NO_ISSUE),
    /timed out after 3 min waiting for B; last read error: GitHub GET \/repos\/o\/exec\/issues.* returned 502: Bad Gateway/,
  );
});

test('each read logs its start, duration and own calls apart from the token total, with the detail reads since the last', async () => {
  const c = clock(T0);
  const logs: string[] = [];
  const reset = Math.floor((T0 + 1_800_000) / 1000);
  const f = routes({
    ...empty,
    'GET /repos/o/exec/actions/runs': { workflow_runs: [] },
    'GET /repos/o/exec/issues': [],
    'GET /rate_limit': { resources: { core: { limit: 5000, used: 120, remaining: 4880, reset } } },
    'GET /repos/o/exec/actions/runs/7/jobs': { jobs: [] },
    'GET /repos/o/exec/issues/3/comments': [],
  });
  const obs = new Observer(f.github, ['o/exec', 'o/peer'], { since: T0, now: c.now, sleep: c.sleep, log: (m) => logs.push(m) });
  await obs.fresh();
  await obs.jobs('o/exec', 7);
  await obs.comments('o/exec', 3);
  // Cached for this snapshot: not read again.
  await obs.comments('o/exec', 3);
  await obs.fresh();
  const lines = logs.filter((l) => l.startsWith('observer: snapshot'));
  equal(lines.length, 2);
  match(lines[0] ?? '', /^observer: snapshot 1, 0 runs; read started at .*; 0 detail reads for waiters since the observer started; /);
  equal(
    lines[1],
    `observer: snapshot 2, 0 runs; read started at ${iso(30_000)}, took 0.0 s, 6 GitHub calls by the observer ` +
      '(o/exec: 1 run-list pages, 0 run re-reads, 1 Issue pages, 1 PR pages; o/peer: 1 run-list pages, 0 run re-reads, 1 Issue pages, 1 PR pages); ' +
      `2 detail reads for waiters since snapshot 1; token total: 120 used, 4880 remaining of 5000 this hour, resets at ${iso(1_800_000)}`,
  );
});

const MIN = 60_000;

test('a wait whose refreshes keep failing ends once snapshots stopped, naming the last snapshot and the last failure', async () => {
  let broken = false;
  const logs: string[] = [];
  const f = routes({
    ...empty,
    'GET /repos/o/exec/issues': () => (broken ? { status: 502, data: { message: 'Bad Gateway' } } : { data: [] }),
  });
  const c = clock(T0);
  const obs = new Observer(f.github, ['o/exec'], {
    since: T0,
    now: c.now,
    sleep: c.sleep,
    log: (m) => logs.push(m),
    stallMs: 20 * MIN,
  });
  await obs.next();
  broken = true;
  for (const quiet of [false, true]) {
    const started = c.now();
    const err = await obs
      .until('A to close', () => undefined, 150 * MIN, () => 'o/exec#1 open', { ...NO_ISSUE, quiet })
      .catch((e: unknown) => e);
    ok(err instanceof Error);
    match(
      err.message,
      new RegExp(
        `^snapshots stopped while waiting for A to close: no snapshot read for \\d+ min \\(last snapshot 1 at ${iso(0).replace(/\./g, '\\.')}\\); last failed read at 20\\d\\d-.*Z: GitHub GET /repos/o/exec/issues.* returned 502: Bad Gateway; check GitHub's status and the runner's network; observed: o/exec#1 open; last read error: .*502`,
      ),
    );
    const took = (c.now() - started) / MIN;
    equal(took <= 21, true, `quiet=${quiet} ended after ${took} min, not at its deadline`);
  }
  ok(logs.some((l) => /^observer: snapshot read failed: GitHub GET \/repos\/o\/exec\/issues.* returned 502/.test(l)));
});

test('a wait that never read a snapshot says so when snapshots stopped', async () => {
  const f = routes({ ...empty, 'GET /repos/o/exec/issues': { status: 502, data: { message: 'Bad Gateway' } } });
  const c = clock(T0);
  const obs = new Observer(f.github, ['o/exec'], { since: T0, now: c.now, sleep: c.sleep, stallMs: 20 * MIN });
  await rejects(
    obs.until('B', () => true, 150 * MIN, undefined, NO_ISSUE),
    /^Error: snapshots stopped while waiting for B: no snapshot read for 20 min \(no snapshot read since the wait began\); last failed read at /,
  );
});

test('a snapshot read aborted by the run signal ends the wait with the abort reason and is not logged as a failed read', async () => {
  const run = new AbortController();
  const reason = new Error('harness budget of 190 min ran out');
  const logs: string[] = [];
  const f = routes({
    ...empty,
    'GET /repos/o/exec/issues': () => {
      run.abort(reason);
      return { status: 502, data: { message: 'Bad Gateway' } };
    },
  });
  const c = clock(T0);
  const obs = new Observer(f.github, ['o/exec'], {
    since: T0,
    now: c.now,
    sleep: c.sleep,
    log: (m) => logs.push(m),
    signal: run.signal,
    stallMs: 0,
  });
  const err = await obs.until('C', () => true, 150 * MIN, undefined, NO_ISSUE).catch((e: unknown) => e);
  equal(err, reason);
  deepEqual(logs.filter((l) => /failed/.test(l)), []);
});

test('a failed refresh shared by two waits is logged once', async () => {
  let fail = 1;
  const logs: string[] = [];
  const f = routes({
    ...empty,
    'GET /repos/o/exec/issues': () => (fail-- > 0 ? { status: 502, data: { message: 'Bad Gateway' } } : { data: [] }),
  });
  const c = clock(T0);
  const obs = new Observer(f.github, ['o/exec'], { since: T0, now: c.now, sleep: c.sleep, log: (m) => logs.push(m) });
  await Promise.all([
    obs.until('D', () => true, 10 * MIN, undefined, NO_ISSUE),
    obs.until('E', () => true, 10 * MIN, undefined, NO_ISSUE),
  ]);
  equal(logs.filter((l) => /failed/.test(l)).length, 1);
});

test('a failed rate-limit read is logged with its cause and the snapshot is still used', async () => {
  const logs: string[] = [];
  const f = routes({ ...empty, 'GET /rate_limit': { status: 500, data: { message: 'boom' } } });
  const c = clock(T0);
  const obs = new Observer(f.github, ['o/exec'], { since: T0, now: c.now, sleep: c.sleep, log: (m) => logs.push(m) });
  equal((await obs.next()).gen, 1);
  deepEqual(logs, [
    'observer: snapshot 1: reading the GitHub API rate limit failed: GitHub GET /rate_limit returned 500: boom; 0 runs; ' +
      `read started at ${iso(0)}, took 0.0 s, 3 GitHub calls by the observer (o/exec: 1 run-list pages, 0 run re-reads, 1 Issue pages, 1 PR pages); ` +
      '0 detail reads for waiters since the observer started',
  ]);
});

/**
 * A sandbox that answers the observer's list filters as GitHub does: runs by `created`
 * and `status`, Issues (pull requests included) by `since` and newest-created first,
 * pull requests newest-created or, with `sort=updated&direction=desc`, newest-updated
 * first, each paged by `per_page` and `page`. Records every call as "METHOD /path?query".
 */
function world(now: () => number) {
  const runs: Omit<Run, 'repo'>[] = [];
  const issues: Issue[] = [];
  const pulls: Pull[] = [];
  const calls: string[] = [];
  const at = () => new Date(now()).toISOString();
  const page = <T>(items: T[], q: URLSearchParams): T[] => {
    const per = Number(q.get('per_page') ?? 30);
    const n = Number(q.get('page') ?? 1);
    return items.slice((n - 1) * per, n * per);
  };
  const fetchFn: typeof fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(`GET ${url.pathname}${url.search}`);
    const q = url.searchParams;
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    const one = /^\/repos\/o\/exec\/actions\/runs\/(\d+)$/.exec(url.pathname);
    if (one) return json(runs.find((r) => r.id === Number(one[1])));
    switch (url.pathname) {
      case '/repos/o/exec/actions/runs': {
        const from = Date.parse((q.get('created') ?? '>=1970-01-01T00:00:00Z').slice(2));
        const status = q.get('status');
        const hits = runs
          .filter((r) => Date.parse(r.created_at) >= from && (!status || r.status === status))
          .sort((a, b) => b.id - a.id);
        return json({ total_count: hits.length, workflow_runs: page(hits, q) });
      }
      case '/repos/o/exec/issues': {
        const since = q.get('since') ? Date.parse(q.get('since') ?? '') : -Infinity;
        const items = [
          ...issues,
          ...pulls.map((p) => ({ number: p.number, state: p.state, updated_at: p.updated_at, labels: [], pull_request: {} })),
        ];
        const hits = items.filter((i) => Date.parse(i.updated_at ?? '') >= since).sort((a, b) => b.number - a.number);
        return json(page(hits, q));
      }
      case '/repos/o/exec/pulls': {
        const byUpdated = q.get('sort') === 'updated' && q.get('direction') === 'desc';
        const hits = [...pulls].sort((a, b) =>
          byUpdated ? Date.parse(b.updated_at ?? '') - Date.parse(a.updated_at ?? '') : b.number - a.number,
        );
        return json(page(hits, q));
      }
      case '/rate_limit':
        return json({ resources: { core: { used: 1, remaining: 4999, limit: 5000 } } });
    }
    return new Response(JSON.stringify({ message: 'no route' }), { status: 404 });
  };
  let n = 0;
  const addIssue = () => {
    issues.push({ number: ++n, title: `I${n}`, state: 'open', labels: [], created_at: at(), updated_at: at() } as unknown as Issue);
  };
  const addPull = () => {
    pulls.push({ number: ++n, state: 'open', head: { sha: `s${n}`, ref: 'b' }, merged_at: null, created_at: at(), updated_at: at() } as unknown as Pull);
  };
  let id = 0;
  const addRun = (status: string) => {
    runs.push({ id: ++id, status, conclusion: null, created_at: at(), updated_at: at(), display_title: 'x' } as unknown as Run);
  };
  return { runs, issues, pulls, calls, at, addIssue, addPull, addRun, github: createGitHub(() => 'tok', fetchFn) };
}

/** What a waiter sees of a snapshot: its runs, Issues and pull requests, in a fixed order. */
const visible = (s: Snapshot) => ({
  runs: s.runs.map((r) => [r.id, r.status, r.conclusion, r.updated_at]).sort((a, b) => Number(a[0]) - Number(b[0])),
  issues: (s.issues.get('o/exec') ?? []).map((i) => JSON.stringify(i)),
  pulls: (s.pulls.get('o/exec') ?? []).map((p) => JSON.stringify(p)),
});

test('later snapshots make the same few calls as Issues, pull requests and runs grow, and show what a full read shows', async () => {
  const c = clock(T0);
  const w = world(c.now);
  for (let i = 0; i < 50; i++) w.addIssue();
  for (let i = 0; i < 300; i++) w.addPull();
  for (let i = 0; i < 20; i++) w.addRun(i % 2 ? 'queued' : 'in_progress');
  for (let i = 0; i < 25; i++) w.addRun('completed');
  const obs = new Observer(w.github, ['o/exec'], { since: T0, now: c.now, sleep: c.sleep, intervalMs: 60_000 });
  await obs.next();
  const perRefresh: number[] = [];
  for (let step = 0; step < 9; step++) {
    c.advance(30 * MIN);
    for (let i = 0; i < 100; i++) w.addIssue();
    for (let i = 0; i < 29; i++) w.addRun('completed');
    if (step === 3) {
      // Between two snapshots: an Issue labelled, one closed, a pull request updated, an unfinished run completed.
      Object.assign(w.issues[3] ?? {}, { labels: [{ name: 'scope' }], updated_at: w.at() });
      Object.assign(w.issues[4] ?? {}, { state: 'closed', closed_at: w.at(), updated_at: w.at() });
      Object.assign(w.pulls[7] ?? {}, { state: 'closed', merged_at: w.at(), updated_at: w.at() });
      Object.assign(w.runs[0] ?? {}, { status: 'completed', conclusion: 'success', updated_at: w.at() });
    }
    const before = w.calls.length;
    const s = await obs.fresh();
    perRefresh.push(w.calls.filter((x, i) => i >= before && x !== 'GET /rate_limit').length);
    const full = await new Observer(w.github, ['o/exec'], { since: T0, now: c.now, sleep: c.sleep }).next();
    deepEqual(visible(s), visible(full), `snapshot ${s.gen} shows what a full read shows`);
  }
  equal(w.issues.length, 950);
  equal(w.runs.length, 45 + 9 * 29);
  // The first later refresh still sees every fixture as changed (all were made within the
  // margin of the first listing). Then: one run list, one list per unfinished status, three
  // Issue pages for the 200 Issues made since shortly before the previous listing, and one
  // pull request page; the run that completed between snapshots is read once more by itself.
  equal(perRefresh[0], 10);
  deepEqual(perRefresh.slice(1), [10, 10, 11, 10, 10, 10, 10, 10]);
  const s = await obs.fresh();
  equal(s.issues.get('o/exec')?.find((i) => i.number === 4)?.labels[0]?.name, 'scope');
  equal(s.issues.get('o/exec')?.find((i) => i.number === 5)?.state, 'closed');
  equal(s.pulls.get('o/exec')?.find((p) => p.number === 58)?.state, 'closed');
  equal(s.runs.find((r) => r.id === 1)?.conclusion, 'success');
});

test('later Issue and pull request reads carry the previous listing start less the margin; a failed one keeps it', async () => {
  let failIssues = false;
  const f = routes({
    ...empty,
    'GET /repos/o/exec/issues': () => (failIssues ? { status: 502, data: { message: 'Bad Gateway' } } : { data: [] }),
  });
  const c = clock(T0);
  const obs = new Observer(f.github, ['o/exec'], { since: T0, now: c.now, sleep: c.sleep, intervalMs: 60_000 });
  await obs.next();
  c.advance(30 * MIN);
  failIssues = true;
  await rejects(obs.fresh(), /502/);
  failIssues = false;
  c.advance(30 * MIN);
  await obs.fresh();
  const issues = f.calls.filter((x) => x.startsWith('GET /repos/o/exec/issues?'));
  match(issues[0] ?? '', /^GET \/repos\/o\/exec\/issues\?state=all&per_page=100&page=1$/, 'the first read lists every Issue');
  match(issues[1] ?? '', /since=2026-11-26T09%3A50%3A00Z/, 'ten minutes before the first listing');
  match(issues[2] ?? '', /since=2026-11-26T09%3A50%3A00Z/, 'a failed listing does not move the window');
  const pulls = f.calls.filter((x) => x.startsWith('GET /repos/o/exec/pulls?'));
  match(pulls[0] ?? '', /^GET \/repos\/o\/exec\/pulls\?state=all&per_page=100&page=1$/);
  match(pulls[1] ?? '', /^GET \/repos\/o\/exec\/pulls\?state=all&sort=updated&direction=desc&per_page=100&page=1$/);
});

test('a read still running after one interval says once what it read and the call it waits on, and the slowest call', async () => {
  const c = clock(T0);
  const logs: string[] = [];
  const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  const f = routes({
    ...empty,
    'GET /repos/o/exec/issues': () => {
      c.advance(45_000);
      timers.at(-1)?.fire();
      c.advance(15_000);
      return { data: [] };
    },
  });
  const obs = new Observer(f.github, ['o/exec'], {
    since: T0,
    now: c.now,
    sleep: c.sleep,
    log: (m) => logs.push(m),
    timer: (ms, fire) => {
      const t = { ms, fire, cancelled: false };
      timers.push(t);
      return () => void (t.cancelled = true);
    },
  });
  await obs.next();
  equal(timers.length, 1);
  equal(timers[0]?.ms, 30_000, 'one interval');
  equal(timers[0]?.cancelled, true, 'cancelled once the read ended');
  deepEqual(logs.filter((l) => l.includes('still reading')), [
    `observer: snapshot 1 still reading after 45.0 s (started at ${iso(0)}): 1 GitHub calls by the observer ` +
      '(o/exec: 1 run-list pages, 0 run re-reads, 0 Issue pages, 0 PR pages) so far; now waiting on GET /repos/o/exec/issues for 45.0 s',
  ]);
  match(logs.at(-1) ?? '', /^observer: snapshot 1, 0 runs; read started at .*, took 60\.0 s, .*; slow: the longest call was GET \/repos\/o\/exec\/issues, 60\.0 s$/);
});
