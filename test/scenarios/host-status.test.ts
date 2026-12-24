// Reading `gh nibfin status --json`: the parsed fields and the decisions the harness takes from them.
import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub } from '../../src/host/github.ts';
import {
  hostText,
  idleProblem,
  jobText,
  otherHostsOnline,
  parseHostStatus,
  providerProblem,
  readHostStatus,
  readRegistration,
  restProblem,
  sameUrl,
  slotTotal,
  stationProviders,
  withoutDeletedIssueJobs,
  workerRecords,
} from '../../scenarios/lib/host-status.ts';
import type { WorkerStatus } from '../../scenarios/lib/host-status.ts';

const URL = 'https://nibfin-1.x.workers.dev';
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Shaped like gh-nibfin's schema/status.schema.json on a machine with nibfin-host (source `host`). */
const HOST = {
  schemaVersion: 2,
  user: 'o',
  host: {
    host: { running: true },
    runners: { runners: null },
    nibfinHost: {
      installed: true,
      service: 'active',
      image: 'ghcr.io/taco3064/nibfin@sha256:' + 'd'.repeat(64),
      worker: URL,
      name: 'desk-1',
      link: { state: 'connected', since: '2026-11-30T03:00:01Z' },
      slots: [
        { provider: 'claude', total: 0, busy: 0 },
        { provider: 'scripted', total: 2, busy: 0 },
      ],
      jobs: [] as unknown[],
    } as Record<string, unknown>,
  },
  nibfin: {
    path: 'worker',
    source: 'host',
    host: 'present',
    workers: [
      {
        url: URL,
        owner: 'O',
        ownerType: 'User',
        queue: { queued: 0, running: 0, hostsOnline: 1, hostsTotal: 2 },
        hosts: [
          { name: 'desk-1', online: true, slots: { scripted: 2 }, busy: 0 },
          { name: 'old-2', online: false, slots: null, busy: 0 },
        ],
        repos: [{ repo: 'o/exec', worker: URL }],
      } as Record<string, unknown>,
    ],
  },
};

/** A machine without nibfin-host, or whose podman machine is stopped: the Worker comes from the gist. */
const gist = (hostsOnline: number, stopped = false) => {
  const s = clone(HOST) as Record<string, unknown> & typeof HOST;
  const error = { code: 'machine_stopped', message: 'the podman machine is stopped' };
  s.host.nibfinHost = { installed: stopped ? null : false, slots: [], jobs: [], ...(stopped ? { error } : {}) };
  Object.assign(s.nibfin, { source: 'gist', host: stopped ? 'unknown' : 'absent', ...(stopped ? { hostError: error } : {}) });
  s.nibfin.workers = [
    {
      url: URL,
      owner: 'o',
      queue: { queued: 0, running: 0, hostsOnline, hostsTotal: 2 },
      statusError: { code: 'host_missing', message: 'no nibfin-host' },
      repos: null,
    },
  ];
  return s;
};
const parse = (v: unknown) => parseHostStatus(JSON.stringify(v));
const withHost = (change: Record<string, unknown>) => {
  const s = clone(HOST);
  Object.assign(s.host.nibfinHost, change);
  return parse(s);
};
const withWorker = (s: ReturnType<typeof gist> | typeof HOST, change: Record<string, unknown>) => {
  const c = clone(s);
  Object.assign(c.nibfin.workers[0] as object, change);
  return parse(c);
};
const HELD = { id: 'j-1', repo: 'o/exec', issue: 7, stage: 'shape', provider: 'scripted', state: 'held', code: 'HOST_OFFLINE', startedAt: '2026-11-30T03:00:00Z' };

/** A finished job as the Worker's records name it. */
const RECORD = { repo: 'o/exec', issue: 7, stage: 'shape', host: 'desk-1', startedAt: '2026-11-30T03:00:00Z', endedAt: '2026-11-30T03:05:00Z', result: 'success' };

test("the Worker's job records parse; an absent list is empty only when the Worker was read through nibfin-host", () => {
  const commit = { ...RECORD, issue: undefined, sha: 'a'.repeat(40), stage: 'checks', result: 'JOB_FAILED' };
  const w = withWorker(HOST, { records: [RECORD, commit] }).workers[0];
  deepEqual(w?.records?.map((r) => [r.issue, r.sha, r.stage, r.result]), [[7, undefined, 'shape', 'success'], [undefined, 'a'.repeat(40), 'checks', 'JOB_FAILED']]);
  const read = (s: ReturnType<typeof parse>) => workerRecords(s, s.workers[0] as WorkerStatus);
  equal(read(withWorker(HOST, { records: [RECORD] })).length, 1);
  // The product prints no `records` key when the Worker has none.
  deepEqual(read(parse(HOST)), []);
  const statusError = { code: 'worker_unreachable', message: 'timed out' };
  throws(() => read(withWorker(HOST, { statusError })), /^Error: the job records of the Nibfin Worker \S+ could not be read: worker_unreachable: timed out$/);
  throws(() => read(parse(gist(1))), /could not be read: host_missing: no nibfin-host$/);
  throws(() => read(withWorker(gist(1), { statusError: undefined })), /could not be read: status read the Worker from source gist, not through nibfin-host$/);
});

test('a connected host parses with its slots, link and Worker, and reads idle', () => {
  const s = parse(HOST);
  deepEqual([s.path, s.source, s.host, s.nibfinHost?.name, s.nibfinHost?.link?.since], ['worker', 'host', 'present', 'desk-1', '2026-11-30T03:00:01Z']);
  deepEqual(s.workers[0]?.repos, ['o/exec']);
  equal(idleProblem(s, 2), undefined);
  equal(hostText(s), 'nibfin-host desk-1: service active, link connected since 2026-11-30T03:00:01Z, slots claude 0 (0 busy), scripted 2 (0 busy), jobs none');
});

test("a job's reason is read when status gives one, and shown after its code without any token", () => {
  const read = (extra: Record<string, unknown>) => {
    const s = withHost({ jobs: [{ ...HELD, ...extra }] });
    const job = s.nibfinHost?.jobs[0];
    if (!job) throw new Error('no job');
    return { reason: job.reason, text: jobText(job) };
  };
  const plain = 'shape of o/exec#7 (job j-1, scripted, held with HOST_OFFLINE, started 2026-11-30T03:00:00Z)';
  deepEqual(read({}), { reason: undefined, text: plain });
  deepEqual(read({ reason: '' }), { reason: '', text: plain });
  equal(read({ reason: 'GET /x returned 502' }).text, plain.replace('HOST_OFFLINE', 'HOST_OFFLINE: GET /x returned 502'));
  equal(read({ reason: `bad ghs_${'a'.repeat(36)}` }).text, plain.replace('HOST_OFFLINE', 'HOST_OFFLINE: bad <token>'));
  throws(() => read({ reason: 7 }), /host\.nibfinHost\.jobs\[0\]\.reason is missing or not a string/);
});

test('a missing or malformed field throws naming it', () => {
  const cases: [string, (s: typeof HOST) => void][] = [
    ['host is', (s) => delete (s as Partial<typeof HOST>).host],
    ['nibfin.path is', (s) => delete (s.nibfin as Partial<typeof HOST.nibfin>).path],
    ['host.nibfinHost.installed is', (s) => delete s.host.nibfinHost.installed],
    ['host.nibfinHost.slots is', (s) => delete s.host.nibfinHost.slots],
    ['host.nibfinHost.slots[0].busy is', (s) => (s.host.nibfinHost.slots = [{ provider: 'x', total: 1 }])],
    ['host.nibfinHost.jobs[0].stage is', (s) => (s.host.nibfinHost.jobs = [{ ...HELD, stage: undefined }])],
    ['host.nibfinHost.link.state is', (s) => (s.host.nibfinHost.link = {})],
    ['nibfin.workers[0].queue.hostsOnline is', (s) => ((s.nibfin.workers[0] as Record<string, unknown>).queue = { queued: 0, running: 0 })],
    ['nibfin.workers[0].records[0].result is', (s) => ((s.nibfin.workers[0] as Record<string, unknown>).records = [{ ...RECORD, result: undefined }])],
    ['nibfin.workers[0].records[0].issue is', (s) => ((s.nibfin.workers[0] as Record<string, unknown>).records = [{ ...RECORD, issue: '7' }])],
    ['nibfin.workers[0].hosts[0].online is', (s) => ((s.nibfin.workers[0] as Record<string, unknown>).hosts = [{ name: 'x' }])],
  ];
  for (const [field, change] of cases) {
    const s = clone(HOST);
    change(s);
    throws(() => parse(s), (e: Error) => e.message.startsWith(`gh nibfin status --json: ${field} missing or not `), field);
  }
  throws(() => parseHostStatus('oops'), /^Error: gh nibfin status --json did not print JSON: oops$/);
});

test('a failed status command keeps the end of both streams', async () => {
  await rejects(
    readHostStatus(async () => ({ code: 4, stdout: 'a'.repeat(3000) + 'OUT', stderr: 'b'.repeat(3000) + 'ERR' })),
    /^Error: gh nibfin status --json exited 4: stderr: b{997}ERR; stdout: a{997}OUT$/,
  );
});

test('the idle decision names each reason, held jobs with their code', () => {
  match(idleProblem(withHost({ jobs: [HELD] }), 2) ?? '', /^jobs: shape of o\/exec#7 \(job j-1, scripted, held with HOST_OFFLINE, started /);
  equal(idleProblem(withHost({ slots: [{ provider: 'scripted', total: 2, busy: 1 }] }), 2), 'busy: 1 of 2 scripted');
  equal(idleProblem(parse(HOST), 4), 'it has 2 slot(s), expected 4');
  equal(idleProblem(withHost({ service: 'inactive' }), 2), 'its service is inactive');
  equal(idleProblem(withHost({ link: { state: 'key-refused' } }), 2), 'its link to the Worker is key-refused');
  equal(idleProblem(withHost({ link: undefined }), 2), 'its link to the Worker is not reported');
  // Jobs status could not check are only counted in the error, so an error is never idle.
  equal(idleProblem(withHost({ error: { code: 'podman_failed', message: '1 job left out' } }), 2), 'it reports podman_failed: 1 job left out');
  equal(idleProblem(parse(gist(0)), 0), 'nibfin-host is not installed');
  equal(idleProblem(parse(gist(0, true)), 0), 'nibfin-host could not be read');
});

test('the provider decision wants every slot on the provider and none elsewhere', () => {
  equal(providerProblem(parse(HOST), 'scripted', 2), undefined);
  equal(providerProblem(parse(HOST), 'claude', 2), 'the Runner slots are 2 scripted, not 2 claude');
  const split = withHost({ slots: [{ provider: 'claude', total: 1, busy: 0 }, { provider: 'scripted', total: 2, busy: 0 }] });
  equal(providerProblem(split, 'scripted', 2), 'the Runner slots are 1 claude, 2 scripted, not 2 scripted');
  equal(providerProblem(parse(gist(0)), 'scripted', 2), 'the Runner slots are none, not 2 scripted');
});

test('a host is at rest without nibfin-host, with its machine stopped, with no slot and no job, or with idle slots', () => {
  const none = [{ provider: 'claude', total: 0, busy: 0 }];
  equal(restProblem(parse(gist(0))), undefined);
  equal(restProblem(parse(gist(0, true))), undefined);
  equal(restProblem(parse(HOST)), undefined);
  // What `runner remove` leaves: the settings with 0 slots and no service.
  equal(restProblem(withHost({ service: 'inactive', link: undefined, slots: none })), undefined);
  // At 0 slots a removal still waits for running jobs.
  match(restProblem(withHost({ slots: none, jobs: [HELD] })) ?? '', /jobs: shape of/);
  match(restProblem(withHost({ slots: none, error: { code: 'podman_failed', message: 'x' } })) ?? '', /podman_failed/);
  match(restProblem(withHost({ slots: [{ provider: 'scripted', total: 2, busy: 2 }] })) ?? '', /^busy: 2 of 2 scripted$/);
  match(restProblem(withHost({ installed: null, slots: [], error: { code: 'podman_failed', message: 'x' } })) ?? '', /could not be read/);
});

test('other hosts are named from this host\'s own read, counted from the gist read, and never guessed as none', () => {
  equal(otherHostsOnline(parse(HOST), 'o'), undefined);
  const hosts = [{ name: 'desk-1', online: true }, { name: 'other', online: true }, { name: 'old-2', online: false }];
  const two = withWorker(HOST, { hosts, queue: { queued: 1, running: 2, hostsOnline: 2, hostsTotal: 3 } });
  equal(
    otherHostsOnline(two, 'o'),
    `host(s) other online on ${URL}; 2 host(s) online of 3 registered, this machine's included; jobs: 1 queued, 2 running`,
  );
  equal(otherHostsOnline(parse(gist(0)), 'o'), undefined);
  equal(otherHostsOnline(parse(gist(1)), 'o'), `1 host(s) online of 2 registered on ${URL}; jobs: 0 queued, 0 running`);
  const refused = { code: 'worker_error', message: '503' };
  // The names alone decide, so an unreadable queue is said and neither throws nor shows as zeros.
  const named = `host(s) other online on ${URL}; the queue could not be read: `;
  equal(otherHostsOnline(withWorker(HOST, { hosts, queue: undefined, queueError: refused }), 'o'), `${named}worker_error: 503`);
  equal(otherHostsOnline(withWorker(HOST, { hosts, queue: undefined }), 'o'), `${named}status reports none and no error`);
  equal(otherHostsOnline(withWorker(HOST, { queue: undefined, queueError: refused }), 'o'), undefined);
  throws(() => otherHostsOnline(withWorker(HOST, { statusError: refused }), 'o'), /the hosts of the Nibfin Worker .* could not be read: worker_error: 503/);
  throws(() => otherHostsOnline(withWorker(HOST, { hosts: undefined }), 'o'), /the hosts of .* could not be read/);
  throws(() => otherHostsOnline(withWorker(gist(0), { queue: undefined, queueError: refused }), 'o'), /the queue of .* could not be read: worker_error: 503/);
  throws(() => otherHostsOnline(parse(HOST), 'someone'), /lists no Nibfin Worker of someone/);
});

/** What `status -R o/exec --json` gives with this answer. */
const registration = (stdout: unknown, code = 0, stderr = '') =>
  readRegistration(async (args) => {
    deepEqual(args, ['status', '-R', 'o/exec', '--json']);
    return { code, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr };
  }, 'o/exec');

test('the repository view gives the registration and its Worker, or the error that hid it', async () => {
  deepEqual(await registration({ repo: 'o/exec', registered: true, registration: { repo: 'o/exec', worker: URL } }), {
    registered: true,
    worker: URL,
    error: undefined,
  });
  deepEqual(await registration({ repo: 'o/exec', registered: false }), { registered: false, worker: undefined, error: undefined });
  // Unknown is neither registered nor not registered.
  const registeredError = { code: 'worker_error', message: 'HTTP 503' };
  deepEqual(await registration({ repo: 'o/exec', registeredError }), { registered: undefined, worker: undefined, error: registeredError });
});

test('a malformed registration field or a failed status -R throws naming it', async () => {
  await rejects(registration({ registered: 'yes' }), /the view of o\/exec\.registered is missing or not a boolean$/);
  await rejects(registration({ registered: true, registration: {} }), /the view of o\/exec\.registration\.worker is missing or not a string$/);
  await rejects(registration({ registeredError: { code: 'x' } }), /the view of o\/exec\.registeredError\.message is missing or not a string$/);
  await rejects(registration('oops'), /^Error: gh nibfin status -R o\/exec --json did not print JSON: oops$/);
  await rejects(registration('', 4, 'no_worker: run setup'), /^Error: gh nibfin status -R o\/exec --json exited 4: stderr: no_worker: run setup; stdout: no output$/);
});

test('Worker URLs compare without a final slash, and no URL matches none', () => {
  equal(sameUrl(URL + '/', URL), true);
  equal(sameUrl(URL, 'https://other.workers.dev'), false);
  equal(sameUrl(URL, undefined), false);
});

/** A GitHub that gives every request the same answer, with the requests it got. */
function answering(answer: () => Response) {
  const calls: string[] = [];
  const github = createGitHub(() => 'tok', async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${new globalThis.URL(String(input)).pathname}`);
    return answer();
  });
  return { github, calls };
}
const json = (status: number, data: unknown) => () => new Response(JSON.stringify(data), { status });
const SANDBOXES = { execution: 'o/exec', peer: 'o/peer' };

test('only held jobs whose sandbox Issue answers 410 are left out, and the status read stays as it was', async () => {
  const { github, calls } = answering(json(410, { message: 'This issue was deleted' }));
  const jobs = [
    { ...HELD, id: 'exec' },
    { ...HELD, id: 'peer', repo: 'O/Peer', issue: 8 },
    { ...HELD, id: 'running', state: 'running', code: undefined },
    { ...HELD, id: 'commit', issue: undefined },
    { ...HELD, id: 'other', repo: 'o/exec-2' },
  ];
  const s = withHost({ jobs });
  const before = clone(s);
  const got = await withoutDeletedIssueJobs(github, SANDBOXES, s);
  deepEqual(got.deleted.map((j) => j.id), ['exec', 'peer']);
  deepEqual(got.status.nibfinHost?.jobs.map((j) => j.id), ['running', 'commit', 'other']);
  equal(got.unconfirmed.size, 0);
  deepEqual(calls, ['GET /repos/o/exec/issues/7', 'GET /repos/o/peer/issues/8']);
  deepEqual(clone(s), before);
  // Nothing but the job list and the busy counts differs.
  const rest = { jobs: [], slots: [] };
  deepEqual({ ...got.status, nibfinHost: { ...got.status.nibfinHost, ...rest } }, { ...s, nibfinHost: { ...s.nibfinHost, ...rest } });
});

test('each left-out agent job takes its slot off its own provider, never below zero, and every other busy slot stays', async () => {
  const job = (id: string, over: Record<string, unknown> = {}) => ({ ...HELD, id, ...over });
  // Issue 9 is open; every other Issue read is deleted.
  const github = createGitHub(() => 'tok', async (input) => (String(input).endsWith('/issues/9') ? json(200, { state: 'open' }) : json(410, {}))());
  const stay = [job('running', { state: 'running', code: undefined }), job('unconfirmed', { issue: 9 }), job('other', { repo: 'o/else' })];
  // The jobs, then the busy counts of claude and scripted as read and as returned.
  const cases: [ReturnType<typeof job>[], [number, number], [number, number]][] = [
    [[job('one')], [1, 2], [1, 1]],
    [[job('claude', { provider: 'claude' })], [1, 2], [0, 2]],
    [[job('one'), job('two', { stage: 'deliver' })], [1, 2], [1, 0]],
    [[job('route', { stage: 'route' }), job('finish', { stage: 'finish' })], [1, 2], [1, 2]],
    [[job('nobody', { provider: undefined })], [1, 2], [1, 2]],
    [[job('one'), job('two')], [0, 1], [0, 0]],
    [[job('one'), ...stay], [0, 4], [0, 3]],
  ];
  for (const [jobs, [claude, scripted], expected] of cases) {
    const s = withHost({ slots: [{ provider: 'claude', total: 2, busy: claude }, { provider: 'scripted', total: 4, busy: scripted }], jobs });
    const before = clone(s);
    const got = await withoutDeletedIssueJobs(github, SANDBOXES, s);
    deepEqual(got.status.nibfinHost?.slots.map((x) => x.busy), expected, jobs.map((j) => j.id).join());
    deepEqual(clone(s), before);
  }
});

test('a held job stays, with the reason, when its Issue is not confirmed as deleted', async () => {
  const cases: [() => Response, RegExp][] = [
    [json(404, { message: 'Not Found' }), /returned 404, which does not confirm a deletion$/],
    [json(200, { state: 'open' }), /returned 200, the Issue is open$/],
    [json(200, { state: 'closed' }), /returned 200, the Issue is closed$/],
    [json(301, { message: 'Moved Permanently' }), /returned 301: Moved Permanently$/],
    [json(403, { message: 'Resource not accessible' }), /returned 403: Resource not accessible$/],
    [() => { throw new Error('socket hang up'); }, /socket hang up/],
  ];
  for (const [answer, why] of cases) {
    const s = withHost({ jobs: [HELD] });
    const got = await withoutDeletedIssueJobs(answering(answer).github, SANDBOXES, s);
    deepEqual(got.deleted, []);
    deepEqual(got.status, s);
    const [text] = [...got.unconfirmed.values()];
    match(text ?? '', /^shape of o\/exec#7 \(job j-1, .*\), its Issue is not confirmed as deleted: .*GET \/repos\/o\/exec\/issues\/7/);
    match(text ?? '', why);
  }
});

test('without a held job of a sandbox Issue GitHub is not read, and an abort during the read ends it with its reason', async () => {
  const { github, calls } = answering(json(410, {}));
  for (const s of [parse(HOST), parse(gist(0)), withHost({ jobs: [{ ...HELD, state: 'running' }, { ...HELD, repo: 'x/exec' }] })])
    equal((await withoutDeletedIssueJobs(github, SANDBOXES, s)).status, s);
  deepEqual(calls, []);
  const stop = new AbortController();
  const aborting = answering(() => {
    stop.abort(new Error('budget ran out'));
    throw new Error('socket hang up');
  });
  await rejects(withoutDeletedIssueJobs(aborting.github, SANDBOXES, withHost({ jobs: [HELD] }), stop.signal), /^Error: budget ran out$/);
});

/** HOST as a gh-nibfin with stations prints it: one shared job count, which every provider entry repeats. */
const station = (providers: string[], total: number, busy: number, jobs: unknown[] = []) => {
  const s = clone(HOST);
  Object.assign(s.host.nibfinHost, {
    shared: { total, busy },
    jobsAuto: true,
    slots: providers.map((provider) => ({ provider, total, busy })),
    jobs,
  });
  return parseHostStatus(JSON.stringify(s));
};

test("a station's shared count is its job count, whatever the number of providers", () => {
  const one = station(['scripted'], 4, 0);
  deepEqual([one.nibfinHost?.shared, one.nibfinHost?.jobsAuto], [{ total: 4, busy: 0 }, true]);
  deepEqual([slotTotal(one), stationProviders(one), idleProblem(one, 4), restProblem(one)], [4, ['scripted'], undefined, undefined]);
  equal(providerProblem(one, 'scripted', 4), undefined);

  const two = station(['claude', 'scripted'], 4, 0);
  deepEqual([slotTotal(two), stationProviders(two), idleProblem(two, 4)], [4, ['claude', 'scripted'], undefined]);
  equal(providerProblem(two, 'scripted', 4), 'the Runner slots are 4 claude, 4 scripted, not 4 scripted');
  match(hostText(two), /concurrent jobs 4 \(0 busy\) on claude, scripted, /);
  match(idleProblem(station(['scripted'], 4, 1), 4) ?? '', /^busy: 1 of 4 scripted$/);
});

test('an output without a shared count takes the sum of the providers, and a malformed one is named', () => {
  const old = parseHostStatus(JSON.stringify(HOST));
  deepEqual([old.nibfinHost?.shared, old.nibfinHost?.jobsAuto, slotTotal(old), stationProviders(old)], [undefined, undefined, 2, ['scripted']]);
  for (const [extra, field] of [[{ shared: { total: 1 } }, 'shared\\.busy'], [{ jobsAuto: 'yes' }, 'jobsAuto']] as const) {
    const s = clone(HOST);
    Object.assign(s.host.nibfinHost, extra);
    throws(() => parseHostStatus(JSON.stringify(s)), new RegExp(`host\\.nibfinHost\\.${field} is missing or not`));
  }
});

test("a held job of a deleted Issue is taken off the station's busy count too, a light stage's is not", async () => {
  const held = (id: string, issue: number, stage: string) => ({ id, repo: 'o/exec', issue, stage, provider: 'scripted', state: 'held', startedAt: '2026-12-01T10:00:00Z' });
  const gone = createGitHub(() => 't', async () => new Response('{}', { status: 410 }));
  const read = station(['claude', 'scripted'], 4, 1, [held('a', 1, 'shape'), held('b', 2, 'triage')]);
  const { status, deleted } = await withoutDeletedIssueJobs(gone, { execution: 'o/exec', peer: 'o/peer' }, read);
  deepEqual([deleted.length, status.nibfinHost?.shared], [2, { total: 4, busy: 0 }]);
});
