// The collaborator scenarios over both accounts' nibfin-hosts, a GitHub that knows who writes, and a
// simulated Nibfin Worker of the collaborator.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { validateRegistry } from '../src/coverage.ts';
import { PEER_USER, STAGING_WORKER_URL } from '../src/host/config.ts';
import { createGitHub } from '../src/host/github.ts';
import { createServices } from '../src/host/services.ts';
import { collaboratorStep, createProvisioning } from '../src/provisioning.ts';
import type { PeerFacts, PeerHandle } from '../src/host/peer.ts';
import type { RunContext, ScenarioOutcome } from '../src/types.ts';
import { collaboratorScenarios } from '../scenarios/collaborator/index.ts';
import { shapeContainer } from '../scenarios/collaborator/issue.ts';
import { restoreLabel, settingsChanges } from '../scenarios/collaborator/register.ts';
import type { Settings } from '../scenarios/collaborator/register.ts';
import { installSlugs, ownerInstallation } from '../scenarios/collaborator/support.ts';
import { Check } from '../scenarios/lib/check.ts';
import { QUIET_MS, judgeWithdrawnInit } from '../scenarios/collaborator/withdraw.ts';
import { approveApp, withdrawApp } from '../scenarios/lib/installation.ts';
import { readFinishedJobs, readIssueJobs } from '../scenarios/lib/issue-jobs.ts';
import type { Kit } from '../scenarios/lib/kit.ts';
import { fakeExec } from './host/fakes.ts';
import { context } from './scenarios/fake.ts';
import { EXEC, PEER, fakeStream, setup, testDataHome } from './scenarios/kit.ts';
import { FakeNibfinHost, eventLine, jobId } from './scenarios/nibfin-host.ts';
import type { FakeContainer } from './scenarios/nibfin-host.ts';

/** The collaborator's login in these tests. */
const LOGIN = 'june-shoal';
const ID = 2;
const WORKER = STAGING_WORKER_URL;
const SLUG = 'nibfin-staging';
const BOT = `${SLUG}[bot]`;
const LINK = `https://github.com/apps/${SLUG}/installations/new`;
const HOME = `/home/${PEER_USER}`;
const MAIN = 'c'.repeat(40);
const INSTALLATION = 77;
const REPO_ID = 501;
const REQUEST = { name: 'request', color: 'ededed', description: 'a request' };

interface Issue {
  number: number;
  state: string;
  labels: string[];
  assignees: string[];
  comments: { body: string; user: { login: string } }[];
}
type Answer = { status: number; data?: unknown };

interface Options {
  /** Whether the Owner's status prints the installation id. */
  installation?: boolean;
  /** Without it the Worker asks for consent first (Proposal R4.26). */
  noConsent?: boolean;
}

/**
 * Puts the Owner's host on the staging Worker, where `register` expects every account's host. The
 * `issue` scenario still requires the two accounts' Workers to differ, so its tests leave it elsewhere.
 */
function ownerOnStaging(w: World): World {
  w.nibfin.worker = WORKER;
  w.nibfin.install({ scripted: 4 });
  return w;
}

/** One shared machine and GitHub. A test changes what the product does through the fields. */
function world(options: Options = {}) {
  const s = setup({ runners: 4 });
  const main = s.repo(PEER);
  main.branches.set('main', MAIN);
  main.commits.set(MAIN, { tree: 'base-tree', parents: [] });
  s.nibfin.repos = [EXEC, PEER];
  const dataHome = testDataHome();
  const mine = new FakeNibfinHost({ dataHome, userId: ID, profile: 'e2e', owner: LOGIN, worker: WORKER }).install({ scripted: 1 });
  mine.repos = [PEER];
  const events = fakeStream();

  const w = {
    ...s,
    mine,
    labels: [{ ...REQUEST }, { name: 'scope', color: '111111', description: null as string | null }],
    issues: [] as Issue[],
    installed: true,
    /** The author of the product's comments. */
    author: BOT,
    /** Every write as "<account> METHOD path". */
    writes: [] as string[],
    /** Answers a GitHub call before the world does. */
    intercept: (() => undefined) as (as: string, call: string) => Answer | undefined,
    /** What the collaborator's `gh nibfin init` does and prints. */
    init: (): { code: number; stdout: string; stderr: string } =>
      w.installed
        ? { code: 0, stdout: 'registered\n', stderr: '' }
        : { code: 1, stdout: '', stderr: `app_not_installed: the Nibfin App is not installed on ${PEER}; ask an admin of ${PEER} to install it: ${LINK}\n` },
    /** The volume and where it lies, as the Job container's mount shows it. */
    mount: { Type: 'volume', Name: 'nibfin-home-scripted', Source: `${HOME}/.local/share/containers/storage/volumes/nibfin-home-scripted/_data`, Destination: '/nibfin/home' },
    commit: MAIN,
    log: 'shaped\n',
    /** Runs when the Worker gets an event of the Issue while the App is installed. */
    onEvent: (() => {}) as (i: Issue) => void,
    /** Runs when the collaborator removed `pause`. */
    onConsent: (() => {}) as (i: Issue) => void,
    /** Steps of the product, one for each time the harness sleeps. */
    later: [] as (() => void)[],
    deferred: [] as (() => Promise<unknown>)[],
    facts: {
      login: LOGIN,
      id: ID,
      home: HOME,
      commands: [
        { args: ['init', '-R', PEER, '--yes'], code: 0, stdout: 'registered', stderr: '' },
      ],
    } as PeerFacts,
    onSleep: (): void => {},
  };

  let jobs = 0;
  const run = (i: Issue, stage: string, host: FakeNibfinHost = mine): FakeContainer => {
    const n = ++jobs;
    const x: FakeContainer = { id: `${n}`.padStart(64, 'a'), repo: PEER, issue: i.number, job: jobId(n), stage, startedAt: s.kit.now() + n, ...(stage === 'route' ? {} : { provider: 'scripted' }) };
    host.containers.push(x);
    host.logs.set(x.job, w.log);
    (host === mine ? events : s.events).emitFor(PEER, eventLine('start', x));
    return x;
  };
  const end = (x: FakeContainer, result = 'success', host: FakeNibfinHost = mine) => {
    x.endedAt = x.startedAt + 1000;
    x.exitCode = 0;
    const iso = (ms: number) => new Date(ms).toISOString();
    host.records.push({ repo: PEER, issue: x.issue, stage: x.stage, host: host.name, startedAt: iso(x.startedAt), endedAt: iso(x.endedAt), result });
    (host === mine ? events : s.events).emitFor(PEER, eventLine('died', x));
  };
  const comment = (i: Issue, marker: string, login = w.author) => i.comments.push({ body: `<!-- nibfin:${marker} -->\ntext`, user: { login } });
  const shape = (i: Issue) => {
    const x = run(i, 'shape');
    w.later.push(() => {
      comment(i, 'shape');
      i.labels.push('shaped');
      end(x);
    });
  };
  w.onEvent = (i) => {
    if (options.noConsent) return void w.later.push(() => shape(i));
    w.later.push(() => {
      const x = run(i, 'shape');
      comment(i, 'consent');
      i.labels.push('pause');
      end(x);
    });
  };
  w.onConsent = shape;

  const route = (as: string, method: string, path: string, body: Record<string, unknown> | undefined): Answer | undefined => {
    const call = `${method} ${path}`;
    if (path === '/user' && as === LOGIN) return { status: 200, data: { login: LOGIN, id: ID } };
    if (call === `GET /repos/${PEER}`) return { status: 200, data: { id: REPO_ID, ...main.settings } };
    if (path === `/user/installations/${INSTALLATION}/repositories/${REPO_ID}`) {
      const want = method === 'PUT';
      if (w.installed === want) return { status: 304 };
      w.installed = want;
      return { status: 204 };
    }
    if (call === `GET /repos/${PEER}/branches`) return { status: 200, data: [...main.branches].map(([name, sha]) => ({ name, commit: { sha } })) };
    const r = new RegExp(`^/repos/${PEER}/(.*)$`).exec(path)?.[1] ?? '';
    if (r === 'labels') {
      if (method === 'POST') w.labels.push(body as never);
      return { status: method === 'POST' ? 201 : 200, data: w.labels };
    }
    if (r.startsWith('labels/') && method === 'DELETE') {
      w.labels = w.labels.filter((l) => l.name !== r.slice('labels/'.length));
      return { status: 204 };
    }
    if (r === 'issues' && method === 'POST') {
      const i: Issue = { number: 10 + w.issues.length, state: 'open', labels: [...(body?.labels as string[])], assignees: body?.assignees as string[], comments: [] };
      w.issues.push(i);
      if (w.installed) w.onEvent(i);
      return { status: 201, data: { number: i.number } };
    }
    const shown = (i: Issue) => ({ number: i.number, state: i.state, labels: i.labels.map((name) => ({ name })), assignees: i.assignees.map((login) => ({ login })) });
    if (r === 'issues') return { status: 200, data: w.issues.filter((i) => i.state === 'open').map(shown) };
    const m = /^issues\/(\d+)(?:\/(labels|comments)(?:\/(.+))?)?$/.exec(r);
    const i = w.issues.find((x) => x.number === Number(m?.[1]));
    if (!m || !i) return undefined;
    if (m[2] === 'comments') return { status: 200, data: i.comments };
    if (m[2] === 'labels') {
      if (method === 'POST') {
        for (const l of body?.labels as string[]) if (!i.labels.includes(l)) i.labels.push(l);
        if ((body?.labels as string[]).includes('scope') && w.installed) w.onEvent(i);
      }
      if (method === 'DELETE') {
        i.labels = i.labels.filter((l) => l !== m[3]);
        if (m[3] === 'pause' && as === LOGIN) w.onConsent(i);
      }
      return { status: 200, data: i.labels.map((name) => ({ name })) };
    }
    if (method === 'PATCH') i.state = String(body?.state);
    return { status: 200, data: shown(i) };
  };
  const githubOf = (as: string) =>
    createGitHub(
      () => 'tok',
      async (input, init) => {
        const { pathname: path, searchParams } = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method !== 'GET') w.writes.push(`${as} ${method} ${path}`);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        const a = w.intercept(as, `${method} ${path}`) ?? route(as, method, path, body);
        if (!a) return s.fake.fetch(input, init);
        const data = Array.isArray(a.data) && Number(searchParams.get('page') ?? '1') > 1 ? [] : a.data;
        return new Response(a.status === 204 || a.status === 304 ? null : JSON.stringify(data ?? {}), { status: a.status });
      },
    );

  const machine = (host: FakeNibfinHost, emit: ReturnType<typeof fakeStream>) => (argv: string[]) => {
    const line = argv.join(' ');
    if (line === `systemctl --user is-active ${host.unit}`) return { stdout: `${host.service}\n`, code: host.service === 'active' ? 0 : 3 };
    if (line.startsWith('podman container inspect ')) return { stdout: JSON.stringify([{ Mounts: [w.mount], Config: { Labels: { 'io.github.taco3064.nibfin.provider': 'scripted' } } }]) };
    if (line.startsWith('podman exec ') && line.endsWith('rev-parse HEAD')) return { stdout: `${w.commit}\n` };
    if (line.startsWith('podman stop ')) {
      const x = host.containers.find((y) => y.id === argv[2]);
      if (x) {
        x.endedAt = x.startedAt + 1;
        emit.emitFor(PEER, eventLine('died', x));
      }
      return {};
    }
    return host === mine && argv[2] === 'init' ? w.init() : host.respond(argv);
  };
  if (options.installation !== false) s.nibfin.installation = INSTALLATION;
  const owner = fakeExec(machine(s.nibfin, s.events));
  const peerSide = fakeExec(machine(mine, events));
  const kit: Kit = {
    ...s.kit,
    github: githubOf('owner'),
    exec: owner.exec,
    ghNibfin: (args) => owner.exec(['gh', 'nibfin', ...args]),
    sleep: async (ms) => {
      await s.kit.sleep(ms);
      w.later.shift()?.();
      w.onSleep();
    },
  };
  const peerGithub = githubOf(LOGIN);
  const asPeer = { exec: peerSide.exec, ghNibfin: (args: string[]) => peerSide.exec(['gh', 'nibfin', ...args]) };
  const peer: PeerHandle = {
    login: LOGIN,
    id: ID,
    home: HOME,
    dir: `${HOME}/sandbox`,
    ghNibfin: asPeer.ghNibfin,
    github: peerGithub,
    runnerHost: (r) => ({ ...asPeer, env: { XDG_DATA_HOME: dataHome }, github: peerGithub, sandbox: { execution: PEER, peer: PEER }, platform: 'linux', profile: 'e2e', facts: () => undefined, log: r.log, now: r.now, sleep: r.sleep, signal: r.signal }),
    kit: (k) => ({ ...k, ...asPeer, stream: events.stream }),
  };
  const ctx: RunContext = context(kit.github, {
    facts: (step) => (step === 'collaborator' ? (w.facts as Record<string, unknown>) : undefined),
    peer: () => peer,
    ownerLogin: async () => 'o',
    ownerId: async () => 1,
    defer: (fn) => void w.deferred.push(fn),
  });
  return Object.assign(w, {
    run,
    end,
    comment,
    kit,
    peerCalls: peerSide.calls,
    peerKit: peer.kit(kit),
    scenario: (name: string): Promise<ScenarioOutcome> => {
      const found = collaboratorScenarios(() => kit).find((x) => x.id === `collaborator-${name}`);
      if (!found) throw new Error(`no scenario ${name}`);
      return found.run(ctx);
    },
    /** What the runner does after the scenario. */
    cleanups: async () => {
      for (const fn of w.deferred.reverse()) await fn();
    },
  });
}
type World = ReturnType<typeof world>;

const passes = async (w: World, name: string) => {
  const out = await w.scenario(name);
  equal(out.status, 'passed', out.reason);
  return out.reason;
};
/** Runs the scenario, which must fail, and returns its reason. */
const fails = async (w: World, name: string) => {
  const out = await w.scenario(name);
  equal(out.status, 'failed', out.reason);
  return out.reason;
};
/** The collaborator flow is verified on the private sandbox only, so the public one is never written. */
const leftAlone = (w: World) => deepEqual([...w.writes, ...w.fake.writes].filter((x) => new RegExp(`/repos/${EXEC}(/|$)`).test(x)), []);
const ended = (w: World) => {
  leftAlone(w);
  equal(w.issues.every((i) => i.state === 'closed'), true, 'every Issue is closed');
  equal(w.installed, true, 'the App is installed');
  equal(w.labels.some((l) => l.name === 'request'), true, 'the label is there');
};

test('the scenarios keep their ids, and with their step form a valid registry by themselves', () => {
  const list = collaboratorScenarios(() => world().kit);
  const ids = ['collaborator-register', 'collaborator-issue', 'collaborator-withdraw', 'collaborator-remove'];
  deepEqual(list.map((s) => s.id), ids);
  deepEqual(list.map((s) => s.order?.after), ids.map((_, i) => ids.slice(0, i)));
  const host = createServices('/none', () => {}, {});
  deepEqual(validateRegistry(list, [...createProvisioning(host), collaboratorStep(host)]), []);
});

test('install links are read once for each App, and no other link of an App counts', () => {
  deepEqual(installSlugs(`a ${LINK} b ${LINK}.\nhttps://github.com/apps/x/installations/newer https://github.com/apps/y`), [SLUG]);
});

test('register: an init that only registers passes, the label is put back as it was, and the fallback then writes nothing', async () => {
  const w = ownerOnStaging(world());
  await passes(w, 'register');
  deepEqual(w.labels.find((l) => l.name === 'request'), REQUEST);
  const writes = [`owner DELETE /repos/${PEER}/labels/request`, `owner POST /repos/${PEER}/labels`];
  deepEqual(w.writes, writes);
  await w.cleanups();
  deepEqual(w.writes, writes);
  ended(w);
});

test('register: what an init without admin must not do, or must do and did not, fails R5.87 and the label is still restored', async () => {
  const cases: [string, (w: World) => void, RegExp][] = [
    ['recreated label', (w) => w.labels.push({ ...REQUEST, color: '000000' }), /R5\.87: gh nibfin init --yes as june-shoal added the label request \{"color":"000000"/],
    ['setting', (w) => Object.assign(w.repo(PEER).settings, { allow_squash_merge: false }), /R5\.87: .*changed allow_squash_merge from true to false/],
    ['variable', (w) => w.repo(PEER).variables.push('NEW'), /R5\.87: .*added the variable NEW/],
    ['pull request', (w) => w.repo(PEER).pulls.push({ number: 9, state: 'open', head: { sha: 'x', ref: 'nibfin/init' } }), /R5\.87: .*opened pull request #9/],
  ];
  for (const [what, effect, want] of cases) {
    const w = ownerOnStaging(world());
    const init = w.init;
    w.init = () => {
      effect(w);
      return init();
    };
    match(await fails(w, 'register'), want, what);
    ended(w);
  }
  const silent = ownerOnStaging(world());
  silent.init = () => ({ code: 0, stdout: 'registered', stderr: '' });
  await passes(silent, 'register');
  const refused = ownerOnStaging(world());
  refused.init = () => ({ code: 1, stdout: '', stderr: 'worker_missing: no record' });
  match(await fails(refused, 'register'), /R5\.87: gh nibfin init --yes as june-shoal exited 1: stderr: worker_missing: no record/);
  const other = ownerOnStaging(world());
  (other.facts.commands ?? [])[0] = { args: ['init', '-R', PEER, '--yes'], code: 1, stdout: '', stderr: 'worker_missing: no record' };
  match(await fails(other, 'register'), /R5\.87: gh nibfin init -R o\/peer --yes as june-shoal in the collaborator step exited 1: stderr: worker_missing/);
});

test('register: another Worker and an unregistered sandbox fail R5.57 and R5.75', async () => {
  const gone = ownerOnStaging(world());
  gone.mine.repos = [EXEC];
  match(await fails(gone, 'register'), /R5\.57: gh nibfin status -R o\/peer --json, run as the collaborator, reports it as not registered/);
  const unread = ownerOnStaging(world());
  unread.mine.repoStatus = () => ({ registeredError: { code: 'worker_unreachable', message: 'no answer' } });
  match(await fails(unread, 'register'), /R5\.57: .*could not tell whether it is registered: worker_unreachable: no answer/);
});

test('register: a host on the wrong Worker, a stopped one and a changed Owner host fail R5.75', async () => {
  const wrong = ownerOnStaging(world());
  wrong.mine.install({ scripted: 1 }, { worker: 'https://nibfin-1.test.workers.dev' }).worker = 'https://nibfin-1.test.workers.dev';
  match(await fails(wrong, 'register'), /R5\.75: the nibfin-host of june-shoal .*registered with the Worker https:\/\/nibfin-1\.test\.workers\.dev, not with the staging Worker/);
  const down = ownerOnStaging(world());
  down.mine.service = 'failed';
  match(await fails(down, 'register'), /R5\.75: .*is-active nibfin-host-2-e2e\.service says failed; its service is failed/);
  const changed = ownerOnStaging(world());
  const init = changed.init;
  changed.init = () => {
    changed.nibfin.install({ scripted: 3 });
    return init();
  };
  match(await fails(changed, 'register'), /R5\.75: the Owner's nibfin-host changed during the collaborator's init, .*slots was scripted 4 and is scripted 3/);
});

test('register: a failed restore fails the scenario with its cause, beside the problems found before it', async () => {
  const refuse = (w: World) => (w.intercept = (_, call) => (call === `POST /repos/${PEER}/labels` ? { status: 502, data: { message: 'bad gateway' } } : undefined));
  const clean = ownerOnStaging(world());
  refuse(clean);
  equal(await fails(clean, 'register'), `run state: restoring the label request of ${PEER} failed: GitHub POST /repos/${PEER}/labels returned 502: bad gateway`);
  // The fallback creates what the scenario could not.
  clean.intercept = () => undefined;
  await clean.cleanups();
  ended(clean);

  const lost = ownerOnStaging(world());
  lost.intercept = (_, call) => (call === `POST /repos/${PEER}/labels` ? { status: 201, data: {} } : undefined);
  equal(await fails(lost, 'register'), `run state: restoring the label request of ${PEER} failed: ${PEER}: the label request reads back missing after it was created again`);

  const both = ownerOnStaging(world());
  refuse(both);
  both.init = () => ({ code: 1, stdout: '', stderr: 'worker_missing' });
  match(await fails(both, 'register'), /^R5\.87: .*exited 1.*; run state: restoring the label request .*502/);
});

test('register: without the label at the start nothing is written; restoreLabel creates a missing one after an abort', async () => {
  const w = world();
  w.labels = [];
  match(await fails(w, 'register'), /^precondition not reached: o\/peer has no label request/);
  deepEqual(w.writes, []);
  await restoreLabel(w.kit.github, PEER, { ...REQUEST, description: null });
  deepEqual(w.labels, [{ ...REQUEST, description: '' }]);
});

test('settingsChanges names rulesets and protection, and of Secrets only the name', () => {
  const base: Settings = { repository: {}, labels: [], rulesets: [{ id: 1, name: 'main', enforcement: 'active' }], protection: undefined, actions: { secrets: [], variables: new Map() } };
  deepEqual(settingsChanges(base, structuredClone(base)), []);
  const after: Settings = { ...base, rulesets: [{ id: 1, name: 'main', enforcement: 'disabled' }, { id: 2, name: 'x' }], protection: { a: 1 }, actions: { secrets: ['S'], variables: new Map() } };
  deepEqual(settingsChanges(base, after).map((x) => x.split(' {')[0]), ['added the ruleset x (id 2)', 'changed the ruleset main (id 1) from', 'changed the branch protection of main from nothing to', 'added the Secret S']);
});

test("issue: the collaborator gives consent, its Worker shapes the Issue, and the Owner's side shows nothing of it", async () => {
  const w = world();
  // A light stage of the Owner's own Worker, for an event that names no Assignee.
  const onConsent = w.onConsent;
  w.onConsent = (i) => {
    w.end(w.run(i, 'route', w.nibfin), 'success', w.nibfin);
    onConsent(i);
  };
  await passes(w, 'issue');
  ended(w);
  const [i] = w.issues;
  deepEqual(i?.assignees, [LOGIN]);
  equal(w.writes.filter((x) => x.startsWith(LOGIN)).join(), `${LOGIN} DELETE /repos/${PEER}/issues/10/labels/pause`);
  equal(i?.labels.includes('pause'), true, 'no later stage follows');
  const writes = w.writes.length;
  await w.cleanups();
  equal(w.writes.length, writes, 'the fallback has nothing left to do');
});

test('issue: an Issue without a consent job passes too, and an installation left without the sandbox is repaired first', async () => {
  const w = world({ noConsent: true });
  w.installed = false;
  await passes(w, 'issue');
  equal(w.writes.some((x) => x.startsWith(LOGIN)), false);
  ended(w);
});

test('issue: the consent container is never taken for the Shape', async () => {
  const history = [
    { container: 'late', stage: 'shape', startedAt: 9 },
    { container: 'consent', stage: 'shape', startedAt: 1 },
    { container: 'route', stage: 'route', startedAt: 20 },
  ];
  equal(shapeContainer(history, new Set(['consent']))?.container, 'late');
  equal(shapeContainer(history.slice(1), new Set(['consent'])), undefined);

  // The Shape runs on the Owner's host instead; the collaborator's Podman has only the consent job.
  const w = world();
  w.onConsent = (i) => {
    const x = w.run(i, 'shape', w.nibfin);
    w.later.push(() => {
      w.comment(i, 'shape', 'nibfin-owner[bot]');
      i.labels.push('shaped');
      w.end(x, 'success', w.nibfin);
    });
  };
  const reason = await fails(w, 'issue');
  match(reason, /R5\.58: no Shape container of o\/peer#10 ran in the Podman of e2epeer, besides a consent job/);
  match(reason, /R5\.58: the Owner's Podman ran shape container /);
  match(reason, /R5\.57, R5\.59: Nibfin comments on o\/peer#10 must be by nibfin-staging\[bot\], but there are shape by nibfin-owner\[bot\]/);
  ended(w);
});

test('issue: the Owner may read the records, its host must hold no agent job of the Issue, and the Worker is the shared one', async () => {
  const reads = world();
  reads.onSleep = () => {
    reads.nibfin.jobs = [{ id: jobId(2), repo: PEER, issue: 99, stage: 'route', state: 'running', startedAt: '2026-12-01T00:00:00Z' }];
    reads.nibfin.records.push({ repo: PEER, issue: 10, stage: 'shape', host: 'desk', startedAt: '2026-12-01T00:00:00Z', endedAt: '2026-12-01T00:00:01Z', result: 'success' });
  };
  await passes(reads, 'issue');

  const held = world();
  held.onSleep = () => {
    held.nibfin.jobs = [{ id: jobId(2), repo: PEER, issue: 10, stage: 'shape', state: 'running', startedAt: '2026-12-01T00:00:00Z' }];
  };
  match(await fails(held, 'issue'), /R5\.58: the Owner's nibfin-host has the shape job .* \(running\) of o\/peer#10, whose first Assignee is the collaborator/);

  const wrong = world();
  wrong.mine.worker = 'https://nibfin-1.test.workers.dev';
  match(await fails(wrong, 'issue'), /R5\.59: the collaborator's nibfin-host uses the Worker https:\/\/nibfin-1\.test\.workers\.dev, expected the staging Worker/);

  const own = world();
  own.mine.statusError = { code: 'worker_unreachable', message: 'no answer' };
  match(await fails(own, 'issue'), /R5\.58: as june-shoal \(e2epeer\): the job records of the Nibfin Worker https:\/\/nibfin-worker-staging.* could not be read: worker_unreachable/);
});

test('issue: a failed Shape record, a secret in the log, another volume and another commit are each named', async () => {
  const w = world();
  w.log = 'x sandbox-token-value x';
  w.mount.Source = '/home/runner/.local/share/containers/storage/volumes/nibfin-home-scripted/_data';
  w.commit = 'd'.repeat(40);
  w.onConsent = (i) => {
    const x = w.run(i, 'shape');
    w.later.push(() => {
      i.labels.push('shaped');
      w.end(x, 'AGENT_RUN_FAILED');
    });
  };
  const reason = await fails(w, 'issue');
  match(reason, /R5\.58, R5\.60: the Worker must have a shape record .*AGENT_RUN_FAILED/);
  match(reason, new RegExp(`R5\\.59: a secret value of the harness is in the output of the host log of job ${jobId(2)} \\(value not shown\\)`));
  match(reason, /R5\.62: the Shape container .* \(below \/home\/e2epeer\) at \/nibfin\/home, but has nibfin-home-scripted from \/home\/runner/);
  match(reason, /R5\.62: the Shape of o\/peer#10 worked on d{40}, expected main of the sandbox, c{40}/);
  equal(reason.includes('sandbox-token-value'), false);
});

test('issue: pending, a closed Issue and a held job end the wait at once and name that state', async () => {
  const cases: [string, (w: World, i: Issue) => void, RegExp][] = [
    ['pending', (_, i) => i.labels.push('pending'), /R5\.58: o\/peer#10 has pending while waiting for the Shape .*labels \[scope, pending\]; latest comment: /],
    ['closed', (_, i) => (i.state = 'closed'), /R5\.58: o\/peer#10 is closed while waiting for the Shape/],
    [
      'held',
      (w, i) => w.mine.jobs.push({ id: jobId(9), repo: PEER, issue: i.number, stage: 'shape', state: 'held', code: 'JOB_TOKEN_REFUSED', startedAt: '2026-12-01T00:00:00Z' }),
      /R5\.58: the collaborator's nibfin-host holds the shape job .* of o\/peer#10 with JOB_TOKEN_REFUSED/,
    ],
  ];
  for (const [what, effect, want] of cases) {
    const w = world();
    w.onConsent = (i) => effect(w, i);
    const from = w.kit.now();
    match(await fails(w, 'issue'), want, what);
    equal(w.kit.now() - from < 60_000, true, what);
    ended(w);
  }
});

test('issue: an Issue that is not picked up names the host last read and why the installation could not be repaired', async () => {
  const w = world();
  w.onEvent = () => {};
  w.intercept = (_, call) => (call.startsWith('PUT /user/installations/') ? { status: 403, data: { message: 'Resource not accessible' } } : undefined);
  const reason = await fails(w, 'issue');
  match(reason, /R5\.58: timed out after 1200 s waiting for the collaborator's Worker to ask for consent .*nibfin-host desk-1a2b3c4d: service active/);
  match(reason, /note: the App may not be installed on o\/peer: .*returned 403: Resource not accessible; next step: give E2E_OWNER_TOKEN/);
});

test('issue: a failed clean-up at the end fails the scenario, and a slot not on scripted stops it before an Issue', async () => {
  const w = world();
  w.intercept = (_, call) => (call === `PATCH /repos/${PEER}/issues/10` ? { status: 500, data: { message: 'broken' } } : undefined);
  match(await fails(w, 'issue'), /^run state: closing the fixture Issue of o\/peer and ending its containers failed: as june-shoal \(e2epeer\): GitHub PATCH .* returned 500: broken$/);

  const claude = world();
  claude.mine.install({ claude: 1 });
  match(await fails(claude, 'issue'), /^precondition not reached: as june-shoal \(e2epeer\): run state: the Runner slots are 1 claude, not 1 scripted/);
  deepEqual(claude.issues, []);
});

test('installation: the calls, an unchanged installation, a malformed id and each refusal with its next step', async () => {
  const w = world();
  await withdrawApp(w.kit.github, INSTALLATION, PEER);
  await withdrawApp(w.kit.github, INSTALLATION, PEER);
  equal(w.installed, false);
  await approveApp(w.kit.github, INSTALLATION, PEER);
  equal(w.installed, true);
  const call = `/user/installations/${INSTALLATION}/repositories/${REPO_ID}`;
  deepEqual(w.writes, [`owner DELETE ${call}`, `owner DELETE ${call}`, `owner PUT ${call}`]);
  for (const [status, next] of [[403, 'give E2E_OWNER_TOKEN'], [404, "check that the installation id read from the Owner's gh nibfin status"], [422, "set the staging App's installation on the test owner's account to 'Only select"]] as const) {
    w.intercept = (_, c) => (c.includes('/installations/') ? { status, data: { message: 'why' } } : undefined);
    await rejects(withdrawApp(w.kit.github, INSTALLATION, PEER), (e: Error) => e.message.includes(`DELETE ${call} returned ${status}: why; next step: ${next}`));
  }
});

test("the Owner's installation is read from its status, and an absent one is no id", async () => {
  const w = world();
  equal(await ownerInstallation(w.kit, 'o'), INSTALLATION);
  const none = world({ installation: false });
  await rejects(ownerInstallation(none.kit, 'o'), /without an installation id/);
  await rejects(ownerInstallation(w.kit, 'someone'), /lists no Nibfin Worker of someone/);
});

test('withdraw: without an installation id in the Owner status, nothing is written', async () => {
  const w = world({ installation: false });
  match(await fails(w, 'withdraw'), /^precondition not reached: .*without an installation id/);
  deepEqual(w.writes, []);
});

test('withdraw: five silent minutes and then the pick-up of the same Issue pass, and everything is put back', async () => {
  const w = world();
  let silent = 0;
  w.onSleep = () => void (w.installed || (silent = w.kit.now()));
  await passes(w, 'withdraw');
  equal(silent >= QUIET_MS, true);
  equal(w.issues.length, 1);
  ended(w);
  const writes = w.writes.length;
  await w.cleanups();
  equal(w.writes.length, writes);
});

test('withdraw: a comment or a label fails R5.59 and R5.61, a job alone fails R5.61 only', async () => {
  const during = async (effect: (w: World, i: Issue) => void) => {
    const w = world();
    let done = false;
    w.onSleep = () => {
      const [i] = w.issues;
      if (w.installed || done || !i) return;
      done = true;
      effect(w, i);
    };
    const reason = await fails(w, 'withdraw');
    ended(w);
    return reason;
  };
  match(await during((w, i) => w.comment(i, 'consent')), /^R5\.59, R5\.61: while the staging App was not installed on the sandbox, o\/peer#10 got a comment by nibfin-staging\[bot\]: <!-- nibfin:consent -->\ntext$/);
  match(await during((_, i) => i.labels.push('pause')), /^R5\.59, R5\.61: .* got the label pause$/);
  const job = await during((w, i) => w.end(w.run(i, 'shape'), 'JOB_TOKEN_REFUSED'));
  match(job, /^R5\.61: .* still ran on the collaborator's host: shape job .*JOB_TOKEN_REFUSED.*; the shape container /);
  equal(job.includes('R5.59'), false);
});

test('withdraw: an Issue that stays silent after the App is back proves nothing, and is no pass for either rule', async () => {
  const w = world();
  w.onEvent = () => {};
  match(await fails(w, 'withdraw'), /^run state: o\/peer#10 was not picked up after the App was installed again either, so the silence before proves nothing for R5\.59 and R5\.61: timed out/);
  ended(w);
});

test('withdraw: a source that cannot be read fails with the account and the error, and the App is installed again', async () => {
  const w = world();
  w.onSleep = () => {
    if (!w.installed) w.mine.statusError = { code: 'worker_unreachable', message: 'no answer' };
  };
  match(await fails(w, 'withdraw'), /^run state: as june-shoal \(e2epeer\): the job records .* could not be read: worker_unreachable: no answer$/);
  ended(w);
});

test('withdraw: what was seen before or beside a failed read, a closed Issue or an abort is still judged and quoted', async () => {
  /** Runs one step in each sleep of the quiet time, so before the next round of reads. */
  const during = async (...steps: ((w: World, i: Issue) => void)[]) => {
    const w = world();
    w.onSleep = () => {
      const [i] = w.issues;
      if (!w.installed && i) steps.shift()?.(w, i);
    };
    const reason = await fails(w, 'withdraw');
    equal(steps.length, 0);
    await w.cleanups();
    ended(w);
    return reason;
  };
  const consent = (w: World, i: Issue) => void w.comment(i, 'consent');
  const unreadable = (w: World) => void (w.mine.statusError = { code: 'worker_unreachable', message: 'no answer' });
  const quoted = /^R5\.59, R5\.61: while the staging App was not installed on the sandbox, o\/peer#10 got a comment by nibfin-staging\[bot\]: <!-- nibfin:consent -->\ntext; /;
  const readError = /; run state: as june-shoal \(e2epeer\): the job records .* could not be read: worker_unreachable: no answer$/;

  const before = await during(consent, unreadable);
  match(before, quoted);
  match(before, readError);
  const beside = await during((w, i) => {
    consent(w, i);
    w.run(i, 'shape');
    unreadable(w);
  });
  match(beside, quoted);
  match(beside, /; R5\.61: .* still ran on the collaborator's host: the shape container /);
  match(beside, readError);
  const closed = await during(consent, (_, i) => void (i.state = 'closed'));
  match(closed, quoted);
  match(closed, /; run state: o\/peer#10 is closed while the App is not installed, so its silence proves nothing$/);
  const refused = await during(consent, (w) => {
    w.intercept = (_, call) => (call === `GET /repos/${PEER}/issues/10/comments` ? { status: 403, data: { message: 'no access' } } : undefined);
  });
  match(refused, quoted);
  match(refused, /; run state: .*403: no access/);
  match(await during(consent, (w) => w.abort('time limit')), quoted);
});

test('withdraw: a refused removal and a failed restore are named, both restores are tried, and the fallback installs the App again', async () => {
  const refused = world();
  refused.intercept = (_, call) => (call.startsWith('DELETE /user/installations/') ? { status: 403, data: { message: 'Resource not accessible' } } : undefined);
  match(await fails(refused, 'withdraw'), /^run state: removing o\/peer from the staging App's installation .*returned 403: Resource not accessible; next step: /);
  deepEqual(refused.issues, []);

  const w = world();
  w.intercept = (_, call) => (call.startsWith('PUT /user/installations/') ? { status: 502, data: { message: 'bad gateway' } } : undefined);
  match(await fails(w, 'withdraw'), /run state: installing the staging App on o\/peer again failed: .*502: bad gateway/);
  equal(w.issues[0]?.state, 'closed');
  equal(w.installed, false);
  w.intercept = () => undefined;
  await w.cleanups();
  ended(w);
});

test("withdraw: GitHub refusing to remove the installation's last repository fails with the next step, before any Issue", async () => {
  const w = world();
  w.intercept = (_, call) => (call.startsWith('DELETE /user/installations/') ? { status: 422, data: { message: 'last repository' } } : undefined);
  match(
    await fails(w, 'withdraw'),
    /^run state: removing o\/peer from the staging App's installation .*returned 422: last repository; next step: set the staging App's installation on the test owner's account to 'Only select repositories' with the private sandbox; .*also select another repository of the Owner's that the scenarios do not use$/,
  );
  deepEqual(w.issues, []);
  ended(w);
});

test('withdraw: an abort during the quiet time still puts the installation back', async () => {
  const w = world();
  w.onSleep = () => {
    if (!w.installed && w.kit.now() > 60_000) w.abort('time limit');
  };
  await fails(w, 'withdraw');
  await w.cleanups();
  ended(w);
});

test("remove: the collaborator's host ends and the Owner's is as before", async () => {
  const w = world();
  await passes(w, 'remove');
  deepEqual([w.mine.slots(), w.mine.service], [{}, 'inactive']);
  deepEqual([w.nibfin.slots(), w.nibfin.service], [{ scripted: 4 }, 'active']);
  deepEqual(w.mine.loadedAtRemove, [{ scripted: 1 }], 'no job could run on Claude before the removal');
  deepEqual(w.writes, []);
  leftAlone(w);
});

test('remove: a slot left, a changed Owner host, an unlisted sandbox and a changed branch are each named', async () => {
  const during = async (effect: (w: World) => void) => {
    const w = world();
    const remove = w.mine.ghNibfin.bind(w.mine);
    w.mine.ghNibfin = (args) => {
      if (args[1] !== 'remove') return remove(args);
      const r = remove(args);
      effect(w);
      return r;
    };
    return fails(w, 'remove');
  };
  match(await during((w) => w.mine.install({ claude: 1 })), /^R5\.61: after gh nibfin station remove claude --yes as june-shoal the collaborator's nibfin-host must have no slot and not run; .*concurrent jobs 1 \(0 busy\) on claude/);
  match(await during((w) => w.nibfin.install({ scripted: 3 })), /^R5\.75: the Owner's nibfin-host changed during the collaborator's station remove, .*slots was scripted 4 and is scripted 3/);
  match(await during((w) => (w.nibfin.repos = [EXEC])), /^R5\.61: after .* the Owner's Worker no longer lists o\/peer$/);
  match(await during((w) => w.repo(PEER).branches.set('main', 'e'.repeat(40))), /^R5\.61: .* changed the branches of o\/peer: lost main c{40}, gained main e{40}$/);
});

test("remove: a status that does not say what is left of the collaborator's host is no removal", async () => {
  type Status = { host: { nibfinHost?: Record<string, unknown> }; nibfin: Record<string, unknown> };
  const after = async (change: (s: Status) => void) => {
    const w = world();
    const status = w.mine.status.bind(w.mine);
    w.mine.status = () => {
      const s = status();
      if (w.mine.loadedAtRemove.length) change(s as Status);
      return s;
    };
    const reason = await fails(w, 'remove');
    const start = "R5.61: the collaborator's nibfin-host could not be read with gh nibfin status --json after gh nibfin station remove claude --yes as june-shoal: ";
    equal(reason.slice(0, start.length), start);
    return reason.slice(start.length);
  };
  // The gh user could not be read: status takes the earlier path and reports no nibfin-host.
  const noUser = await after((s) => {
    const error = { code: 'gh_failed', message: 'no answer from GitHub' };
    delete s.host.nibfinHost;
    s.nibfin = { path: 'earlier', host: 'unknown', error, hostError: error };
  });
  match(noUser, /^gh_failed: no answer from GitHub; /);
  // settings.json could not be parsed: the host is installed, but its slots are not listed.
  const noSettings = await after((s) => {
    s.host.nibfinHost = { installed: true, service: 'inactive', slots: [], jobs: [], error: { code: 'podman_failed', message: 'settings.json is not valid' } };
  });
  match(noSettings, /^podman_failed: settings\.json is not valid; nibfin-host without a name: service inactive, /);
  match(await after((s) => void (s.host.nibfinHost = { installed: null, slots: [], jobs: [] })), /^status does not know whether it is installed; /);
  match(await after((s) => void Object.assign(s.host.nibfinHost ?? {}, { service: 'unknown' })), /^the state of its service is not known; /);
});

test('remove: a collaborator without a served slot is a precondition, before anything is removed', async () => {
  const w = world();
  w.mine.install({ scripted: 0 });
  match(await fails(w, 'remove'), /^precondition not reached: as june-shoal \(e2epeer\): the 1 Runner slots are not idle/);
  deepEqual(w.mine.loadedAtRemove, []);
});

test("remove: a held job of a deleted Issue is confirmed with the collaborator's credential, never the Owner's", async () => {
  const path = `GET /repos/${PEER}/issues/99`;
  for (const reader of [LOGIN, 'owner']) {
    const w = world();
    const asked: string[] = [];
    w.mine.jobs = [{ id: jobId(50), repo: PEER, issue: 99, stage: 'shape', provider: 'scripted', state: 'held', code: 'GITHUB_READ_FAILED', startedAt: '2026-12-01T10:00:00Z' }];
    w.intercept = (as, call) => {
      if (call !== path) return undefined;
      asked.push(as);
      return as === reader ? { status: 410, data: { message: 'This issue was deleted' } } : { status: 404, data: { message: 'Not Found' } };
    };
    const out = await w.scenario('remove');
    const blocked = /the 1 Runner slots are not idle .*issues\/99 returned 404/.test(out.reason);
    equal(blocked, reader !== LOGIN, out.reason);
    deepEqual([...new Set(asked)], [LOGIN]);
  }
});

test("issue jobs are read from the Worker of the given account, and by default from the repository owner's", async () => {
  const w = world();
  const i: Issue = { number: 10, state: 'open', labels: [], assignees: [], comments: [] };
  w.end(w.run(i, 'shape'));
  const theirs = await readIssueJobs(w.peerKit, [PEER], 0, LOGIN);
  deepEqual(theirs.jobs.map((j) => [j.issue, j.id, j.result]), [[10, jobId(1), 'success']]);
  equal((await readFinishedJobs(w.peerKit, [PEER], 0, LOGIN)).length, 1);
  await rejects(readIssueJobs(w.peerKit, [PEER], 0), /lists no Nibfin Worker of o$/);
  deepEqual((await readIssueJobs(w.kit, [PEER], 0)).jobs, []);
});

test("withdraw: the collaborator's init on the withdrawn sandbox must stop with the install link of the staging App and write nothing (R5.87)", async () => {
  const verdict = (code: number, stderr: string, changes: string[] = []) => {
    const c = new Check();
    judgeWithdrawnInit(c, 'init', { code, stdout: '', stderr }, changes);
    return c.outcome('ok');
  };
  const stopped = `app_not_installed: the Nibfin App is not installed on ${PEER}; ask an admin of ${PEER} to install it: ${LINK}`;
  equal(verdict(1, stopped).status, 'passed');
  match(verdict(0, stopped).reason, /R5\.87: init must exit non-zero with app_not_installed/);
  match(verdict(1, stopped.replace(SLUG, 'nibfin-june-shoal')).reason, /printed 0 copies of https:\/\/github\.com\/apps\/nibfin-staging\/installations\/new/);
  match(verdict(1, stopped.replace('ask an admin', 'ask someone')).reason, /does not ask an admin/);
  match(verdict(1, stopped, ['opened pull request #3']).reason, /opened pull request #3 although the App is not installed/);
  match(verdict(1, stopped, ['changed has_issues from true to false']).reason, /changed has_issues from true to false although the App is not installed/);

  const w = world();
  await passes(w, 'withdraw');
  ok(w.peerCalls.some((c) => c.argv.join(' ') === `gh nibfin init -R ${PEER} --yes`), 'init ran as the collaborator on the withdrawn sandbox');
});
