import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { GitHub } from '../../src/host/github.ts';
import { FIXTURES, fixtureTitle } from '../../scenarios/dashboard/checks.ts';
import { assertQuietSandboxes, ensureFixtures } from '../../scenarios/dashboard/github.ts';
import { testDataHome } from './kit.ts';
import { FakeNibfinHost, jobId } from './nibfin-host.ts';

interface FakeIssue {
  id: number;
  node_id: string;
  number: number;
  title: string;
  state: string;
  html_url: string;
  labels: { name: string }[];
  blockedBy: number[];
}

/** Just the GitHub calls the fixtures and the quiet check make, with every call recorded. */
function fakeGitHub(seed: Record<string, FakeIssue[]> = {}) {
  const repos = new Map<string, FakeIssue[]>(Object.entries(seed));
  const calls: string[] = [];
  let n = 100;
  const extra = { pulls: [] as { number: number }[], deleted: [] as number[] };
  const all = () => [...repos.values()].flat();
  const route = (method: string, path: string, body?: Record<string, unknown>): unknown => {
    if (path === '/user') return { login: 'owner' };
    const m = /^\/repos\/([^/]+\/[^/]+)\/(.*)$/.exec(path.split('?')[0] as string);
    if (!m) throw new Error(`no route ${path}`);
    const repo = m[1] as string;
    const rest = m[2] as string;
    const list = repos.get(repo) ?? (repos.set(repo, []), repos.get(repo) as FakeIssue[]);
    const q = new URLSearchParams(path.split('?')[1] ?? '');
    if (rest === 'issues' && method === 'GET')
      return list.filter((i) => q.get('state') === 'all' || i.state === q.get('state'));
    if (rest === 'issues' && method === 'POST') {
      const number = ++n;
      const issue = {
        id: number * 10,
        node_id: `I${number}`,
        number,
        title: String(body?.title),
        state: 'open',
        html_url: `https://github.com/${repo}/issues/${number}`,
        labels: (body?.labels as string[]).map((name) => ({ name })),
        blockedBy: [],
      };
      list.push(issue);
      return issue;
    }
    let x: RegExpExecArray | null;
    if ((x = /^issues\/(\d+)$/.exec(rest))) {
      const i = list.find((y) => y.number === Number(x?.[1])) as FakeIssue;
      if (method === 'PATCH') i.state = String(body?.state);
      return i;
    }
    if ((x = /^issues\/(\d+)\/dependencies\/blocked_by$/.exec(rest))) {
      const i = list.find((y) => y.number === Number(x?.[1])) as FakeIssue;
      if (method === 'POST') i.blockedBy.push(Number(body?.issue_id));
      return i.blockedBy.map((id) => all().find((y) => y.id === id));
    }
    if (rest === 'pulls') return extra.pulls;
    throw new Error(`no route ${method} ${path}`);
  };
  const gh: GitHub = {
    rest: async <T>(method: string, path: string, body?: unknown) => {
      calls.push(`${method} ${path}`);
      const number = Number(/\/issues\/(\d+)$/.exec(path)?.[1]);
      if (extra.deleted.includes(number)) return { status: 410, data: { message: 'This issue was deleted' } as T };
      return { status: 200, data: route(method, path, body as Record<string, unknown>) as T };
    },
    list: async <T>(path: string, key?: string) => {
      calls.push(`GET ${path}`);
      const data = route('GET', path) as Record<string, unknown> | unknown[];
      return (key ? (data as Record<string, unknown>)[key] : data) as T[];
    },
    graphql: async () => {
      throw new Error('no GraphQL');
    },
    listByLink: async () => {
      throw new Error('no listByLink');
    },
    download: async () => {
      throw new Error('no download');
    },
    downloadBytes: async () => {
      throw new Error('no download');
    },
  };
  return { gh, calls, repos, extra };
}

/** An idle nibfin-host with its Worker, as the quiet check reads them. */
function quietHost() {
  const nibfin = new FakeNibfinHost({ dataHome: testDataHome() }).install({ scripted: 2 });
  const logs: string[] = [];
  return {
    nibfin,
    logs,
    host: {
      log: (m: string) => void logs.push(m),
      exec: async (argv: string[]) => nibfin.respond(argv) ?? { code: 0, stdout: '', stderr: '' },
      ghNibfin: async (args: string[]) => nibfin.ghNibfin(args),
    },
  };
}

const sandboxes = { execution: 'o/exec', peer: 'o/peer' };

test('fixtures are created with labels and Assignee in the create call, and their Blocked by edges read back', async () => {
  const f = fakeGitHub();
  const got = await ensureFixtures(f.gh, sandboxes);
  const creates = f.calls.filter((c) => /^POST \/repos\/[^/]+\/[^/]+\/issues$/.test(c));
  equal(creates.length, FIXTURES.length);
  equal(
    f.calls.some((c) => /\/labels/.test(c)),
    false,
  );
  deepEqual(got.B.labels, ['scope', 'shaped', 'pause']);
  equal(got.C.state, 'closed');
  equal(got.P.repo, 'o/peer');
  const b = f.repos.get('o/exec')?.find((i) => i.title === fixtureTitle('B'));
  deepEqual(b?.blockedBy.sort(), [got.A.id, got.C.id, got.P.id].sort());

  const again = f.calls.length;
  await ensureFixtures(f.gh, sandboxes);
  equal(
    f.calls.slice(again).some((c) => c.startsWith('POST')),
    false,
    'a second call reuses every fixture by title',
  );
});

test('a found fixture with other Nibfin labels fails and is not re-labelled', async () => {
  const f = fakeGitHub({
    'o/exec': [
      {
        id: 1,
        node_id: 'I1',
        number: 1,
        title: fixtureTitle('A'),
        state: 'open',
        html_url: 'u',
        labels: [{ name: 'scope' }],
        blockedBy: [],
      },
    ],
  });
  await rejects(
    ensureFixtures(f.gh, sandboxes),
    /fixture A \(o\/exec#1\) has Nibfin labels \[scope\], expected \[pause, scope\]; it was not changed/,
  );
  equal(
    f.calls.some((c) => c.startsWith('POST') || c.startsWith('PATCH')),
    false,
  );
});

test('the quiet check reads only and names what is still active', async () => {
  const f = fakeGitHub({
    'o/exec': [
      {
        id: 1,
        node_id: 'I1',
        number: 1,
        title: 'other work',
        state: 'open',
        html_url: 'u',
        labels: [{ name: 'scope' }],
        blockedBy: [],
      },
    ],
    'o/peer': [
      {
        id: 2,
        node_id: 'I2',
        number: 2,
        title: 'held',
        state: 'open',
        html_url: 'u',
        labels: [{ name: 'scope' }, { name: 'pending' }],
        blockedBy: [],
      },
    ],
  });
  f.extra.pulls.push({ number: 9 });
  const { nibfin, host } = quietHost();
  nibfin.containers = [{ id: 'c'.repeat(64), repo: 'o/peer', issue: 3, job: jobId(3), stage: 'route', startedAt: 0 }];
  const err = await assertQuietSandboxes({ github: f.gh, sandboxes, host, jobsTimeoutMs: 0 }).catch((e: Error) => e.message);
  match(String(err), /^precondition: earlier work in the sandboxes is still active/);
  match(
    String(err),
    /Job container c{12} of o\/peer is running; o\/exec#1 is open with scope and neither pause nor pending; pull request #9 is open/,
  );
  equal(String(err).includes('o/peer#2'), false);
  equal(
    f.calls.every((c) => c.startsWith('GET ')),
    true,
  );

  // nibfin-host's own container runs all the time and is no Job container.
  await assertQuietSandboxes({ github: fakeGitHub().gh, sandboxes, host: quietHost().host, jobsTimeoutMs: 0 });
});

test('the quiet check names a job nibfin-host holds, a queued job and each source it could not read', async () => {
  const problems = async (change: (h: FakeNibfinHost) => void) => {
    const { nibfin, host } = quietHost();
    change(nibfin);
    const f = fakeGitHub();
    return assertQuietSandboxes({ github: f.gh, sandboxes, host, jobsTimeoutMs: 0 }).then(
      () => 'quiet',
      (e: Error) => e.message,
    );
  };
  match(
    await problems((h) => {
      h.jobs = [{ id: jobId(1), repo: 'o/exec', issue: 5, stage: 'shape', provider: 'scripted', state: 'held', code: 'AGENT_USAGE_LIMIT', startedAt: '2026-12-01T10:00:00Z' }];
    }),
    /nibfin-host has the shape of o\/exec#5 \(job [0-9a-f-]+, scripted, held with AGENT_USAGE_LIMIT,/,
  );
  match(await problems((h) => (h.queued = 1)), /the Worker of o counts 1 queued and 0 running job\(s\); status gives no job list/);
  match(
    await problems((h) => (h.error = { code: 'host_unreachable', message: 'no answer' })),
    /nibfin-host's jobs could not be read: it reports host_unreachable: no answer/,
  );
  match(await problems((h) => (h.owner = 'someone')), /the Worker's queue could not be read: status lists no Nibfin Worker of o/);
});

test('the quiet check does not count a held job of a deleted sandbox Issue, and still counts everything else', async () => {
  const held = { id: jobId(1), repo: 'o/peer', issue: 5, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: '2026-12-01T10:00:00Z' };
  const check = async (deleted: number[], change: (h: FakeNibfinHost) => void = () => {}) => {
    const { nibfin, host, logs } = quietHost();
    nibfin.jobs = [held];
    change(nibfin);
    const f = fakeGitHub();
    f.extra.deleted = deleted;
    const said = await assertQuietSandboxes({ github: f.gh, sandboxes, host, jobsTimeoutMs: 0 }).then(() => 'quiet', (e: Error) => e.message);
    return { said, logs, calls: f.calls };
  };
  const leftover = await check([5]);
  equal(leftover.said, 'quiet');
  equal(leftover.logs.length, 1);
  match(leftover.logs[0] ?? '', /^not counted, .*410 .*: shape of o\/peer#5 \(job /);

  const unconfirmed = await check([]);
  match(unconfirmed.said, /nibfin-host has the shape of o\/peer#5 \(job [^)]*\), its Issue is not confirmed as deleted: GitHub GET \/repos\/o\/peer\/issues\/5 returned 200/);
  deepEqual(unconfirmed.logs, []);

  match((await check([5], (h) => (h.queued = 1))).said, /still active.*: the Worker of o counts 1 queued and 0 running job\(s\); status gives no job list \(no jobs field\)$/);
  const running = await check([5], (h) => (h.jobs = [{ ...held, state: 'running', code: undefined }]));
  match(running.said, /nibfin-host has the shape of o\/peer#5 \(job [^)]*, running, [^)]*\)$/);
  // An incomplete job list is judged as unread, whatever the Issues of its jobs are.
  const unread = await check([5], (h) => (h.error = { code: 'podman_failed', message: '1 job left out' }));
  match(unread.said, /nibfin-host's jobs could not be read: it reports podman_failed: 1 job left out$/);
  equal(unread.calls.includes('GET /repos/o/peer/issues/5'), false);
});

test('the quiet check returns the work it left out, the held jobs known then and the time of its read', async () => {
  const held = { id: jobId(1), repo: 'o/peer', issue: 5, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: '2026-12-01T10:00:00Z' };
  const offline = { repo: 'o/exec', issue: 3, stage: 'shape', state: 'running', host: 'gone', online: false, waiting: 'HOST_OFFLINE' };
  const run = async (change: (h: FakeNibfinHost) => void) => {
    const { nibfin, host } = quietHost();
    change(nibfin);
    const f = fakeGitHub();
    f.extra.deleted = [5];
    const before = Date.now();
    return { watch: await assertQuietSandboxes({ github: f.gh, sandboxes, host, jobsTimeoutMs: 0 }), before };
  };
  const got = await run((h) => {
    h.jobs = [held];
    h.workerJobs = () => [offline];
    h.running = 1;
  });
  equal(got.watch.owner, 'o');
  deepEqual(
    got.watch.jobs.map((l) => [l.job.repo, l.job.issue, l.why]),
    [['o/exec', 3, 'offline']],
  );
  deepEqual(got.watch.held.map((j) => j.id), [jobId(1)]);
  equal(got.watch.since >= got.before - 60_000 && got.watch.since <= Date.now() - 60_000, true);

  // Nothing left out: an empty watch, so nothing is read afterwards.
  deepEqual((await run(() => {})).watch.jobs, []);
});
