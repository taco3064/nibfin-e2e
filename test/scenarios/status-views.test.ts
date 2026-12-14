// status-views over a fake host, Worker and GitHub: what each rule compares, and which names a reason may hold.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { HIDDEN_REPO, changedFields, findRepoSection, hideOutput, hideRepos, overlappingJobs, repoSection, sandboxJobs, textIssueNumbers, unregisteredRepo } from '../../scenarios/management/status-view-checks.ts';
import type { RepoNames } from '../../scenarios/management/status-view-checks.ts';
import { podmanScript } from '../../scenarios/management/status-no-host.ts';
import { r542Decision, runStatusViews, snapshotDiff } from '../../scenarios/management/status-views.ts';
import type { Field, Snapshot } from '../../scenarios/management/status-views.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GhNibfinOptions } from '../../src/types.ts';
import { READ_ONLY_REPO } from '../../scenarios/lib/github.ts';
import { context, routes } from './fake.ts';
import type { Handler } from './fake.ts';
import { EXEC, PEER, setup, testDataHome } from './kit.ts';
import { WORKER, jobId } from './nibfin-host.ts';
import type { FakeRecord } from './nibfin-host.ts';

const PUBLIC = 'o/tool';
const FREE = 'o/free';
const SECRET = 'o/secret-plan';
const FOREIGN = 'friend/hidden-thing';
/** The commit the Worker's `/live` reports. */
const BUILD = 'c'.repeat(40);
const T0 = Date.parse('2026-12-01T10:00:00Z');
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
/** The fixture Issues in the order the scenario creates them; B is the peer's. */
const [C, A, B, P] = [1, 2, 3, 4];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** What GitHub's search returns: these Issues of the execution sandbox. */
const found = (...numbers: number[]) => ({
  data: { items: numbers.map((number) => ({ number, repository_url: `https://api.github.com/repos/${EXEC}` })) },
});

/** A host and a Worker that agree with GitHub; each hook changes one thing before the scenario reads it. */
function harness() {
  const h = setup();
  const n = h.nibfin;
  const table: Record<string, Handler | object> = {};
  /** Changes a view's JSON; `view` is the repository of `-R`, or undefined for the person view. */
  const hooks: {
    view: (v: Json, view: string | undefined) => void;
    /** Changes a text output; `view` is as for `view`. */
    text: (t: string, view?: string) => string;
    /** Replaces a whole command; `at` counts the status commands from 1. */
    status: (args: string[], at: number) => Partial<ExecResult> | undefined;
    exec: (argv: string[]) => Partial<ExecResult> | undefined;
    /** The same for what status prints in the context without nibfin-host. */
    noHostView: (v: Json) => void;
    noHostText: (t: string) => string;
    /** Replaces the `gh extension install` that prepares that context. */
    gh: () => Partial<ExecResult>;
  } = { view: () => {}, text: (t) => t, status: () => undefined, exec: () => undefined, noHostView: () => {}, noHostText: (t) => t, gh: () => ({}) };
  /** The answers of the Worker's `/live`, in order; the last one stays. A number is an error status. */
  const builds: (string | null | number)[] = [BUILD];
  const live: typeof fetch = async (input) => {
    equal(String(input), `${WORKER}/live`);
    const now = builds.length > 1 ? builds.shift() : builds[0];
    return typeof now === 'number' ? new Response('down', { status: now }) : new Response(JSON.stringify({ build: now }));
  };
  /** The variables of every `gh nibfin` command, and the options of every `gh` command. */
  const envs: Record<string, string>[] = [];
  const ghCalls: { args: string[]; cwd?: string; env?: Record<string, string> }[] = [];
  n.repos = [EXEC, PEER, PUBLIC, SECRET, FOREIGN];
  n.records = [{ repo: EXEC, issue: A, stage: 'route', host: n.name, startedAt: iso(10), endedAt: iso(30), result: 'success' }];
  n.containers = [{ id: 'c1', repo: EXEC, issue: A, job: jobId(1), stage: 'route', startedAt: T0 + 12_000, endedAt: T0 + 28_000, exitCode: 0 }];

  const permissions = { admin: true, maintain: true, push: true, triage: true, pull: true };
  let created = 0;
  for (const repo of [EXEC, PEER]) {
    const r = `/repos/${repo}`;
    table[`GET ${r}`] = { data: { permissions } };
    table[`POST ${r}/issues`] = () => ({ status: 201, data: { number: ++created, id: 1000 + created, node_id: 'n', created_at: iso(0), labels: [] } });
    table[`GET ${r}/issues`] = { data: [{ number: A, labels: [{ name: 'scope' }, { name: 'pause' }] }] };
    table[`GET ${r}/labels`] = { data: [{ name: 'scope' }] };
    table[`GET ${r}/pulls`] = { data: [] };
    table[`GET ${r}/actions/secrets`] = { data: { secrets: [] } };
    table[`GET ${r}/actions/variables`] = { data: { variables: [] } };
  }
  table[`PATCH /repos/${PEER}/issues/${B}`] = { data: {} };
  table[`POST /repos/${EXEC}/issues/${A}/dependencies/blocked_by`] = { status: 201, data: {} };
  table['GET /user'] = { data: { login: 'o', id: 1 } };
  table[`GET /repos/${PUBLIC}`] = { data: { permissions: { ...permissions, admin: false, maintain: false } } };
  table['GET /users/o/repos'] = {
    data: [
      { full_name: EXEC, private: false, open_issues_count: 0 },
      { full_name: PUBLIC, private: false, open_issues_count: 0 },
      { full_name: 'o/busy', private: false, open_issues_count: 9 },
      { full_name: FREE, private: false, open_issues_count: 1 },
    ],
  };
  table['GET /search/issues'] = found(A);
  const { github, calls } = routes(table);

  const issue = (repo: string, number: number) => ({
    number, title: 't', url: 'https://github.com/x', labels: [], pause: false, pending: false, createdAt: iso(0), runs: [],
    blockedBy: [
      { repo: EXEC, number: C, title: 't', state: 'OPEN', url: 'u' },
      { repo: PEER, number: B, title: 't', state: 'CLOSED', url: 'u' },
    ].filter(() => number === A),
    jobs: n.issueJobs(repo, number),
  });
  const view = (repo: string | undefined): Json => {
    // A copy, so a hook changes the view and not the host it is compared with.
    const s = structuredClone(n.status()) as Json;
    const v: Json = {
      ...s,
      host: {
        ...s.host, memory: { totalKB: 1, availableKB: 1 }, runners: { runners: null }, autostart: { kind: 'none', present: false, current: false },
        providers: [{ provider: 'claude', loggedIn: true }],
      },
      latestImage: {},
      nibfinRepos: n.repos.map((r) => ({ repo: r, url: 'u', visibility: 'public', permission: r === PUBLIC ? 'WRITE' : 'ADMIN', execution: null })),
    };
    if (repo === undefined) {
      Object.assign(v, { githubHost: 'github.com', truncated: false, repos: [{ repo: EXEC, permission: 'ADMIN', issues: [issue(EXEC, A)] }] });
    } else {
      const lastJob = n.lastJob(repo);
      Object.assign(v, n.repoStatus(repo), { permission: 'ADMIN', issues: repo === EXEC ? [A, C, P].map((x) => issue(repo, x)) : [] }, lastJob ? { lastJob } : {});
    }
    Object.assign(v.nibfin, { build: BUILD });
    hooks.view(v, repo);
    return v;
  };
  const text = (repo: string | undefined) => {
    const per = Object.keys(n.slots()).map((p) => `${p} ${n.busyOf(p)}`);
    const shared = (n.status() as { host: { nibfinHost: { shared?: { total: number; busy: number } } } }).host.nibfinHost.shared;
    const station = `  station: ${shared?.total ?? 0} concurrent jobs (fixed), ${shared?.busy ?? 0} busy (${per.join(', ')})`;
    return hooks.text([
      `nibfin-host: ${n.name}, service ${n.service}, image ${n.image}`, station,
      `Nibfin Worker ${n.worker} (build ${BUILD})`, `  queue: ${n.queued} queued, ${n.running} running`,
      // As gh nibfin prints them: the person view names the registration before its Issue sections.
      ...(repo === undefined ? [`  registered: ${EXEC} (by owner at ${iso(0)})`, '', 'scope or request Issues assigned to owner on github.com:'] : []),
      EXEC, `  #${C} e2e status: open blocker`, `  #${A} e2e status: blocked Issue`, `    blocked by: ${EXEC}#${C} open`, `    job route: success on ${n.name}`, `  #${P} other`,
    ].join('\n'), repo);
  };
  /** The person view as gh-nibfin prints it when nibfin-host's files are not there. */
  const noHostView = (): Json => {
    const s = structuredClone(n.status()) as Json;
    const missing = { code: 'host_missing', message: 'this machine has no nibfin-host yet' };
    const worker: Json = { ...s.nibfin.workers[0], statusError: missing };
    const a: Json = { ...issue(EXEC, A), jobsError: missing };
    delete worker.hosts;
    delete worker.records;
    delete a.jobs;
    const v: Json = {
      ...s,
      host: { ...s.host, nibfinHost: { installed: false, slots: null, jobs: null } },
      nibfin: {
        path: 'worker', source: 'gist', host: 'absent',
        note: 'this machine has no station yet; run gh nibfin station add to see its hosts',
        workers: [worker],
      },
      repos: [{ repo: EXEC, permission: 'ADMIN', issues: [a] }],
    };
    hooks.noHostView(v);
    return v;
  };
  const noHostText = () =>
    hooks.noHostText([
      'nibfin-host: none on this machine (gh nibfin station add sets it up)',
      `Worker ${n.worker}`, '  queue: 0 queued, 0 running', EXEC, `  #${A} e2e status: blocked Issue`,
    ].join('\n'));
  let at = 0;
  const printed = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
  const host = {
    ...h.kit,
    github,
    exec: async (argv: string[], o?: { env?: Record<string, string> }) => {
      const r = hooks.exec(argv) ?? (argv[0] === 'which' ? { stdout: '/usr/bin/podman\n' } : undefined);
      return r ? { code: 0, stdout: '', stderr: '', ...r } : h.kit.exec(argv, o);
    },
    gh: async (args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) => {
      ghCalls.push({ args, ...o });
      return { code: 0, stdout: '', stderr: '', ...hooks.gh() };
    },
    ghNibfin: async (args: string[], o: GhNibfinOptions = {}) => {
      equal(args[0], 'status');
      envs.push(o.env ?? {});
      const r = hooks.status(args, ++at);
      if (r) return { code: 0, stdout: '', stderr: '', ...r };
      if (o.env?.XDG_DATA_HOME !== undefined) return printed(args.includes('--json') ? JSON.stringify(noHostView()) : noHostText());
      const repo = args.includes('-R') ? args[args.indexOf('-R') + 1] : undefined;
      return printed(args.includes('--json') ? JSON.stringify(view(repo)) : text(repo));
    },
  };
  const work = mkdtempSync(join(testDataHome(), 'work-'));
  const schema = (s: unknown) => {
    mkdirSync(join(work, 'gh-nibfin', 'schema'), { recursive: true });
    writeFileSync(join(work, 'gh-nibfin', 'schema', 'status.schema.json'), JSON.stringify(s));
  };
  schema({ type: 'object', properties: { nibfin: {}, host: {} }, required: ['nibfin', 'host'] });
  const samples: { name: string; source: string; text: string }[] = [];
  const ctx = context(github, {
    facts: (id) => ({ ...h.kit.facts(id), commands: [], hostBefore: { platform: 'linux' }, nibfinHost: { worker: WORKER } }),
    workPath: (...p) => join(work, ...p),
    signal: h.kit.signal,
    sample: (name, source, text) => void samples.push({ name, source, text }),
  });
  const run = async () => {
    const out = await runStatusViews(ctx, host, live);
    for (const said of [out.reason, ...h.logs]) nameless(said);
    return out;
  };
  /** No reason and no log line names a repository that is private or another owner's. */
  const nameless = (said: string) => ok(!/secret-plan|hidden-thing/i.test(said), said);
  /** Runs as the registered scenario does, where the only fetch given is the run's watched one. */
  const runWatched = () => {
    ctx.quota = { fetch: live, ghNibfin: () => {} };
    return runStatusViews(ctx, host);
  };
  return { samples, h, n, work, builds, envs, ghCalls, table, calls, hooks, schema, run, runWatched, abort: h.abort, logs: h.logs };
}

test('R8.40: /live is read through the watched fetch, so a used-up quota there is seen', async () => {
  const t = harness();
  t.builds[0] = 503;
  const out = await t.runWatched();
  match(out.reason, /\/live returned 503: down$/);
});

/** Runs the harness after `change` and returns the reason of the failure it must give. */
async function failure(change: (t: ReturnType<typeof harness>) => void): Promise<string> {
  const t = harness();
  change(t);
  const out = await t.run();
  equal(out.status, 'failed', out.reason);
  return out.reason;
}
/** The rules a reason gives problems for. */
const rulesOf = (reason: string) => [...new Set(reason.match(/R5\.\d+(?=: )/g) ?? [])];

const snap = (): Record<'o/exec' | 'o/peer', Record<Field, string[]>> => ({
  'o/exec': {
    labels: ['pause', 'scope'],
    issues: ['1:pause+scope'],
    pulls: ['2'],
    secrets: ['NIBFIN_GITHUB_TOKEN'],
    variables: ['A=1'],
  },
  'o/peer': { labels: ['scope'], issues: [], pulls: [], secrets: [], variables: [] },
});

test('snapshotDiff: identical snapshots give no lines', () => {
  deepEqual(snapshotDiff(snap(), snap()), []);
});

test('snapshotDiff: added and removed entries are reported per repository and field', () => {
  const after = snap();
  after['o/exec'].labels = ['scope', 'shaped'];
  after['o/peer'].pulls = ['5'];
  deepEqual(snapshotDiff(snap(), after), ['o/exec labels: added [shaped]; removed [pause]', 'o/peer pulls: added [5]']);
});

test('snapshotDiff: a repository present on only one side is handled', () => {
  const before: Snapshot = { 'o/exec': snap()['o/exec'] };
  const after: Snapshot = { 'o/peer': snap()['o/peer'] };
  const lines = snapshotDiff(before, after);
  ok(lines.includes('o/exec labels: removed [pause, scope]'), lines.join('\n'));
  ok(lines.includes('o/exec secrets: removed [NIBFIN_GITHUB_TOKEN]'), lines.join('\n'));
  ok(lines.includes('o/peer labels: added [scope]'), lines.join('\n'));
});

test('snapshotDiff: a token-shaped variable value is redacted', () => {
  const after = snap();
  const token = 'ghp_' + 'a'.repeat(36);
  after['o/exec'].variables = ['A=1', `T=${token}`];
  const lines = snapshotDiff(snap(), after);
  deepEqual(lines, ['o/exec variables: added [T=<token>]']);
  ok(!lines.join('').includes(token));
});

test('r542Decision: no change passes, with or without an overlap', () => {
  deepEqual(r542Decision({ diff: [], overlaps: [], attempt: 1, maxAttempts: 3 }), { kind: 'pass' });
  deepEqual(r542Decision({ diff: [], overlaps: ['u'], attempt: 3, maxAttempts: 3 }), { kind: 'pass' });
});

test('r542Decision: a change with no overlap fails at once and names the change', () => {
  const d = r542Decision({ diff: ['o/exec labels: added [x]'], overlaps: [], attempt: 1, maxAttempts: 3 });
  equal(d.kind, 'fail');
  if (d.kind === 'fail')
    match(
      d.reason,
      /^status changed the sandboxes on GitHub or nibfin-host's settings with no Nibfin job overlapping: o\/exec labels: added \[x\]$/,
    );
});

test('r542Decision: a change with an overlap retries while attempts remain', () => {
  deepEqual(r542Decision({ diff: ['d'], overlaps: ['u'], attempt: 1, maxAttempts: 3 }), { kind: 'retry' });
  deepEqual(r542Decision({ diff: ['d'], overlaps: ['u'], attempt: 2, maxAttempts: 3 }), { kind: 'retry' });
});

test('r542Decision: a change with an overlap on the last attempt fails and names the jobs', () => {
  const d = r542Decision({
    diff: ['o/exec issues: removed [1:scope]'],
    overlaps: ['route of o/exec#1', 'finish of o/peer#2'],
    attempt: 3,
    maxAttempts: 3,
  });
  equal(d.kind, 'fail');
  if (d.kind === 'fail') {
    match(
      d.reason,
      /while Nibfin jobs overlapped \(cause not shown to be status\): o\/exec issues: removed \[1:scope\]/,
    );
    match(d.reason, /overlapping jobs: route of o\/exec#1, finish of o\/peer#2$/);
  }
});

const HOST = 'gh nibfin status --json: ';
const REPO = `gh nibfin status -R ${EXEC} --json: `;

test('both views pass on a healthy host, without an Actions run, a runner registration or a file written', async () => {
  const t = harness();
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  equal(t.calls.some((c) => /actions\/runs|actions\/runners|PUT |DELETE /.test(c)), false);
  equal(t.calls.some((c) => c.includes('secret-plan') || c.includes('hidden-thing')), false);
  deepEqual(t.h.calls.filter((c) => c.argv.includes('host-key')), []);
});

test('the person status text and the status --json read with it are kept as samples, without changing the verdict', async () => {
  const t = harness();
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  const [text, json] = [t.samples.find((x) => x.name === 'status-text'), t.samples.find((x) => x.name === 'status-json')];
  equal(text?.source, 'gh nibfin status');
  equal(json?.source, 'gh nibfin status --json');
  ok(text?.text.length);
  match(text?.text ?? '', new RegExp(`registered: ${EXEC}`));
  // The JSON sample is the document parseHostStatus reads, and hides the repositories that cannot be named.
  ok(parseHostStatus(json?.text ?? ''));
  for (const x of t.samples) ok(!/secret-plan|hidden-thing/i.test(x.text), x.text);
  deepEqual(t.samples.map((x) => x.name).sort(), ['status-json', 'status-text']);
});

test('R5.43: each wrong, missing or failed host field is named with what it was compared with', async () => {
  // Only the repository view is wrong: the waits before the checks read the person view.
  const host = (change: (x: Json) => void) => (t: ReturnType<typeof harness>) => void (t.hooks.view = (v, r) => void (r === EXEC && change(v)));
  const cases: [string, (t: ReturnType<typeof harness>) => void, RegExp][] = [
    ['path', host((v) => (v.nibfin.path = 'earlier')), /nibfin\.path, source and host are earlier, host and present/],
    ['running', host((v) => (v.host.host.running = false)), /host\.host\.running is false/],
    ['login', host((v) => (v.host.providers = [{ provider: 'claude', loggedIn: false, error: { code: 'image_missing', message: 'no image' } }])), /shows claude not logged in \(image_missing: no image\)/],
    ['name', host((v) => (v.host.nibfinHost.name = 'other')), /nibfinHost\.name is other, but settings\.json has desk-1a2b3c4d/],
    ['image', host((v) => delete v.host.nibfinHost.image), /nibfinHost\.image is missing, but settings\.json has ghcr\.io\/taco3064\/nibfin@sha256:d+/],
    ['slots', host((v) => (v.host.nibfinHost.slots[0].total = 5)), /slots gives the station 5 concurrent jobs, expected the 2 .*gives scripted 5 concurrent jobs, but settings\.json has 2/],
    ['link', host((v) => (v.host.nibfinHost.link.since = iso(0))), /nibfinHost\.link is connected since 2026-12-01\S+, but podman exec nibfin-host-1-e2e nibfin host status printed/],
    ['error', host((v) => (v.host.nibfinHost.error = { code: 'podman_failed', message: 'exit 125' })), /nibfinHost\.error is podman_failed: exit 125/],
    ['missing', host((v) => delete v.host.nibfinHost), /nibfin-host is not installed/],
    ['queue', host((v) => {
      delete v.nibfin.workers[0].queue;
      v.nibfin.workers[0].queueError = { code: 'worker_unreachable', message: 'HTTP 500' };
    }), /workers\[\]\.queue of \S+ is missing \(worker_unreachable: HTTP 500\)/],
    ['offline', host((v) => (v.nibfin.workers[0].hosts[0].online = false)), /hosts of \S+ shows desk-1a2b3c4d offline/],
    ['service', (t) => (t.hooks.exec = (argv) => (argv.includes('is-active') ? { code: 3, stdout: 'failed\n' } : undefined)), /nibfinHost\.service is active, but systemctl --user is-active nibfin-host-1-e2e\.service printed failed/],
    ['service unread', (t) => (t.hooks.exec = (argv) => (argv.includes('is-active') ? { code: 1, stderr: 'Failed to connect to bus' } : undefined)), /exited 1 without a state: Failed to connect to bus/],
    ['feed unread', (t) => (t.hooks.exec = (argv) => (argv.at(-1) === 'status' ? { code: 125, stderr: 'no container' } : undefined)), /not compared with the host: podman exec nibfin-host-1-e2e nibfin host status exited 125: no container/],
    ['text jobs', (t) => (t.hooks.text = (x) => x.replace(/station: 2 concurrent jobs/, 'station: 3 concurrent jobs')), /text output has the station line "station: 3 concurrent jobs \(fixed\), 0 busy .*", expected 2 concurrent jobs, 0 busy as in the JSON/],
    ['text busy', (t) => (t.hooks.text = (x) => x.replace(/\), 0 busy/, '), 1 busy')), /text output has the station line "station: 2 concurrent jobs \(fixed\), 1 busy .*", expected 2 concurrent jobs, 0 busy/],
    ['text station', (t) => (t.hooks.text = (x) => x.replace('station:', 'jobs:')), /text output has no station line; expected 2 concurrent jobs, 0 busy as in the JSON/],
    ['text queue', (t) => (t.hooks.text = (x) => x.replace('queue:', 'jobs:')), /text output has no queue: line under Worker https:\/\/nibfin-1/],
    ['text name', (t) => (t.hooks.text = (x) => x.replace('nibfin-host: desk-1a2b3c4d', 'nibfin-host:')), /text output has no nibfin-host line/],
  ];
  for (const [what, change, want] of cases) {
    const reason = await failure(change);
    match(reason, want, what);
    ok(rulesOf(reason).includes('R5.43'), `${what}: ${reason}`);
  }
});

test('R5.43: a job that starts between the two host reads matches either of them, and a count neither has does not', async () => {
  const t = harness();
  let reads = 0;
  t.hooks.exec = (argv) => {
    // The job is there from the first status call on, so only the second host read has it.
    if (argv.at(-1) !== 'status') return undefined;
    const feed = { ...t.n.feed(), slots: { scripted: { total: 2, busy: reads++ } } };
    return { stdout: JSON.stringify(feed) };
  };
  t.hooks.view = (v, repo) => {
    if (repo === EXEC) v.host.nibfinHost.slots[0].busy = 1;
  };
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  const reason = await failure((x) => (x.hooks.view = (v, repo) => void (repo === EXEC && (v.host.nibfinHost.slots[0].busy = 2))));
  match(reason, /slots shows 2 busy scripted jobs, but podman exec \S+ nibfin host status printed 0 before and 0 after/);
});

test('R5.44: blockers, a missing or different job, jobsError and a result against the exit code', async () => {
  const issueA = (v: Json) => [...(v.repos?.[0].issues ?? []), ...(v.issues ?? [])].find((i: Json) => i.number === A) as Json | undefined;
  const inA = (change: (i: Json) => void) =>
    failure((t) => (t.hooks.view = (v) => {
      const i = issueA(v);
      if (i) change(i);
    }));
  const missing = await inA((i) => (i.jobs = []));
  deepEqual(rulesOf(missing), ['R5.44']);
  match(missing, new RegExp(`${HOST}o/exec#2 has in jobs the finished route job started \\S+ as missing, and nibfin\\.workers\\[\\]\\.records has it as route on desk`));
  match(missing, new RegExp(REPO));
  match(await inA((i) => (i.jobs[0].endedAt = iso(99))), /ended 2026-12-01T10:01:39\.000Z, success, and nibfin\.workers/);
  match(await inA((i) => (i.jobsError = { code: 'worker_unreachable', message: 'timed out' })), /has jobsError \(worker_unreachable: timed out\)/);
  match(await inA((i) => (i.jobs[0].result = 'JOB_FAILED')), /result JOB_FAILED for route job \S+, but its container exited 0/);
  match(await inA((i) => i.blockedBy.pop()), /has blockedBy \["o\/exec#1 OPEN"\], expected o\/exec#1 open and o\/peer#3 closed/);
  match(await failure((t) => (t.hooks.text = (x) => x.replace('job route', 'ran route'))), /R5\.44: gh nibfin status: #2 is listed, but no line under it is a job line of the route stage; the lines under it are: blocked by: o\/exec#1 open \| ran route: success on desk/);
});

test('the precondition names the job that failed, the one without an exit code, or that there was none', async () => {
  const failed = await failure((t) => ((t.n.records[0] as FakeRecord).result = 'JOB_FAILED'));
  match(failed, /^precondition not reached: no Nibfin job of o\/exec#2 ended with success and exit code 0; last seen: route job \S+ of o\/exec#2: done .*\(JOB_FAILED, exit code 0\)$/);
  match(await failure((t) => (t.n.containers = [])), /^precondition not reached: timed out after 600 s .*; last seen: route job \(id not known\) of o\/exec#2/);
  match(await failure((t) => (t.n.records = [])), /^precondition not reached: timed out after 600 s .*; it had none$/);
  match(await failure((t) => (t.n.statusError = { code: 'worker_unreachable', message: 'x' })), /the last read failed: the job records of .* worker_unreachable: x$/);
});

const QUERY = 'is:issue is:open label:scope assignee:o';
const searches = (calls: string[]) => calls.filter((c) => c.startsWith('GET /search/issues'));
const WAITED = `precondition not reached: timed out after 300 s waiting for GitHub search "${QUERY}" (login searched: o) to return o/exec#${A} and not #${P}; `;

test('search that returns fixture A at once is read once, with the query of the person view', async () => {
  const t = harness();
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  const [read, ...more] = searches(t.calls);
  deepEqual(more, []);
  equal(new URL(read?.split(' ')[1] ?? '', 'https://api.github.com').searchParams.get('q'), QUERY);
});

test('the person view is measured only after search returns fixture A and no longer P', async () => {
  const t = harness();
  let reads = 0;
  t.table['GET /search/issues'] = () => [found(), { status: 500, data: { message: 'boom' } }, found(A, P), found(A)][reads++];
  const readsAtStatus: number[] = [];
  const start = t.h.kit.now();
  t.hooks.view = (_, repo) => {
    if (repo !== undefined) return;
    readsAtStatus.push(reads);
  };
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  equal(searches(t.calls).length, 4);
  // The wait for the job reads the person view before the first search; every later read follows the last one.
  deepEqual([...new Set(readsAtStatus)], [0, 4]);
  ok(t.h.kit.now() - start >= 45_000);
});

test('search that never returns fixture A is run state that names the query, login, last result and wait', async () => {
  const t = harness();
  const other = { number: A, repository_url: `https://api.github.com/repos/${SECRET}` };
  t.table['GET /search/issues'] = { data: { items: [...found(C).data.items, other] } };
  const start = t.h.kit.now();
  const out = await t.run();
  equal(out.status, 'failed');
  equal(out.reason, `${WAITED}search last returned o/exec Issues [${C}] and 1 result(s) of other repositories`);
  ok(t.h.kit.now() - start >= 300_000);
  equal(t.envs.some((e) => e.XDG_DATA_HOME !== undefined), false);

  const none = await failure((x) => (x.table['GET /search/issues'] = found()));
  equal(none, `${WAITED}search last returned o/exec Issues [none] and 0 result(s) of other repositories`);
  const unscoped = await failure((x) => (x.table['GET /search/issues'] = found(A, P)));
  equal(unscoped, `${WAITED}search last returned o/exec Issues [${A}, ${P}] and 0 result(s) of other repositories, listing #${P}, which has no scope label`);
  deepEqual(rulesOf(unscoped), []);
});

test('a failing search read is named in the reason, after what an earlier read returned', async () => {
  const refused = { status: 422, data: { message: 'Validation Failed' } };
  const always = await failure((t) => (t.table['GET /search/issues'] = refused));
  ok(always.startsWith(`${WAITED}search returned no result; the last read failed: GitHub GET /search/issues`), always);
  match(always, /returned 422: Validation Failed$/);
  deepEqual(rulesOf(always), []);
  const later = await failure((t) => {
    let reads = 0;
    t.table['GET /search/issues'] = () => (reads++ ? refused : found(C));
  });
  match(later, /; search last returned o\/exec Issues \[1\] and 0 result\(s\) of other repositories; the last read failed: .* returned 422: Validation Failed$/);
});

test('an abort during the search wait ends the scenario with its own reason', async () => {
  const t = harness();
  t.table['GET /search/issues'] = () => {
    t.abort('the work limit passed');
    return found();
  };
  let error: unknown;
  await t.run().catch((e: unknown) => (error = e));
  match(String(error), /the work limit passed/);
});

/** The person text without fixture A's lines, as when GitHub's search leaves it out. */
const withoutA = (text: string) => {
  const lines = text.split('\n');
  lines.splice(lines.findIndex((l) => l.startsWith(`  #${A} `)), 3);
  return lines.join('\n');
};
/** Changes the person text only; `read` counts its reads from 1. Returns how many there were. */
function personText(t: ReturnType<typeof harness>, change: (text: string, read: number) => string): () => number {
  let reads = 0;
  t.hooks.text = (x, repo) => (repo === undefined ? change(x, ++reads) : x);
  return () => reads;
}
const stayedOut = (command: string, listed: string) =>
  `${command} did not list ${EXEC}#${A} in 3 reads although GitHub search last returned ${EXEC} Issues [${A}] and 0 result(s) of other repositories; it listed ${EXEC} Issues [${listed}]`;

test('a person text without fixture A is read again after search is confirmed again, and judged once it lists A', async () => {
  const t = harness();
  const reads = personText(t, (x, n) => (n === 1 ? withoutA(x) : x));
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  equal(reads(), 2);
  equal(searches(t.calls).length, 2);

  const later = await failure((x) => void personText(x, (text, n) => (n === 1 ? withoutA(text) : text.replace('job route', 'ran route'))));
  match(later, /^R5\.44: gh nibfin status: #2 is listed, but no line under it is a job line/);

  const healthy = harness();
  const once = personText(healthy, (x) => x);
  equal((await healthy.run()).status, 'passed');
  equal(once(), 1);
});

/** Leaves fixture A out of the person JSON that is read with each later person text, so both views lack it on the last read. */
const jsonDropsA = (t: ReturnType<typeof harness>, textReads: () => number) =>
  (t.hooks.view = (v, repo) => void (repo === undefined && textReads() > 1 && (v.repos = [])));
const HEADER_FOUND = `in the text the header line "${EXEC}" of ${EXEC} was found`;
const NO_HEADER = `in the text no header line names ${EXEC}`;
const jsonListed = (numbers: string) => `gh nibfin status --json of that read listed ${EXEC} Issues [${numbers}]`;
const textOnly = (header: string, section: string) =>
  `R5.44: gh nibfin status (read 3 of 3): the text output does not list ${EXEC}#${A}, which its JSON lists; ${header}; ${section}; ${jsonListed(`${A}`)}`;
const FOUND = `the header line "${EXEC}" of ${EXEC} was found`;
const SECTION = `its section is: #${C} e2e status: open blocker | #${P} other`;

test('a person text that never lists fixture A while its JSON does is an R5.44 failure, not run state', async () => {
  const t = harness();
  const reads = personText(t, withoutA);
  let jsonAfterText = 0;
  t.hooks.view = (_, repo) => void (repo === undefined && reads() > 0 && jsonAfterText++);
  const out = await t.run();
  equal(out.status, 'failed');
  equal(out.reason, textOnly(FOUND, SECTION));
  equal(reads(), 3);
  // Reads 2 and 3 each have their own JSON read; read 1 uses the one of the measurement.
  equal(jsonAfterText, 2);
  equal(searches(t.calls).length, 3);
});

test('a person text and JSON that both lack fixture A on the last read are run state with what each showed', async () => {
  const t = harness();
  const reads = personText(t, withoutA);
  jsonDropsA(t, reads);
  const out = await t.run();
  equal(out.status, 'failed');
  equal(out.reason, `precondition not reached: ${stayedOut('gh nibfin status', `${C}, ${P}`)}; ${HEADER_FOUND}; ${jsonListed('none')}`);
  equal(reads(), 3);
  equal(searches(t.calls).length, 3);
});

test('a person JSON that cannot be read beside the text leaves the absence as run state with its error', async () => {
  const t = harness();
  const reads = personText(t, withoutA);
  let failed = 0;
  // Only the two JSON reads beside the re-read texts fail, not the later ones without nibfin-host.
  t.hooks.status = (args) => (args.join(' ') === 'status --json' && reads() > 1 && failed++ < 2 ? { code: 1, stderr: 'boom' } : undefined);
  const out = await t.run();
  equal(
    out.reason,
    `precondition not reached: ${stayedOut('gh nibfin status', `${C}, ${P}`)}; ${HEADER_FOUND}; gh nibfin status --json of that read could not be read: gh nibfin status --json exited 1: stderr: boom; stdout: no output`,
  );
});

test('an Issue of another repository with the number of fixture A is not taken for it', async () => {
  for (const line of ['    job route: success on elsewhere', '    ran elsewhere']) {
    const reason = await failure((t) => void personText(t, (x) => [withoutA(x), SECRET, `  #${A} theirs`, line, '  #77 theirs too'].join('\n')));
    equal(reason, textOnly(FOUND, SECTION));
  }
});

test('a person text without a header for the execution sandbox says so and quotes the end of the text', async () => {
  const change = (x: string) => x.replace(`\n${EXEC}\n`, '\nrepository\n');
  const reason = await failure((t) => void personText(t, change));
  ok(reason.startsWith(`R5.44: gh nibfin status (read 3 of 3): the text output does not list ${EXEC}#${A}, which its JSON lists; no header line names ${EXEC}; the text ends: `), reason);
  ok(reason.endsWith(` | repository | #${C} e2e status: open blocker | #${A} e2e status: blocked Issue | blocked by: ${EXEC}#${C} open | job route: success on desk-1a2b3c4d | #${P} other; ${jsonListed(`${A}`)}`), reason);

  const long = await failure((t) => void personText(t, (x) => `${'x'.repeat(700)}\n${change(x)}`));
  match(long, /the text ends: …/);
  ok(!long.includes('x'.repeat(600)), long);

  const t = harness();
  jsonDropsA(t, personText(t, change));
  equal((await t.run()).reason, `precondition not reached: ${stayedOut('gh nibfin status', 'none')}; ${NO_HEADER}; ${jsonListed('none')}`);
});

test('a header of the execution sandbox with nothing under it is said to have an empty section', async () => {
  const reason = await failure((t) => void personText(t, (x) => x.slice(0, x.indexOf(`\n${EXEC}\n`) + EXEC.length + 1)));
  equal(reason, textOnly(FOUND, 'its section is empty'));
});

test('fixture A listed without any line under it is an R5.44 failure that says so', async () => {
  const reason = await failure((t) => void personText(t, (x) => x.split('\n').filter((l) => !l.startsWith('    ')).join('\n')));
  equal(reason, `R5.44: gh nibfin status: #${A} is listed, but no line under it is a job line of the route stage; there are no lines under it`);
});

test('the repository text without fixture A is an R5.44 failure that gives the listed numbers', async () => {
  const t = harness();
  t.hooks.text = (x, repo) => (repo === EXEC ? withoutA(x) : x);
  const out = await t.run();
  equal(out.reason, `R5.44: gh nibfin status -R ${EXEC}: #${A} is not listed in the text output; it lists [${C}, ${P}]`);
  equal(searches(t.calls).length, 1);
});

test('a search that stops returning fixture A during the re-check is run state, after the other problems', async () => {
  const t = harness();
  let reads = 0;
  t.table['GET /search/issues'] = () => (reads++ ? found(C) : found(A));
  const count = personText(t, withoutA);
  t.hooks.view = (v, r) => void (r === EXEC && delete v.lastJob);
  const out = await t.run();
  equal(out.status, 'failed');
  equal(count(), 1);
  deepEqual(rulesOf(out.reason), ['R5.49']);
  match(out.reason, /^R5\.49: .*; precondition not reached: gh nibfin status did not list o\/exec#2, and timed out after 300 s waiting for GitHub search .*; search last returned o\/exec Issues \[1\] and 0 result\(s\) of other repositories; in the text the header line "o\/exec" of o\/exec was found; gh nibfin status --json of that read listed o\/exec Issues \[2\]$/);
});

test('a failed re-read of the person text is reported as a text output that was not judged', async () => {
  const t = harness();
  personText(t, withoutA);
  let texts = 0;
  t.hooks.status = (args) => (args.length === 1 && ++texts === 2 ? { code: 1, stderr: 'boom' } : undefined);
  const out = await t.run();
  equal(out.reason, 'R5.43: the text output was not judged: gh nibfin status exited 1: stderr: boom; stdout: no output');
});

test('without nibfin-host: a JSON view without fixture A is read again, and run state when it stays out', async () => {
  const t = harness();
  let reads = 0;
  t.hooks.noHostView = (v) => {
    reads++;
    v.repos[0].issues[0].number = 77;
  };
  const out = await t.run();
  equal(out.status, 'failed');
  equal(out.reason, `precondition not reached: ${stayedOut(`${NO_HOST.slice(0, -2)}`, '77')}`);
  equal(reads, 3);
  equal(searches(t.calls).length, 3);
  const data = join(t.work, 'no-host', 'data');
  // Three JSON reads and one text read.
  deepEqual(t.envs.slice(-4).map((e) => e.XDG_DATA_HOME), [data, data, data, data]);
  equal(t.ghCalls.length, 1);
  match(await failure((x) => (x.hooks.noHostView = (v) => (v.repos = []))), /^precondition not reached: .*it listed o\/exec Issues \[none\]$/);
});

test('without nibfin-host: fixture A that appears on a re-read gets the R5.90 judgment', async () => {
  const appears = (change: (a: Json) => void) => {
    const t = harness();
    let reads = 0;
    t.hooks.noHostView = (v) => {
      if (reads++) change(v.repos[0].issues[0]);
      else v.repos = [];
    };
    return t.run();
  };
  const passed = await appears(() => {});
  equal(passed.status, 'passed', passed.reason);
  equal((await appears((a) => delete a.jobsError)).reason, `R5.90: ${NO_HOST}${EXEC}#${A} has no jobsError that says why its finished jobs were not read`);
});

/** The person text up to its Issue sections, laid out as gh nibfin prints it, with every kind of line that mentions the execution sandbox. */
const BEFORE_SECTIONS = [
  'nibfin-host: desk-1a2b3c4d, service running, image sha256:0123456789ab',
  `  job ${EXEC}#9 route running`,
  'Worker https://nibfin.example.workers.dev',
  '  queue: 1 queued, 0 running',
  `  job ${EXEC}@0123abc deliver queued`,
  `  registered: ${EXEC} (by o at 2026-12-05T11:47:06Z)`,
  `  registered: ${PEER} (by o at 2026-12-05T11:47:07Z)`,
  `  diagnostic ${EXEC}: the webhook failed (webhook_failed)`,
  'latest image: sha256:0123456789ab',
  '',
  'scope or request Issues assigned to o on github.com:',
];

test('repoSection gives the lines under the repository\'s own header, not under a line that only mentions it', () => {
  const mine = ['  #1 mine', `    blocked by: ${EXEC}#3 open`, '    job route: ok'];
  const text = [...BEFORE_SECTIONS, `${EXEC}-two`, '  #2 theirs', `x/${EXEC}`, '  #3 theirs', EXEC, ...mine, PEER, '  #9 theirs'].join('\n');
  deepEqual(findRepoSection(text, EXEC), { header: EXEC, lines: mine });
  deepEqual(textIssueNumbers(repoSection(text, EXEC)), [1]);
  deepEqual(repoSection(text.replaceAll('\n', '\r\n'), EXEC), mine);
  deepEqual(repoSection(`github.com/O/Exec\n  #1 a\n  #2 b`, EXEC), ['  #1 a', '  #2 b']);
});

test('findRepoSection tells a missing header from a header with nothing under it', () => {
  const noSection = [...BEFORE_SECTIONS, `${EXEC}-two`, '  #2 theirs', PEER, `  #1 ${EXEC} in a title`].join('\n');
  equal(findRepoSection(noSection, EXEC), undefined);
  deepEqual(repoSection(noSection, EXEC), []);
  deepEqual(findRepoSection(`${EXEC}\n${PEER}\n  #9 theirs`, EXEC), { header: EXEC, lines: [] });
  deepEqual(findRepoSection(EXEC, EXEC), { header: EXEC, lines: [] });
});

test('R5.46: an unregistered entry, a missing or wrong public one, a failed read and a sandbox that is gone', async () => {
  const listed = (change: (r: Json[]) => Json[]) => failure((t) => (t.hooks.view = (v) => (v.nibfinRepos = change(v.nibfinRepos))));
  const extra = await listed((r) => [...r, { repo: 'o/busy', permission: 'ADMIN' }, { repo: 'o/secret-plan-2', permission: 'ADMIN' }]);
  deepEqual(rulesOf(extra), ['R5.46']);
  match(extra, /nibfinRepos lists o\/busy, 1 other\(s\), which nibfin\.workers\[\]\.repos does not have/);
  match(await listed((r) => r.filter((x) => x.repo !== PUBLIC)), /does not list the registered o\/tool, but GitHub GET \/repos\/o\/tool gives this login WRITE/);
  match(await listed((r) => r.map((x) => (x.repo === PUBLIC ? { ...x, permission: 'READ' } : x))), /gives o\/tool the permission READ, but/);
  match(await listed((r) => r.filter((x) => x.repo !== PEER)), /nibfinRepos does not list o\/peer; it lists o\/exec, o\/tool, 2 other\(s\)/);
  match(await failure((t) => (t.table[`GET /repos/${PUBLIC}`] = { status: 500, data: { message: 'boom' } })), /not compared with GitHub for o\/tool: GitHub GET \/repos\/o\/tool returned 500: boom/);
  match(await failure((t) => (t.table[`GET /repos/${PEER}`] = { status: 404, data: {} })), /GET \/repos\/o\/peer answers 404 for a registered sandbox/);

  const gone = harness();
  gone.table[`GET /repos/${PUBLIC}`] = { status: 404, data: {} };
  gone.hooks.view = (v) => (v.nibfinRepos = v.nibfinRepos.filter((r: Json) => r.repo !== PUBLIC));
  const out = await gone.run();
  equal(out.status, 'passed', out.reason);
});

test('R5.49: a missing Issue, registration or latest job, and a stale one', async () => {
  const repo = async (change: (v: Json) => void) => {
    const reason = await failure((t) => (t.hooks.view = (v, r) => void (r === EXEC && change(v))));
    deepEqual(rulesOf(reason), ['R5.49'], reason);
    return reason;
  };
  match(await repo((v) => v.issues.pop()), /issues does not list open Issue #4/);
  match(await repo((v) => {
    delete v.registered;
    v.registeredError = { code: 'worker_unreachable', message: 'x' };
  }), /registered is undefined \(worker_unreachable: x\), expected true/);
  match(await repo((v) => (v.registration.worker = 'https://else.workers.dev')), /registration\.worker is https:\/\/else\.workers\.dev, expected https:\/\/nibfin-1/);
  match(await repo((v) => delete v.lastJob), /lastJob is missing, but the newest of nibfin\.workers\[\]\.records is route of o\/exec#2/);
  match(await repo((v) => (v.lastJob = { ...v.lastJob, startedAt: iso(-90), endedAt: iso(-60) })), /lastJob ended 2026-12-01T09:59:00\.000Z, before the route job of #2/);
});

test('R5.50: a leftover workflow file, an unregistered Repository reported as registered, no candidate and an unreadable list', async () => {
  const content = { data: { sha: 's', content: '' } };
  match(
    await failure((t) => (t.table[`GET /repos/${PEER}/contents/.github/workflows/nibfin-issue.yml`] = content)),
    /^R5\.50: not exercised: o\/peer has \.github\/workflows\/nibfin-issue\.yml on main/,
  );
  const always = await failure((t) => (t.hooks.view = (v, r) => void (r === FREE && (v.registered = true))));
  match(always, /^R5\.50: gh nibfin status -R o\/free --json: registered is true and registration is absent, expected false/);
  match(await failure((t) => (t.n.repos = t.n.repos.filter((r) => r !== PEER))), /R5\.50: .*o\/peer has no Nibfin workflow file and is not in nibfin\.workers\[\]\.repos/);
  // Every public Repository of the owner is taken, and the one of another owner cannot be read.
  match(await failure((t) => t.n.repos.push(FREE, 'o/busy')), /R5\.50: not exercised for a Repository that is not registered: nibfin\.workers\[\]\.repos has every public/);
  const unread = await failure((t) => (t.table['GET /users/o/repos'] = { status: 500, data: { message: 'boom' } }));
  deepEqual(rulesOf(unread), ['R5.46', 'R5.50']);
  match(unread, /the public repositories of the sandboxes' owner could not be listed: .* returned 500: boom/);
  equal(unregisteredRepo([{ full_name: 'o/b', open_issues_count: 1 }, { full_name: 'o/a', open_issues_count: 1 }, { full_name: 'o/c', open_issues_count: 0 }], ['O/C'], [EXEC]), 'o/a');
});

/** Every public Repository of the sandboxes' owner is a sandbox or registered, so none of them is free. */
function noFreeRepo(t: ReturnType<typeof harness>, other: object = { data: { full_name: READ_ONLY_REPO, private: false, open_issues_count: 3 } }) {
  t.table['GET /users/o/repos'] = { data: [EXEC, PUBLIC].map((full_name) => ({ full_name, private: false, open_issues_count: 0 })) };
  t.table[`GET /repos/${READ_ONLY_REPO}`] = other;
}
const FALLBACK = `GET /repos/${READ_ONLY_REPO}`;
const NOT_EXERCISED = "R5\\.50: not exercised for a Repository that is not registered: nibfin\\.workers\\[\\]\\.repos has every public repository GitHub lists for the sandboxes' owner, and ";

test('R5.50: a free public Repository of the owner is used, and the one of another owner is not read', async () => {
  const t = harness();
  const viewed: (string | undefined)[] = [];
  t.hooks.view = (_, repo) => void viewed.push(repo);
  equal((await t.run()).status, 'passed');
  equal(viewed.includes(FREE), true);
  equal(viewed.includes(READ_ONLY_REPO), false);
  equal(t.calls.some((c) => c.includes(READ_ONLY_REPO)), false);
});

test('R5.50: without a free public Repository of the owner, an unregistered public one of another owner is judged the same way', async () => {
  const t = harness();
  noFreeRepo(t);
  const viewed: (string | undefined)[] = [];
  t.hooks.view = (_, repo) => void viewed.push(repo);
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  equal(viewed.includes(READ_ONLY_REPO), true);
  equal(t.calls.filter((c) => c === FALLBACK).length, 1);

  // Its name is shown in a reason, while a private one in the same output stays hidden.
  const wrong = await failure((x) => {
    noFreeRepo(x);
    x.hooks.view = (v, repo) => {
      if (repo !== READ_ONLY_REPO) return;
      v.registered = true;
      v.registeredError = { code: 'github_failed', message: `GET /repos/${SECRET}: HTTP 500` };
    };
  });
  match(wrong, /^R5\.50: gh nibfin status -R octocat\/git-consortium --json: registered is true \(github_failed: GET \/repos\/<owner>\/another-repository: HTTP 500\)/);
});

test('R5.50: a Repository of another owner that is registered, in any case, not public or unreadable leaves the check not exercised', async () => {
  const cases: [(t: ReturnType<typeof harness>) => void, string][] = [
    [(t) => (noFreeRepo(t), void t.n.repos.push(READ_ONLY_REPO.toUpperCase())), 'nibfin\\.workers\\[\\]\\.repos has \\S+ too'],
    [(t) => noFreeRepo(t, { data: { full_name: READ_ONLY_REPO, private: true, open_issues_count: 0 } }), 'GitHub does not report \\S+ as public'],
    [(t) => noFreeRepo(t, { data: { full_name: READ_ONLY_REPO, open_issues_count: 0 } }), 'GitHub does not report \\S+ as public'],
    [(t) => noFreeRepo(t, { status: 500, data: { message: 'boom' } }), '.*returned 500: boom'],
    [(t) => noFreeRepo(t, { status: 404, data: { message: 'Not Found' } }), '.*returned 404: Not Found'],
  ];
  for (const [change, cause] of cases) {
    const t = harness();
    change(t);
    const viewed: (string | undefined)[] = [];
    t.hooks.view = (_, repo) => void viewed.push(repo);
    const out = await t.run();
    equal(out.status, 'failed', out.reason);
    match(out.reason, new RegExp(NOT_EXERCISED + cause));
    equal(viewed.includes(READ_ONLY_REPO), false);
  }
});

test('R5.47: a view that does not match the schema is named', async () => {
  const reason = await failure((t) => t.schema({ type: 'object', properties: { nothing: {} }, required: ['nothing'] }));
  match(reason, /^R5\.47: gh nibfin status --json does not match status\.schema\.json: \/ must have required property 'nothing'/);
});

test('R5.42: a change fails at once, is measured again while a sandbox job overlapped, and names changed settings fields only', async () => {
  const changing = (t: ReturnType<typeof harness>) => {
    let reads = 0;
    t.table[`GET /repos/${EXEC}/labels`] = () => ({ data: [{ name: `l${++reads}` }] });
  };
  match(await failure(changing), /^R5\.42: status changed the sandboxes on GitHub .* with no Nibfin job overlapping: o\/exec labels: added \[l2\]; removed \[l1\]$/);

  // A job of the sandbox gets a record during each measurement; another repository's is no overlap.
  const during = (repo: string) => (t: ReturnType<typeof harness>) => {
    changing(t);
    let n = 0;
    t.hooks.view = (v, r) => {
      if (r === EXEC) t.n.records.push({ repo, sha: 'a'.repeat(40), stage: 'route', host: t.n.name, startedAt: iso(100 + ++n), endedAt: iso(200 + n), result: 'success' });
      if (v.lastJob) v.lastJob = t.n.lastJob(EXEC);
    };
  };
  match(await failure(during(EXEC)), /R5\.42: .* while Nibfin jobs overlapped .*l6.*; overlapping jobs: route of o\/exec@aaaaaaa \(started/);
  match(await failure(during(SECRET)), /R5\.42: .* with no Nibfin job overlapping/);

  const settings = await failure((t) => {
    t.hooks.status = (args) => {
      if (args.length === 2 && args[0] === 'status') return undefined;
      if (args.length === 3 && args[2] === EXEC) t.n.install({ scripted: 2 }, { limits: { memory: '9g' } }).link = { state: 'connected', since: t.n.link?.since };
      return undefined;
    };
  });
  match(settings, /R5\.42: .*nibfin-host's settings\.json: changed limits(;|$)/);
  equal(settings.includes('9g'), false);
});

test('R5.42: a held job of a deleted sandbox Issue is no overlap, and one that is not confirmed still is', async () => {
  const held = { id: jobId(6), repo: PEER, issue: 99, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: iso(1) };
  const measured = async (answer: object) => {
    const t = harness();
    let reads = 0;
    t.table[`GET /repos/${EXEC}/labels`] = () => ({ data: [{ name: `l${++reads}` }] });
    t.table[`GET /repos/${PEER}/issues/99`] = answer;
    // Only the views list it, so the wait for idle slots before each measurement passes.
    t.hooks.view = (v, r) => {
      if (r === EXEC) v.host.nibfinHost.jobs = [held];
    };
    const { reason } = await t.run();
    return { reason, notCounted: t.logs.filter((l) => l.startsWith('not counted, ')) };
  };
  const gone = { status: 410, data: { message: 'This issue was deleted' } };
  const leftover = await measured(gone);
  match(leftover.reason, /R5\.42: status changed the sandboxes on GitHub .* with no Nibfin job overlapping: o\/exec labels: added \[l2\]; removed \[l1\]/);
  equal(leftover.notCounted.length, 1);
  match(leftover.notCounted[0] ?? '', /: shape of o\/peer#99 \(job [^)]*\)$/);

  const unconfirmed = await measured({ status: 404, data: { message: 'Not Found' } });
  match(unconfirmed.reason, /R5\.42: .* while Nibfin jobs overlapped .*l6.*; overlapping jobs: shape of o\/peer#99 .*not confirmed as deleted: GitHub GET \/repos\/o\/peer\/issues\/99 returned 404/);
  deepEqual(unconfirmed.notCounted, []);
});

test('R5.42: a held job of a deleted Issue that stays listed is logged once per measurement', async () => {
  const t = harness();
  let reads = 0;
  t.table[`GET /repos/${EXEC}/labels`] = () => ({ data: [{ name: `l${++reads}` }] });
  t.table[`GET /repos/${PEER}/issues/99`] = { status: 410, data: { message: 'This issue was deleted' } };
  t.n.jobs = [{ id: jobId(6), repo: PEER, issue: 99, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: iso(1) }];
  match((await t.run()).reason, /R5\.42: .* with no Nibfin job overlapping: o\/exec labels/);
  // One line of the wait for idle slots and one of the only measurement, each with the job once.
  const lines = t.logs.filter((l) => l.startsWith('not counted, '));
  deepEqual(lines.map((l) => l.split(jobId(6)).length - 1), [1, 1]);
});

test('overlap: a new record, a running job and a commit job count; a known record and another repository do not; an unread list throws', () => {
  const { n } = harness();
  const read = () => sandboxJobs(parseHostStatus(JSON.stringify(n.status())), [EXEC, PEER]);
  const baseline = read();
  deepEqual(overlappingJobs(baseline, [read()]), []);
  n.records.push({ repo: SECRET, issue: 1, stage: 'shape', host: 'x', startedAt: iso(1), endedAt: iso(2), result: 'success' });
  n.jobs = [{ id: jobId(8), repo: SECRET, issue: 1, stage: 'shape', state: 'running', startedAt: iso(1) }];
  deepEqual(overlappingJobs(baseline, [read()]), []);
  n.records.push({ repo: PEER, issue: 5, stage: 'route', host: 'x', startedAt: iso(40), endedAt: iso(41), result: 'success' });
  n.jobs.push({ id: jobId(9), repo: EXEC, stage: 'route', state: 'held', code: 'RESULT_NOT_SENT', startedAt: iso(50) });
  const got = overlappingJobs(baseline, [read(), read()]);
  equal(got.length, 2);
  match(got.join(), /route of o\/peer#5 .*route of o\/exec for a commit \(job \S+, held with RESULT_NOT_SENT/);
  n.error = { code: 'podman_failed', message: 'x' };
  let error = '';
  try {
    read();
  } catch (e) {
    error = String(e);
  }
  match(error, /jobs could not be read in full: it reports podman_failed: x/);
});

test('changedFields gives the paths that differ and no value', () => {
  deepEqual(changedFields({ a: 1, p: { x: { slots: 1 }, y: 2 } }, { a: 1, p: { x: { slots: 2 } } }), ['p.x.slots', 'p.y']);
  deepEqual(changedFields(undefined, { a: 1 }), ['the whole file']);
  deepEqual(changedFields({ a: [1] }, { a: [1] }), []);
});

test('hideRepos replaces whole names of other repositories and keeps the rest readable', () => {
  const names: RepoNames = { owner: 'o', nameable: new Set([EXEC, PUBLIC]), seen: new Set([FOREIGN]) };
  const hidden = (text: string) => hideRepos(text, names);
  equal(hidden(`worker_failed: GET /repos/${SECRET}: HTTP 500`), `worker_failed: GET /repos/${HIDDEN_REPO}: HTTP 500`);
  equal(hidden('shape of O/Secret-Plan#7, Friend/Hidden-Thing#8.'), `shape of ${HIDDEN_REPO}#7, ${HIDDEN_REPO}#8.`);
  // A longer name is another repository; a suffix of a sentence or a clone URL is not part of the name.
  equal(hidden('o/exec-private o/exec. https://github.com/o/tool.git o/secret.git'), `${HIDDEN_REPO} o/exec. https://github.com/o/tool.git ${HIDDEN_REPO}`);
  equal(hidden('q=repo%3Ao%2Fsecret-plan+is%3Aopen'), `q=repo%3A${HIDDEN_REPO}+is%3Aopen`);
  equal(hidden(String.raw`{"m":"line\no/secret-plan`), String.raw`{"m":"line\n` + HIDDEN_REPO);
  for (const kept of ['ghcr.io/o/nibfin@sha256:ab', 'friend/other', 'foo/bar', 'o/exec#1 and O/TOOL', HIDDEN_REPO]) equal(hidden(kept), kept);
  const out = hideOutput({ stdout: JSON.stringify({ a: [{ repo: 'third/party' }], e: 'line\nthird/party failed' }), stderr: 'third/party' }, names);
  deepEqual(JSON.parse(out.stdout), { a: [{ repo: HIDDEN_REPO }], e: `line\n${HIDDEN_REPO} failed` });
  equal(out.stderr, HIDDEN_REPO);
});

test('hideRepos still hides names in github.com URLs after a repository view, which gives its own name with the host', () => {
  for (const repo of [EXEC, FOREIGN]) {
    const names: RepoNames = { owner: 'o', nameable: new Set([EXEC, PUBLIC]), seen: new Set() };
    const shown = hideOutput({ stdout: JSON.stringify({ repo: `github.com/${repo}` }), stderr: '' }, names);
    deepEqual(JSON.parse(shown.stdout), { repo: `github.com/${repo === EXEC ? EXEC : HIDDEN_REPO}` });
    deepEqual([...names.seen], [repo]);
    for (const secret of [SECRET, ...(repo === FOREIGN ? [FOREIGN] : [])])
      equal(hideRepos(`https://github.com/${secret}/issues/7 github.com/${secret}`, names), `https://github.com/${HIDDEN_REPO}/issues/7 github.com/${HIDDEN_REPO}`);
    equal(hideRepos(`https://github.com/${PUBLIC}/issues/7`, names), `https://github.com/${PUBLIC}/issues/7`);
  }
});

test('a github.com URL of a private Repository is hidden in what is quoted after the repository view was read', async () => {
  for (const repo of [SECRET, FOREIGN]) {
    const url = (name: string) => `GET https://github.com/${name}/issues/7: HTTP 500`;
    // A failed text output, a failed view of the unregistered Repository, and a product error.
    const reason = await failure((t) => {
      t.hooks.status = (args) => (!args.includes('--json') || args.includes(FREE) ? { code: 1, stderr: url(repo) } : undefined);
      t.hooks.view = (v) => (v.nibfinReposError = { code: 'github_failed', message: url(repo) });
    });
    for (const command of ['gh nibfin status', `gh nibfin status -R ${EXEC}`, `gh nibfin status -R ${FREE} --json`])
      ok(reason.includes(`${command} exited 1: stderr: ${url(HIDDEN_REPO)}`), reason);
    ok(reason.includes(`nibfinReposError is (github_failed: ${url(HIDDEN_REPO)})`), reason);
  }
});

test('a failed product read of a private Repository keeps its field, code and status without the name, and is never requested', async () => {
  for (const repo of [SECRET, FOREIGN]) {
    const t = harness();
    t.table[`GET /repos/${repo}`] = { status: 500, data: { message: 'boom' } };
    t.hooks.view = (v) => (v.nibfinReposError = { code: 'github_failed', message: `GET /repos/${repo}: HTTP 500 Server Error` });
    const { reason } = await t.run();
    ok(reason.includes(`nibfinReposError is (github_failed: GET /repos/${HIDDEN_REPO}: HTTP 500 Server Error)`), reason);
    equal(t.calls.some((c) => c.includes(repo)), false);
  }
});

test('waiting for the job and for idle slots names no private Repository in a reason or a log line', async () => {
  const other = (repo: string): FakeRecord => ({ repo, issue: A, stage: 'shape', host: 'x', startedAt: iso(1), endedAt: iso(2), result: 'JOB_FAILED' });
  match(await failure((t) => (t.n.records = [other(SECRET), other(FOREIGN)])), /it had none$/);
  match(await failure((t) => {
    t.n.records.push(other(SECRET));
    t.n.containers = [];
  }), /last seen: route job \(id not known\) of o\/exec#2/);

  for (const [repo, state] of [[SECRET, 'running'], [FOREIGN, 'held']] as const) {
    const t = harness();
    t.n.jobs = [{ id: jobId(5), repo, issue: 7, stage: 'deliver', provider: 'scripted', state, startedAt: iso(1) }];
    const { reason } = await t.run();
    const job = `deliver of ${HIDDEN_REPO}#7 (job ${jobId(5)}, scripted, ${state}`;
    ok(reason.startsWith('precondition not reached: the 2 Runner slots are not idle') && reason.includes(job), reason);
    ok(t.logs.some((l) => l.includes(job)), t.logs.join('\n'));
  }
});

test('a failed or non-JSON status output is cut only after the names in it are replaced', async () => {
  // The last 1000 (or 600) characters would start inside the private name.
  for (const keep of [1000, 600])
    for (const code of [0, 1])
      for (const first of [true, false]) {
        const output = `o/secret-plan ${'.'.repeat(keep - 6)}`;
        const t = harness();
        t.hooks.status = (args, at) => (first || (at > 3 && args.length === 2) ? { code, stdout: output, stderr: output } : undefined);
        const { status, reason } = await t.run();
        equal(status, 'failed');
        match(reason, code ? /exited 1/ : /did not print JSON/);
        equal(/plan/.test(reason), false, reason);
      }
});

test('an abort ends the scenario with its own reason', async () => {
  const t = harness();
  t.hooks.status = () => {
    t.abort('the work limit passed');
    return undefined;
  };
  let error: unknown;
  await t.run().catch((e: unknown) => (error = e));
  match(String(error), /the work limit passed/);
});

const NO_HOST = 'gh nibfin status --json without nibfin-host: ';

test('R5.90: only the two statuses without nibfin-host get the replaced directories', async () => {
  const t = harness();
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  const data = join(t.work, 'no-host', 'data');
  deepEqual(t.envs.map((e) => e.XDG_DATA_HOME).filter((x) => x !== undefined), [data, data]);
  deepEqual(t.envs.slice(-2).map((e) => e.XDG_DATA_HOME), [data, data]);
  equal(t.envs.at(-1)?.PATH?.split(':')[0], join(t.work, 'no-host', 'bin'));
  equal(t.envs.at(-1)?.HOME, undefined);
  deepEqual(t.ghCalls, [{ args: ['extension', 'install', '.'], cwd: join(t.work, 'gh-nibfin'), env: { XDG_DATA_HOME: data } }]);
  // The script gives Podman the host's own directory back.
  ok(readFileSync(join(t.work, 'no-host', 'bin', 'podman'), 'utf8').includes(`XDG_DATA_HOME='${t.h.kit.env.XDG_DATA_HOME}'`));
});

test('R5.90: another Worker in status or the settings, another source and unread records are named with both URLs', async () => {
  const other = 'https://nibfin-1.other.workers.dev';
  const repo = (change: (v: Json) => void) => failure((t) => (t.hooks.view = (v, r) => void (r === EXEC && change(v))));
  match(await repo((v) => (v.nibfin.workers[0].url = other)), new RegExp(`R5\\.90: ${REPO}nibfin\\.workers lists ${other}, expected only ${WORKER}, the worker in nibfin-host's settings\\.json`));
  match(await repo((v) => v.nibfin.workers.push({ ...v.nibfin.workers[0], url: other })), new RegExp(`R5\\.90: .*lists ${WORKER}, ${other}, expected only ${WORKER}`));
  // The shared Worker is listed once for each installation.
  const t = harness();
  t.hooks.view = (v, r) => void (r === EXEC && v.nibfin.workers.push({ ...v.nibfin.workers[0], owner: 'org' }));
  equal((await t.run()).status, 'passed');
  match(await repo((v) => (v.nibfin.workers[0].owner = 'org')), /R5\.90: .*and no installation of o/);
  match(await repo((v) => (v.nibfin.source = 'gist')), /R5\.90: gh nibfin status -R o\/exec --json: nibfin\.source is gist, expected host/);
  match(
    await repo((v) => (v.nibfin.workers[0].statusError = { code: 'worker_unreachable', message: 'HTTP 500' })),
    /R5\.90: gh nibfin status -R o\/exec --json: the job records of \S+ \S+ \S+ \S+ could not be read: worker_unreachable: HTTP 500/,
  );
  const set = await failure((x) => void x.n.install({ scripted: 2 }, { worker: other }));
  match(set, new RegExp(`R5\\.90: ${HOST}nibfin\\.workers lists ${WORKER}, expected only ${other}`));
});

test('R5.93: the build in status and its text line must be the one /live reports around them', async () => {
  const wrong = await failure((t) => void (t.builds[0] = 'd'.repeat(40)));
  deepEqual(rulesOf(wrong), ['R5.93']);
  match(wrong, new RegExp(`^R5\\.93: gh nibfin status -R o/exec --json: nibfin\\.build is "${BUILD}", but /live reported d{40} and d{40} around it`));
  match(wrong, /R5\.93: gh nibfin status -R o\/exec: the Worker line of the text output is "Nibfin Worker .* \(build c+\)", expected it to show build d{40}/);
  // A deploy between the two reads: either commit will do.
  const deployed = harness();
  deployed.builds.splice(0, 1, 'd'.repeat(40), BUILD);
  equal((await deployed.run()).status, 'passed');
  match(await failure((t) => void (t.builds[0] = null)), /R5\.93: .*nibfin\.build is "c+", but \/live reported null and null around it$/);
  match(await failure((t) => void (t.builds[0] = 500)), /^R5\.93: the build of .* was not compared with status, because \/live could not be read: GET .*\/live returned 500: down$/);
  match(await failure((t) => (t.hooks.view = (v) => delete v.nibfin.build)), /R5\.93: .*nibfin\.build is missing/);
  match(await failure((t) => (t.hooks.text = (x) => x.replace(/ \(build c+\)/, ''))), /^R5\.93: gh nibfin status -R o\/exec: the Worker line/);
});

test('without nibfin-host: host-key data, a missing queue, sandbox or guide, and a wrong source each fail with the field', async () => {
  const json = (change: (v: Json) => void) => failure((t) => (t.hooks.noHostView = change));
  const w = (change: (w: Json) => void) => json((v) => change(v.nibfin.workers[0]));
  const a = (change: (i: Json) => void) => json((v) => change(v.repos[0].issues[0]));
  const cases: [Promise<string>, string][] = [
    [w((x) => (x.records = [])), `nibfin.workers[] of ${WORKER} has records, which need the host key`],
    [w((x) => (x.hosts = [{ name: 'desk', online: true }])), `nibfin.workers[] of ${WORKER} has hosts, which need the host key`],
    [w((x) => delete x.statusError), `nibfin.workers[] of ${WORKER} has no statusError`],
    [a((i) => (i.jobs = [{ stage: 'route', state: 'done', startedAt: iso(10) }])), `${EXEC}#${A} has in jobs the finished route job started ${iso(10)}, which needs the host key`],
    [a((i) => delete i.jobsError), `${EXEC}#${A} has no jobsError`],
    [w((x) => {
      delete x.queue;
      x.queueError = { code: 'worker_unreachable', message: 'HTTP 502' };
    }), `nibfin.workers[].queue of ${WORKER} is missing (worker_unreachable: HTTP 502)`],
    [w((x) => (x.repos = x.repos.filter((r: Json) => r.repo !== PEER))), `nibfin.workers[].repos of ${WORKER} does not list ${PEER}`],
    [w((x) => (x.reposError = { code: 'worker_unreachable', message: 'x' })), 'is given with an error (worker_unreachable: x)'],
    [json((v) => delete v.nibfin.note), 'nibfin.note is missing, expected that this machine has no station and to run station add'],
    [json((v) => (v.nibfin.note = 'this machine has no station yet')), 'nibfin.note is "this machine has no station yet", expected'],
    [json((v) => (v.nibfin.source = 'host')), 'nibfin.path and source are worker and host, expected worker and gist without an error'],
    [json((v) => (v.nibfin.error = { code: 'gist_failed', message: 'HTTP 500' })), 'nibfin.path and source are worker and gist (gist_failed: HTTP 500), expected'],
    [json((v) => (v.host.nibfinHost.installed = true)), 'host.nibfinHost.installed is true, expected false'],
    [w((x) => (x.owner = 'org')), 'and no installation of o'],
    [w((x) => (x.url = 'https://nibfin-1.other.workers.dev')), `has the installation of o on https://nibfin-1.other.workers.dev, expected ${WORKER}`],
  ];
  for (const [reason, want] of cases) {
    const said = await reason;
    deepEqual(rulesOf(said), ['R5.90'], said);
    ok(said.startsWith(`R5.90: ${NO_HOST}`) && said.includes(want), `${want}\n${said}`);
  }
  const text = (change: (t: string) => string) => failure((t) => (t.hooks.noHostText = change));
  match(await text((x) => x.replace('station add', 'setup')), /^R5\.90: gh nibfin status without nibfin-host: the text output has no line that says this machine has no station and names station add$/);
});

test('without nibfin-host: a context that still shows a host, cannot tell, or could not be prepared is not exercised', async () => {
  const state = (host: string, hostError?: object) =>
    failure((t) => (t.hooks.noHostView = (v) => void Object.assign(v.nibfin, { host, note: undefined }, hostError ? { hostError } : {})));
  match(await state('present'), /^R5\.90: gh nibfin status --json without nibfin-host: not exercised: nibfin\.host is present, expected absent with an empty XDG_DATA_HOME$/);
  match(await state('unknown', { code: 'podman_failed', message: 'exit 125' }), /not exercised: nibfin\.host is unknown, expected absent with an empty XDG_DATA_HOME \(podman_failed: exit 125\)$/);
  match(await failure((t) => (t.hooks.gh = () => ({ code: 1, stderr: 'no executable' }))), /^R5\.90: not exercised without nibfin-host: gh extension install \. with its own XDG_DATA_HOME exited 1: stderr: no executable; stdout: no output$/);
  match(await failure((t) => (t.hooks.exec = (argv) => (argv[0] === 'which' ? { code: 1 } : undefined))), /^R5\.90: not exercised without nibfin-host: which podman exited 1/);
});

test('without nibfin-host: a failed status gives its output without private names, beside the host branch\'s failure', async () => {
  const t = harness();
  let calls = 0;
  t.hooks.status = (args) => (t.envs.at(-1)?.XDG_DATA_HOME && args.includes('--json') && ++calls ? { code: 1, stderr: `gist_failed: ${SECRET}` } : undefined);
  t.hooks.view = (v, r) => void (r === EXEC && (v.nibfin.source = 'gist'));
  const { reason } = await t.run();
  equal(calls, 1);
  match(reason, /nibfin\.source is gist, expected host/);
  ok(reason.includes(`${NO_HOST}exited 1: stderr: gist_failed: ${HIDDEN_REPO}`), reason);
});

test('the podman script gives the real Podman the host\'s XDG_DATA_HOME, or none, and its arguments unchanged', () => {
  const dir = join(mkdtempSync(join(testDataHome(), 'script-')), "it's bin");
  mkdirSync(dir);
  const real = join(dir, 'podman');
  writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "${XDG_DATA_HOME-unset}" "$@"\n', { mode: 0o755 });
  const run = (dataHome: string | undefined) => {
    const script = join(dir, 'wrapper');
    writeFileSync(script, podmanScript(real, dataHome), { mode: 0o755 });
    return execFileSync(script, ['volume', 'exists', "a b'c"], { env: { PATH: process.env.PATH, XDG_DATA_HOME: '/replaced' }, encoding: 'utf8' });
  };
  equal(run("/own'er data"), "/own'er data\nvolume\nexists\na b'c\n");
  equal(run(undefined), "unset\nvolume\nexists\na b'c\n");
});
