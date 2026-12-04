// status-views over a fake host, Worker and GitHub: what each rule compares, and which names a reason may hold.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { HIDDEN_REPO, changedFields, hideOutput, hideRepos, overlappingJobs, sandboxJobs, unregisteredRepo } from '../../scenarios/management/status-view-checks.ts';
import type { RepoNames } from '../../scenarios/management/status-view-checks.ts';
import { r542Decision, runStatusViews, snapshotDiff } from '../../scenarios/management/status-views.ts';
import type { Field, Snapshot } from '../../scenarios/management/status-views.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { context, routes } from './fake.ts';
import type { Handler } from './fake.ts';
import { EXEC, PEER, setup, testDataHome } from './kit.ts';
import { jobId } from './nibfin-host.ts';
import type { FakeRecord } from './nibfin-host.ts';

const PUBLIC = 'o/tool';
const FREE = 'o/free';
const SECRET = 'o/secret-plan';
const FOREIGN = 'friend/hidden-thing';
const T0 = Date.parse('2026-12-01T10:00:00Z');
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
/** The fixture Issues in the order the scenario creates them; B is the peer's. */
const [C, A, B, P] = [1, 2, 3, 4];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A host and a Worker that agree with GitHub; each hook changes one thing before the scenario reads it. */
function harness() {
  const h = setup();
  const n = h.nibfin;
  const table: Record<string, Handler | object> = {};
  /** Changes a view's JSON; `view` is the repository of `-R`, or undefined for the person view. */
  const hooks: {
    view: (v: Json, view: string | undefined) => void;
    text: (t: string) => string;
    /** Replaces a whole command; `at` counts the status commands from 1. */
    status: (args: string[], at: number) => Partial<ExecResult> | undefined;
    exec: (argv: string[]) => Partial<ExecResult> | undefined;
  } = { view: () => {}, text: (t) => t, status: () => undefined, exec: () => undefined };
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
  table['GET /user'] = { data: { login: 'owner', id: 1 } };
  table[`GET /repos/${PUBLIC}`] = { data: { permissions: { ...permissions, admin: false, maintain: false } } };
  table['GET /users/o/repos'] = {
    data: [
      { full_name: EXEC, private: false, open_issues_count: 0 },
      { full_name: PUBLIC, private: false, open_issues_count: 0 },
      { full_name: 'o/busy', private: false, open_issues_count: 9 },
      { full_name: FREE, private: false, open_issues_count: 1 },
    ],
  };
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
    hooks.view(v, repo);
    return v;
  };
  const text = () => {
    const slots = Object.entries(n.slots()).map(([p, t]) => `  slots ${p}: ${t} (${n.busy[p] ?? 0} busy)`);
    return hooks.text([
      `nibfin-host: ${n.name}, service ${n.service}, image ${n.image}`, ...slots,
      `Worker ${n.worker}`, `  queue: ${n.queued} queued, ${n.running} running`,
      EXEC, `  #${C} e2e status: open blocker`, `  #${A} e2e status: blocked Issue`, `    blocked by: ${EXEC}#${C} open`, `    job route: success on ${n.name}`, `  #${P} other`,
    ].join('\n'));
  };
  let at = 0;
  const printed = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
  const host = {
    ...h.kit,
    github,
    exec: async (argv: string[], o?: { env?: Record<string, string> }) => {
      const r = hooks.exec(argv);
      return r ? { code: 0, stdout: '', stderr: '', ...r } : h.kit.exec(argv, o);
    },
    ghNibfin: async (args: string[]) => {
      equal(args[0], 'status');
      const r = hooks.status(args, ++at);
      if (r) return { code: 0, stdout: '', stderr: '', ...r };
      const repo = args.includes('-R') ? args[args.indexOf('-R') + 1] : undefined;
      return printed(args.includes('--json') ? JSON.stringify(view(repo)) : text());
    },
  };
  const work = mkdtempSync(join(testDataHome(), 'work-'));
  const schema = (s: unknown) => {
    mkdirSync(join(work, 'gh-nibfin', 'schema'), { recursive: true });
    writeFileSync(join(work, 'gh-nibfin', 'schema', 'status.schema.json'), JSON.stringify(s));
  };
  schema({ type: 'object', properties: { nibfin: {}, host: {} }, required: ['nibfin', 'host'] });
  const ctx = context(github, { facts: h.kit.facts, workPath: (...p) => join(work, ...p), signal: h.kit.signal });
  const run = async () => {
    const out = await runStatusViews(ctx, host);
    for (const said of [out.reason, ...h.logs]) nameless(said);
    return out;
  };
  /** No reason and no log line names a repository that is private or another owner's. */
  const nameless = (said: string) => ok(!/secret-plan|hidden-thing/i.test(said), said);
  return { h, n, table, calls, hooks, schema, run, abort: h.abort, logs: h.logs };
}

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

test('R5.43: each wrong, missing or failed host field is named with what it was compared with', async () => {
  // Only the repository view is wrong: the waits before the checks read the person view.
  const host = (change: (x: Json) => void) => (t: ReturnType<typeof harness>) => void (t.hooks.view = (v, r) => void (r === EXEC && change(v)));
  const cases: [string, (t: ReturnType<typeof harness>) => void, RegExp][] = [
    ['path', host((v) => (v.nibfin.path = 'earlier')), /nibfin\.path, source and host are earlier, host and present/],
    ['running', host((v) => (v.host.host.running = false)), /host\.host\.running is false/],
    ['login', host((v) => (v.host.providers = [{ provider: 'claude', loggedIn: false, error: { code: 'image_missing', message: 'no image' } }])), /shows claude not logged in \(image_missing: no image\)/],
    ['name', host((v) => (v.host.nibfinHost.name = 'other')), /nibfinHost\.name is other, but settings\.json has desk-1a2b3c4d/],
    ['image', host((v) => delete v.host.nibfinHost.image), /nibfinHost\.image is missing, but settings\.json has ghcr\.io\/taco3064\/nibfin@sha256:d+/],
    ['slots', host((v) => (v.host.nibfinHost.slots[0].total = 5)), /slots total 5, expected the 2 .*gives scripted a total of 5, but settings\.json has 2/],
    ['link', host((v) => (v.host.nibfinHost.link.since = iso(0))), /nibfinHost\.link is connected since 2026-12-01\S+, but podman exec nibfin-host-1 nibfin host status printed/],
    ['error', host((v) => (v.host.nibfinHost.error = { code: 'podman_failed', message: 'exit 125' })), /nibfinHost\.error is podman_failed: exit 125/],
    ['missing', host((v) => delete v.host.nibfinHost), /nibfin-host is not installed/],
    ['queue', host((v) => {
      delete v.nibfin.workers[0].queue;
      v.nibfin.workers[0].queueError = { code: 'worker_unreachable', message: 'HTTP 500' };
    }), /workers\[\]\.queue of \S+ is missing \(worker_unreachable: HTTP 500\)/],
    ['offline', host((v) => (v.nibfin.workers[0].hosts[0].online = false)), /hosts of \S+ shows desk-1a2b3c4d offline/],
    ['service', (t) => (t.hooks.exec = (argv) => (argv.includes('is-active') ? { code: 3, stdout: 'failed\n' } : undefined)), /nibfinHost\.service is active, but systemctl --user is-active nibfin-host-1\.service printed failed/],
    ['service unread', (t) => (t.hooks.exec = (argv) => (argv.includes('is-active') ? { code: 1, stderr: 'Failed to connect to bus' } : undefined)), /exited 1 without a state: Failed to connect to bus/],
    ['feed unread', (t) => (t.hooks.exec = (argv) => (argv.at(-1) === 'status' ? { code: 125, stderr: 'no container' } : undefined)), /not compared with the host: podman exec nibfin-host-1 nibfin host status exited 125: no container/],
    ['text slots', (t) => (t.hooks.text = (x) => x.replace(/slots scripted: 2/, 'slots scripted: 3')), /text output has no slots line with the 2 scripted/],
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
  match(reason, /slots shows 2 busy scripted slot\(s\), but podman exec \S+ nibfin host status printed 0 before and 0 after/);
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
  match(await failure((t) => (t.hooks.text = (x) => x.replace('job route', 'ran route'))), /text output has no job line of the route stage under #2/);
});

test('the precondition names the job that failed, the one without an exit code, or that there was none', async () => {
  const failed = await failure((t) => ((t.n.records[0] as FakeRecord).result = 'JOB_FAILED'));
  match(failed, /^precondition not reached: no Nibfin job of o\/exec#2 ended with success and exit code 0; last seen: route job \S+ of o\/exec#2: done .*\(JOB_FAILED, exit code 0\)$/);
  match(await failure((t) => (t.n.containers = [])), /^precondition not reached: timed out after 600 s .*; last seen: route job \(id not known\) of o\/exec#2/);
  match(await failure((t) => (t.n.records = [])), /^precondition not reached: timed out after 600 s .*; it had none$/);
  match(await failure((t) => (t.n.statusError = { code: 'worker_unreachable', message: 'x' })), /the last read failed: the job records of .* worker_unreachable: x$/);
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
  match(await failure((t) => t.n.repos.push(FREE, 'o/busy')), /R5\.50: not exercised for a Repository that is not registered: nibfin\.workers\[\]\.repos has every public/);
  const unread = await failure((t) => (t.table['GET /users/o/repos'] = { status: 500, data: { message: 'boom' } }));
  deepEqual(rulesOf(unread), ['R5.46', 'R5.50']);
  match(unread, /the public repositories of the sandboxes' owner could not be listed: .* returned 500: boom/);
  equal(unregisteredRepo([{ full_name: 'o/b', open_issues_count: 1 }, { full_name: 'o/a', open_issues_count: 1 }, { full_name: 'o/c', open_issues_count: 0 }], ['O/C'], [EXEC]), 'o/a');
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
    t.n.busy = { scripted: 1 };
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
