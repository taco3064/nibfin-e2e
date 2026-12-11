import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import {
  approvalRuleset,
  clearLibraryVariables,
  describeRemaining,
  prepareFixture,
  quiesceContainers,
  quiesceTimeout,
  writeFixtureContent,
  writeMainFiles,
} from '../../scenarios/lib/fixture.ts';
import { readHostStatus } from '../../scenarios/lib/host-status.ts';
import { project } from '../../scenarios/lib/containers.ts';
import type { Projection } from '../../scenarios/lib/containers.ts';
import type { FixtureState } from '../../scenarios/lib/fixture.ts';
import {
  recordRunnerEvent,
  runnerSlot,
  slotsOf,
  waitForIdleRunners,
  withRunnerHistory,
} from '../../scenarios/lib/runners.ts';
import type { RunnerEvent } from '../../scenarios/lib/runners.ts';
import { DEADLINE } from '../../scenarios/lib/waits.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { createGitHub } from '../../src/host/github.ts';
import type { FakeRuleset } from '../host/fakes.ts';
import { EXEC, PEER, BASE_TREE, mainFiles, setup } from './kit.ts';
import { eventLine } from './nibfin-host.ts';

test('runnerSlot reads the slot from the registration suffix only', () => {
  equal(runnerSlot('myhost-1a2b3c4d-claude-1'), 'claude-1');
  equal(runnerSlot('myhost-1a2b3c4d-claude-12'), 'claude-12');
  equal(runnerSlot('claude-1'), undefined);
  equal(runnerSlot('x-codex-1'), undefined);
  equal(runnerSlot('x-claude-0'), undefined);
  // Names with the running account's User ID keep the slot as the suffix, also without a node part.
  equal(runnerSlot('ip-10-0-128-241-ca1872b2-u333159609-claude-1'), 'claude-1');
  equal(runnerSlot('ip-10-0-128-241-ca1872b2-u333159609-claude-12'), 'claude-12');
  equal(runnerSlot('ca1872b2-u127829492-claude-2'), 'claude-2');
});

test('slotsOf lists claude-1 to claude-<count>', () => {
  deepEqual(slotsOf(2), ['claude-1', 'claude-2']);
  deepEqual(slotsOf(4), ['claude-1', 'claude-2', 'claude-3', 'claude-4']);
});

test('prepareFixture waits for every Runner slot the nibfin step added, not only two', async () => {
  const h = setup({ runners: 4 });
  h.nibfin.busy = { scripted: 1 };
  const err = await prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }).catch(
    (e: Error) => e.message,
  );
  match(String(err), /^the 4 Runner slots are not idle \(after waiting 900 s\): busy: 1 of 4 scripted; last read: nibfin-host desk-1a2b3c4d: service active, link connected since /);
  deepEqual(h.fake.writes, []);
});

test('prepareFixture fails naming the cause when the nibfin step recorded no Runner count', async () => {
  const h = setup();
  const kit = { ...h.kit, facts: (id: string) => (id === 'nibfin' ? { ...h.kit.facts(id), runnerCount: undefined } : undefined) };
  await rejects(
    prepareFixture(kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /the nibfin provisioning step recorded no Runner count/,
  );
  deepEqual(h.fake.writes, []);
});

const statusReads = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.argv.join(' ') === 'gh nibfin status --json').length;

type Host = ReturnType<typeof setup>['nibfin'];
const JOB = { id: 'j-1', repo: EXEC, issue: 7, stage: 'shape', provider: 'scripted', state: 'running', startedAt: '2026-11-30T03:00:00Z' };
/** Each way the slots are not idle, how it ends and what the failure says. */
const NOT_IDLE: { make: (n: Host) => void; end: (n: Host) => void; says: RegExp }[] = [
  { make: (n) => (n.busy = { scripted: 1 }), end: (n) => (n.busy = {}), says: /busy: 1 of 2 scripted/ },
  { make: (n) => (n.link = { state: 'connecting' }), end: (n) => n.connect(), says: /its link to the Worker is connecting/ },
  { make: (n) => (n.service = 'failed'), end: (n) => n.connect(), says: /its service is failed/ },
  // A job of a light stage takes no slot, and a held job of an agent stage takes one; either is work on this host.
  { make: (n) => (n.jobs = [{ ...JOB, state: 'held', code: 'WORKER_UNREACHABLE' }]), end: (n) => (n.jobs = []), says: /jobs: shape of o\/exec#7 \(job j-1, scripted, held with WORKER_UNREACHABLE, started / },
  { make: (n) => (n.error = { code: 'podman_failed', message: '1 job left out' }), end: (n) => (n.error = undefined), says: /it reports podman_failed: 1 job left out/ },
];

test('slots that become idle within the quiesce deadline let prepareFixture continue', async () => {
  for (const c of NOT_IDLE) {
    const h = setup();
    c.make(h.nibfin);
    let sleeps = 0;
    const kit = {
      ...h.kit,
      sleep: async (ms: number) => {
        await h.kit.sleep(ms);
        if (++sleeps === 3) c.end(h.nibfin);
      },
    };
    await prepareFixture(kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] });
    // Four reads while waiting, then one for the provider check (R8.27).
    equal(statusReads(h), 5, String(c.says));
    ok(h.fake.writes.length > 0);
    match(h.logs.find((l) => l.startsWith('waiting for the Runner slots to be idle: ')) ?? '', c.says);
  }
});

test('slots still not idle when the quiesce deadline ends fail before any write, naming why, the last state and the time waited', async () => {
  for (const c of NOT_IDLE) {
    const h = setup();
    c.make(h.nibfin);
    const err = String(
      await prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }).catch((e: Error) => e.message),
    );
    match(err, /^the 2 Runner slots are not idle \(after waiting 900 s\): .*; last read: nibfin-host desk-1a2b3c4d: /);
    match(err, c.says);
    equal(h.kit.now(), DEADLINE.quiesce);
    deepEqual(h.fake.writes, []);
  }
});

const LEFTOVER = { ...JOB, state: 'held', code: 'GITHUB_READ_FAILED' };
const notCounted = (logs: string[]) => logs.filter((l) => l.startsWith('not counted, '));

test('a held job of a deleted sandbox Issue does not keep the slots from being idle, and is logged once', async () => {
  const h = setup();
  h.repo(EXEC).deletedIssues = [7];
  h.nibfin.jobs = [LEFTOVER];
  await waitForIdleRunners(h.kit);
  equal(h.kit.now(), 0);
  deepEqual(h.logs, [
    'not counted, because GitHub answers 410 (deleted) for the Issue of each held job: shape of o/exec#7 (job j-1, scripted, held with GITHUB_READ_FAILED, started 2026-11-30T03:00:00Z)',
  ]);
  await prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] });
  ok(h.fake.writes.length > 0);
});

test('the failed run: one held shape job of a deleted Issue is all that keeps 1 of 2 slots busy, and the slots are idle', async () => {
  const h = setup();
  h.repo(EXEC).deletedIssues = [7];
  h.nibfin.jobs = [LEFTOVER];
  const read = await readHostStatus((args) => h.kit.ghNibfin(args));
  deepEqual(read.nibfinHost?.slots.filter((s) => s.total > 0), [{ provider: 'scripted', total: 2, busy: 1 }]);
  await waitForIdleRunners(h.kit);
  equal(h.kit.now(), 0);
  equal(notCounted(h.logs).length, 1);
});

test('the fake host counts the same busy slots in status and in its feed: agent jobs, held or running, and unexplained ones', () => {
  const h = setup();
  h.nibfin.busy = { scripted: 1 };
  h.nibfin.jobs = [LEFTOVER, { ...JOB, id: 'j-2' }, { ...JOB, id: 'j-3', stage: 'route' }];
  const status = h.nibfin.status() as { host: { nibfinHost: { slots: { provider: string; busy: number }[] } } };
  const feed = h.nibfin.feed() as { slots: Record<string, { busy: number }> };
  equal(status.host.nibfinHost.slots.find((s) => s.provider === 'scripted')?.busy, 3);
  equal(feed.slots.scripted?.busy, 3);
});

test('a job of a deleted Issue blocks while it runs and no longer once it is held', async () => {
  const h = setup();
  h.repo(EXEC).deletedIssues = [7];
  h.nibfin.jobs = [JOB];
  let sleeps = 0;
  const sleep = async (ms: number) => {
    await h.kit.sleep(ms);
    if (++sleeps === 3) h.nibfin.jobs = [LEFTOVER];
  };
  await waitForIdleRunners({ ...h.kit, sleep });
  equal(sleeps, 3);
  equal(notCounted(h.logs).length, 1);
});

test('beside a held job of a deleted Issue everything else still blocks, and the failure quotes the whole host', async () => {
  const cases: [(n: Host) => void, RegExp][] = [
    [(n) => (n.busy = { scripted: 1 }), /: busy: 1 of 2 scripted; last read/],
    [(n) => n.install({ scripted: 1 }), /: it has 1 slot\(s\), expected 2; last read/],
    [(n) => (n.error = { code: 'podman_failed', message: 'x' }), /: it reports podman_failed: x; last read/],
    [(n) => (n.link = { state: 'connecting' }), /: its link to the Worker is connecting; last read/],
    [(n) => n.jobs.push({ ...JOB, id: 'j-2', issue: 8 }), /: busy: 1 of 2 scripted; jobs: shape of o\/exec#8 \(job j-2, scripted, running, started [^)]*\); last read/],
    [(n) => n.jobs.push({ ...LEFTOVER, id: 'j-3', repo: 'o/else' }), /: busy: 1 of 2 scripted; jobs: shape of o\/else#7 \(job j-3, [^)]*\); last read/],
  ];
  for (const [change, says] of cases) {
    const h = setup();
    h.repo(EXEC).deletedIssues = [7];
    h.nibfin.jobs = [LEFTOVER];
    change(h.nibfin);
    const err = String(await waitForIdleRunners(h.kit).catch((e: Error) => e.message));
    match(err, says);
    match(err, /last read: .*jobs shape of o\/exec#7 \(job j-1, /);
    // The last read is quoted whole, so it also counts the slot of the left-out job beside another busy one.
    if (String(says).includes('busy: 1 of 2')) match(err, /last read: .*concurrent jobs 2 \(2 busy\) on scripted/);
    equal(h.kit.now(), DEADLINE.quiesce);
    equal(notCounted(h.logs).length, 1);
  }
});

test('a held job whose Issue is not confirmed as deleted blocks until the deadline, and the failure and the first log line say why', async () => {
  for (const [state, says] of [['open', /returned 200, the Issue is open/], ['closed', /returned 200, the Issue is closed/], [undefined, /returned 404, which does not confirm a deletion/]] as const) {
    const h = setup();
    if (state) h.repo(EXEC).issues.push({ number: 7, node_id: 'I7', state });
    h.nibfin.jobs = [LEFTOVER];
    const err = String(await waitForIdleRunners(h.kit).catch((e: Error) => e.message));
    match(err, /^the 2 Runner slots are not idle \(after waiting 900 s\): busy: 1 of 2 scripted; jobs: shape of o\/exec#7 .*, its Issue is not confirmed as deleted: .*; last read: nibfin-host .*jobs shape of o\/exec#7/);
    match(err, says);
    match(h.logs.find((l) => l.startsWith('waiting for')) ?? '', says);
    deepEqual(notCounted(h.logs), []);
  }
});

test('a failed read of the Issue does not end the wait; the next poll reads it again', async () => {
  const h = setup();
  h.repo(EXEC).deletedIssues = [7];
  h.nibfin.jobs = [LEFTOVER];
  let reads = 0;
  const github = createGitHub(() => 'tok', async (input, init) => {
    if (++reads === 1) throw new Error('socket hang up');
    return h.fake.fetch(input, init);
  });
  await waitForIdleRunners({ ...h.kit, github });
  equal(reads, 2);
  match(h.logs[0] ?? '', /^waiting for the Runner slots to be idle: .*not confirmed as deleted: .*socket hang up/);
  equal(notCounted(h.logs).length, 1);
});

test('a machine without nibfin-host, or a failed status command, fails prepareFixture at once', async () => {
  const gone = setup();
  rmSync(gone.nibfin.file);
  await rejects(
    prepareFixture(gone.kit, EXEC, { files: [] }),
    /^Error: the Runner slots cannot be idle: nibfin-host is not installed \(path worker, host absent\)$/,
  );
  const failed = setup({ respond: (argv) => (argv[2] === 'status' ? { code: 1, stdout: 'out end', stderr: 'scope_missing: gist' } : undefined) });
  await rejects(
    prepareFixture(failed.kit, EXEC, { files: [] }),
    /^Error: gh nibfin status --json exited 1: stderr: scope_missing: gist; stdout: out end$/,
  );
  for (const h of [gone, failed]) {
    equal(h.kit.now(), 0);
    deepEqual(h.fake.writes, []);
  }
});

test('an abort during the Runner wait ends it with the abort reason and no write', async () => {
  const h = setup();
  h.nibfin.busy = { scripted: 1 };
  let sleeps = 0;
  const kit = {
    ...h.kit,
    sleep: async (ms: number) => {
      if (++sleeps === 2) h.abort();
      await h.kit.sleep(ms);
    },
  };
  await rejects(
    prepareFixture(kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /^Error: harness budget of 190 min ran out$/,
  );
  deepEqual(h.fake.writes, []);
});

test('a dirty main is rebuilt from the baseline tree, committed on the current head and fast-forwarded', async () => {
  const h = setup();
  const r = h.repo(EXEC);
  h.fake.trees.set(
    'dirty',
    new Map([
      ...(h.fake.trees.get(BASE_TREE) ?? []),
      ['.nibfin/settings.json', { mode: '100644', content: '{}' }],
      ['.rulesync/rules/x.md', { mode: '100644', content: 'x' }],
      ['e2e/probe.sh', { mode: '100644', content: 'x' }],
    ]),
  );
  r.commits.set('c9', { tree: 'dirty', parents: ['c0'] });
  r.branches.set('main', 'c9');
  await prepareFixture(h.kit, EXEC, { files: [{ path: '.nibfin/skills/a.md', content: 'A\n' }] });
  const head = r.branches.get('main') as string;
  deepEqual(r.commits.get(head)?.parents, ['c9']);
  deepEqual([...(mainFiles(h, EXEC)?.keys() ?? [])].sort(), [
    '.github/workflows/nibfin-issue.yml',
    '.nibfin/skills/a.md',
    'README.md',
  ]);
  const treeWrite = h.fake.writes.filter((w) => w.endsWith('/git/trees'));
  equal(treeWrite.length, 1);
});

test('an already matching tree makes no commit; an empty fixture is the baseline itself', async () => {
  const h = setup();
  await prepareFixture(h.kit, EXEC, { files: [] });
  equal(h.fake.writes.length, 0);
  const state: FixtureState = { files: [{ path: 'a.txt', content: 'a\n' }] };
  await prepareFixture(h.kit, EXEC, state);
  const commits = h.fake.writes.filter((w) => w.endsWith('/git/commits')).length;
  await prepareFixture(h.kit, EXEC, state);
  equal(h.fake.writes.filter((w) => w.endsWith('/git/commits')).length, commits);
});

test('a symlink entry is written with mode 120000 and its target as content', async () => {
  const h = setup();
  await prepareFixture(h.kit, EXEC, { files: [{ path: '.nibfin/skills/escape.md', symlink: '/etc/passwd' }] });
  deepEqual(mainFiles(h, EXEC)?.get('.nibfin/skills/escape.md'), { mode: '120000', content: '/etc/passwd' });
});

test('a leftover e2e- pull-request ruleset is deleted before main is written; the fixture ruleset comes after the read-back', async () => {
  const h = setup();
  const r = h.repo(EXEC);
  (r.rulesets as { id: number; name: string; rules?: { type: string }[] }[]).push(
    { id: 7, name: 'e2e-approval', rules: [{ type: 'pull_request' }] },
    { id: 8, name: 'owner-rule' },
  );
  await prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }], ruleset: approvalRuleset() });
  const w = h.fake.writes;
  const del = w.indexOf(`DELETE /repos/${EXEC}/rulesets/7`);
  const ref = w.indexOf(`PATCH /repos/${EXEC}/git/refs/heads/main`);
  const create = w.indexOf(`POST /repos/${EXEC}/rulesets`);
  ok(del >= 0 && ref > del && create > ref, w.join('\n'));
  deepEqual(
    (r.rulesets as { name: string }[]).map((x) => x.name),
    ['owner-rule', 'e2e-approval'],
  );
  equal(w.includes(`DELETE /repos/${EXEC}/rulesets/8`), false);
});

test("a refused ref update fails with GitHub's message", async () => {
  const h = setup();
  h.fake.failures.set(`PATCH /repos/${EXEC}/git/refs/heads/main`, 422);
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /refs\/heads\/main returned 422: refused by fake/,
  );
});

test('the private peer: an "Upgrade to GitHub Pro" rules API means none; other 403s fail; a fixture ruleset is refused before any write', async () => {
  const h = setup({ peerRulesets: 'upgrade' });
  await prepareFixture(h.kit, PEER, { files: [{ path: 'a.txt', content: 'a\n' }] });
  equal(
    h.fake.writes.some((w) => w.includes('/rulesets')),
    false,
  );
  const before = h.fake.writes.length;
  await rejects(
    prepareFixture(h.kit, PEER, { files: [], ruleset: approvalRuleset() }),
    /private peer sandbox has no rulesets/,
  );
  equal(h.fake.writes.length, before);

  const other = setup();
  const original = other.fake.fetch;
  const gh = createGitHub(
    () => 'tok',
    async (input, init) =>
      new URL(String(input)).pathname === `/repos/${PEER}/rulesets`
        ? new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), { status: 403 })
        : original(input, init),
  );
  await rejects(
    prepareFixture({ ...other.kit, github: gh }, PEER, { files: [] }),
    /rulesets returned 403: Resource not accessible by personal access token/,
  );
});

test('preparing either sandbox reads the slots from nibfin-host and no runner registration', async () => {
  for (const repo of [EXEC, PEER]) {
    const h = setup({ peerRulesets: 'upgrade' });
    await prepareFixture(h.kit, repo, { files: [] });
    equal(statusReads(h), 2);
    equal(h.fake.reads.some((r) => r.includes('/actions/runners')), false);
  }
});

test('clearLibraryVariables removes only the library variables, writes nothing when none is set, and reports what stays', async () => {
  const h = setup();
  const r = h.repo(EXEC);
  r.variables.push('NIBFIN_MODEL', 'NIBFIN_INIT_OWNED');
  r.variableValues.set('NIBFIN_MODEL', 'haiku');
  r.variableValues.set('NIBFIN_INIT_OWNED', 'kept');
  await clearLibraryVariables(h.kit, EXEC);
  deepEqual(r.variables, ['NIBFIN_INIT_OWNED']);
  equal(r.variableValues.get('NIBFIN_INIT_OWNED'), 'kept');
  const before = h.fake.writes.length;
  await clearLibraryVariables(h.kit, EXEC);
  equal(h.fake.writes.length, before);

  r.variables.push('NIBFIN_MODEL');
  r.variableValues.set('NIBFIN_MODEL', 'haiku');
  const original = h.fake.fetch;
  const gh = createGitHub(() => 'tok', async (input, init) =>
    init?.method === 'DELETE' ? new Response(null, { status: 204 }) : original(input, init),
  );
  await rejects(
    clearLibraryVariables({ ...h.kit, github: gh }, EXEC),
    /^Error: o\/exec: variables read back wrong: NIBFIN_MODEL is "haiku", expected null$/,
  );
});

test('library variables converge to the fixture before the content write; other variables are kept', async () => {
  const h = setup();
  const r = h.repo(EXEC);
  r.variables.push('NIBFIN_MODEL', 'NIBFIN_INIT_OWNED');
  r.variableValues.set('NIBFIN_MODEL', 'opus');
  await prepareFixture(h.kit, EXEC, {
    files: [{ path: 'a.txt', content: 'a\n' }],
    variables: { NIBFIN_MODEL: 'haiku' },
  });
  deepEqual([...r.variables].sort(), ['NIBFIN_INIT_OWNED', 'NIBFIN_MODEL']);
  equal(r.variableValues.get('NIBFIN_MODEL'), 'haiku');
  // A fixture that asks for none still removes the one an earlier fixture left.
  await prepareFixture(h.kit, EXEC, { files: [] });
  deepEqual(r.variables, ['NIBFIN_INIT_OWNED']);
  const w = h.fake.writes;
  ok(
    w.indexOf(`PATCH /repos/${EXEC}/actions/variables/NIBFIN_MODEL`) <
      w.indexOf(`PATCH /repos/${EXEC}/git/refs/heads/main`),
  );
});

test('open Issues are closed as not planned; running Job containers are waited for on events', async () => {
  const h = setup({ respond: (argv) => (argv[1] === 'ps' ? { stdout: 'abc123\n' } : undefined) });
  h.repo(EXEC).issues.push({ number: 4, node_id: 'I4', state: 'open' }, { number: 5, node_id: 'I5', state: 'closed' });
  const done = prepareFixture(h.kit, EXEC, { files: [] });
  for (let i = 0; i < 50 && !h.calls.some((c) => c.argv[1] === 'ps'); i++) await new Promise((r) => setImmediate(r));
  ended(h, 'abc123');
  await done;
  deepEqual(
    h.repo(EXEC).issues.map((i) => [i.number, i.state, i.state_reason]),
    [
      [4, 'closed', 'not_planned'],
      [5, 'closed', undefined],
    ],
  );
  const events = h.events.argvs[0] ?? [];
  ok(events.includes(`label=io.github.taco3064.nibfin.repo=${EXEC}`));
  equal(h.events.open, 0);
  const ps = h.calls.find((c) => c.argv[1] === 'ps');
  deepEqual(ps?.argv.slice(-2), ['--filter', `label=io.github.taco3064.nibfin.repo=${EXEC}`]);
});

test('order independence: each fixture gets the same writes and tree whichever ran before it', async () => {
  const a: FixtureState = {
    files: [{ path: '.nibfin/settings.json', content: '{"tools":{}}\n' }],
    variables: { NIBFIN_MODEL: 'haiku' },
    ruleset: approvalRuleset(),
  };
  const b: FixtureState = { files: [], variables: { NIBFIN_MODEL: 'opus' } };
  const result = async (order: FixtureState[]) => {
    const h = setup();
    const out: { writes: string[]; tree: string; vars: string[]; rulesets: string[] }[] = [];
    for (const s of order) {
      const start = h.fake.writes.length;
      const { tree } = await prepareFixture(h.kit, EXEC, s);
      const r = h.repo(EXEC);
      out.push({
        writes: h.fake.writes.slice(start),
        tree,
        vars: [...r.variables].sort().map((v) => `${v}=${r.variableValues.get(v)}`),
        rulesets: (r.rulesets as { name: string }[]).map((x) => x.name),
      });
    }
    return out;
  };
  const [ab, ba] = [await result([a, b]), await result([b, a])];
  const state = (x: (typeof ab)[number] | undefined) => [x?.tree, x?.vars, x?.rulesets];
  deepEqual(state(ab[1]), state(ba[0]));
  deepEqual(state(ab[0]), state(ba[1]));
  deepEqual(state(ab[1]), [BASE_TREE, ['NIBFIN_MODEL=opus'], []]);
  // After a, b deletes a's ruleset before it writes the baseline back over a's content.
  const w = ab[1]?.writes ?? [];
  const del = w.findIndex((x) => x.startsWith(`DELETE /repos/${EXEC}/rulesets/`));
  ok(del >= 0 && del < w.indexOf(`PATCH /repos/${EXEC}/git/refs/heads/main`), w.join('\n'));
});

const LOST: RunnerEvent = {
  kind: 'lost',
  text: 'claude-1 after the public runner add in collaborator-register: replaced by another id with its name; was host-1-claude-1 (id 1)',
};
const RESTORED: RunnerEvent = { kind: 'restored', text: "the Owner's slots were restored after collaborator-private: missing: claude-1" };
const PRECONDITION = 'the 2 Runner slots are not idle (after waiting 900 s): it has 1 slot(s), expected 2';

/** What `withRunnerHistory` throws for a failing precondition after `events` were recorded in the run. */
async function historyError(events: RunnerEvent[], original: Error = new Error(PRECONDITION)): Promise<Error> {
  const gh = createGitHub(() => 't');
  for (const e of events) recordRunnerEvent(gh, e);
  return withRunnerHistory(gh, () => Promise.reject(original)).then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: Error) => e,
  );
}

test('a later Runner precondition failure after an unrestored loss starts as run state naming the earlier scenario, step and slot', async () => {
  const original = new Error(PRECONDITION);
  const err = await historyError([LOST], original);
  match(
    err.message,
    /^run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it, so this scenario's checks were not reached: claude-1 after the public runner add in collaborator-register: replaced .*; next step: fix the cause named there \(the next run starts from the reset sandboxes, Proposal R8\.19\); this scenario's precondition: the 2 Runner slots are not idle .*it has 1 slot\(s\), expected 2$/,
  );
  equal(err.cause, original);
});

test('a later Runner precondition failure after a restored loss is still run state naming the loss and the recorded restore', async () => {
  const err = await historyError([LOST, RESTORED]);
  match(
    err.message,
    /^run state: an earlier scenario changed the Owner's Runners \(claude-1 after the public runner add in collaborator-register: [^)]*\(id 1\)\); a restore was recorded after it \(the Owner's slots were restored after collaborator-private: missing: claude-1\), yet this scenario's Runner precondition still fails, so its checks were not reached; next step: check the Runner set the restore left and the cause named in the earlier scenario; this scenario's precondition: the 2 Runner slots are not idle /,
  );
  ok(err.message.endsWith(PRECONDITION), err.message);
});

test('a loss or failed restore after the last restore gives the unresolved wording; one leading run state is not repeated', async () => {
  match((await historyError([RESTORED, LOST])).message, /^run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it/);
  const failed: RunnerEvent = { kind: 'restore-failed', text: 'restoring the Owner\'s slots after collaborator-register failed: x' };
  const err = await historyError([failed], new Error('run state: Runner claude-1\'s .env has NIBFIN_PROVIDER=claude'));
  match(err.message, /no successful restore was recorded after it, so this scenario's checks were not reached: restoring the Owner's slots after collaborator-register failed: x; next step: .*; this scenario's precondition: Runner claude-1's \.env has NIBFIN_PROVIDER=claude$/);
});

test('with no loss or failed restore recorded the precondition error is rethrown unchanged', async () => {
  for (const events of [[], [RESTORED]]) {
    const original = new Error(PRECONDITION);
    equal(await historyError(events, original), original);
  }
  equal(await withRunnerHistory(createGitHub(() => 't'), async () => 7), 7);
});

test('prepareFixture after a recorded loss names the earlier scenario and step when a slot is missing', async () => {
  const h = setup();
  h.nibfin.install({ scripted: 1 });
  recordRunnerEvent(h.kit.github, LOST);
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /^Error: run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it, so this scenario's checks were not reached: claude-1 after the public runner add in collaborator-register: .*this scenario's precondition: the 2 Runner slots are not idle \(after waiting 900 s\): it has 1 slot\(s\), expected 2;/,
  );
  deepEqual(h.fake.writes, []);
});

/** An inspect document for a Job container of nibfin-host, with only the fields the projection reads. */
const inspectDoc = (o: { issue?: string; job?: string; stage?: string; provider?: string; startedAt?: string }) => {
  const labels: Record<string, string> = { 'io.github.taco3064.nibfin.repo': EXEC };
  for (const k of ['issue', 'job', 'stage', 'provider'] as const) if (o[k]) labels[`io.github.taco3064.nibfin.${k}`] = o[k];
  return JSON.stringify([
    {
      ImageName: 'ghcr.io/taco3064/nibfin@sha256:abc',
      Config: { Env: ['NIBFIN_GITHUB_TOKEN=sandbox-token-value'], Labels: labels },
      State: o.startedAt ? { StartedAt: o.startedAt } : {},
    },
  ]);
};

const tick = async (h: ReturnType<typeof setup>) => {
  for (let i = 0; i < 50 && !h.calls.some((c) => c.argv[1] === 'ps'); i++) await new Promise((r) => setImmediate(r));
};

test('the quiesce cancels the unfinished runs before it lists and waits for Job containers, accepting a 409', async () => {
  let writesAtPs: string[] | undefined;
  const h = setup({
    respond: (argv) => {
      if (argv[1] !== 'ps') return undefined;
      writesAtPs = [...h.fake.writes];
      return { stdout: 'abc123\n' };
    },
  });
  h.repo(EXEC).issues.push({ number: 4, node_id: 'I4', state: 'open' });
  h.repo(EXEC).runs.push(
    { id: 11, name: 'CI one', status: 'queued' },
    { id: 12, name: 'CI two', status: 'in_progress' },
    { id: 13, name: 'CI', status: 'completed' },
  );
  // Run 12 finishes while run 11's cancel is sent, so its own cancel answers 409.
  h.fake.onCancel = (repo, id) => {
    if (id === 11) (repo.runs.find((r) => r.id === 12) as { status: string }).status = 'completed';
  };
  const done = prepareFixture(h.kit, EXEC, { files: [] });
  await tick(h);
  ended(h, 'abc123');
  await done;
  const cancels = [
    `POST /repos/${EXEC}/actions/runs/11/cancel`,
    `POST /repos/${EXEC}/actions/runs/12/cancel`,
  ];
  deepEqual(
    writesAtPs?.filter((w) => w.includes('/actions/runs/')),
    cancels,
  );
  ok((writesAtPs ?? []).indexOf(`PATCH /repos/${EXEC}/issues/4`) < (writesAtPs ?? []).indexOf(cancels[0] as string));
  ok(!h.fake.writes.some((w) => w.includes('/runs/13/') || w.includes('force-cancel')));
  ok(h.logs.includes(`${EXEC}: cancel requested for workflow run 11 (CI one, queued)`), h.logs.join('\n'));
  ok(
    h.logs.some((l) =>
      l.startsWith(`${EXEC}: cancel requested for workflow run 12 (CI two, in_progress); GitHub answered 409: `),
    ),
    h.logs.join('\n'),
  );
});

test('the quiesce sends no cancel when the repository has no unfinished run', async () => {
  const h = setup();
  h.repo(EXEC).runs.push({ id: 13, name: 'CI', status: 'completed' });
  await prepareFixture(h.kit, EXEC, { files: [] });
  ok(!h.fake.writes.some((w) => w.includes('/actions/runs/')), h.fake.writes.join('\n'));
});

test('a cancel GitHub answers with a status other than 409 fails the quiesce with GitHub\'s error', async () => {
  const h = setup();
  h.repo(EXEC).runs.push({ id: 11, name: 'a', status: 'queued' }, { id: 12, name: 'b', status: 'in_progress' });
  // Run 12 disappears while run 11's cancel is sent, so its own cancel answers 404.
  h.fake.onCancel = (repo, id) => {
    if (id === 11) repo.runs = repo.runs.filter((r) => r.id !== 12);
  };
  await rejects(quiesceContainers(h.kit, EXEC, 50), /POST \/repos\/o\/exec\/actions\/runs\/12\/cancel returned 404: Not Found/);
  equal(h.calls.some((c) => c.argv[1] === 'ps'), false);
});

/** A podman that lists `docs`' containers, inspects each as given and answers `stop` by `stop(id)`. */
const podman =
  (docs: Record<string, Partial<ExecResult>>, stop: (id: string) => Partial<ExecResult> = () => ({})) =>
    (argv: string[]) => {
      const id = argv.at(-1) as string;
      if (argv[1] === 'ps') return { stdout: Object.keys(docs).map((x) => `${x}\n`).join('') };
      if (argv[1] === 'container') return docs[id];
      return argv[1] === 'stop' ? stop(id) : undefined;
    };
/** The died events of these Job containers of the execution sandbox. */
function ended(h: ReturnType<typeof setup>, ...ids: string[]) {
  for (const id of ids) h.events.emit(eventLine('died', { id, repo: EXEC, issue: 7, job: 'j-7', stage: 'route', startedAt: 0, endedAt: 1 }));
}
const podmanWrites = (h: ReturnType<typeof setup>) =>
  h.calls.map((c) => c.argv.join(' ')).filter((c) => /^podman (stop|rm|kill)/.test(c));

test('the quiesce stops the agent stages only, logs each, and waits for the light stages too', async () => {
  const started = Date.parse('2026-11-29T10:00:00Z');
  const h = setup({
    respond: podman({
      abc123abc123abc123: { stdout: inspectDoc({ issue: '7', job: 'j-7', stage: 'deliver sandbox-token-value', provider: 'scripted', startedAt: '2026-11-29T10:00:00Z' }) },
      def456: { stdout: inspectDoc({ issue: '8', job: 'j-8', stage: 'route' }) },
      fff789: { code: 125, stderr: 'no such container' },
    }),
  });
  let returned = false;
  const kit = { ...h.kit, now: () => started + (30 * 60 + 44) * 1000 };
  const done = quiesceContainers(kit, EXEC, 5_000).then(() => (returned = true));
  for (let i = 0; i < 200 && !h.logs.some((l) => l.includes('waiting for')); i++) await new Promise((r) => setImmediate(r));
  deepEqual(podmanWrites(h), ['podman stop abc123abc123abc123']);
  deepEqual(h.logs, [
    `${EXEC}: stopped Job container abc123abc123: Issue #7, job j-7, stage deliver [secret value removed by nibfin-e2e], running 30 min 44 s with podman stop`,
    `${EXEC}: waiting for 3 Job container(s) to end`,
  ]);
  ended(h, 'abc123abc123abc123', 'fff789');
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  equal(returned, false, 'the route container has not ended yet');
  ended(h, 'def456');
  await done;
  equal(h.events.open, 0);
});

test('at the deadline the quiesce names each remaining container with its job, stage, running time and failed stop', async () => {
  const started = Date.parse('2026-11-29T10:00:00Z');
  const h = setup({
    respond: podman(
      {
        abc123: { stdout: inspectDoc({ issue: '7', job: 'j-7', stage: 'shape', provider: 'scripted', startedAt: '2026-11-29T10:00:00.123456789Z' }) },
        def456: { stdout: inspectDoc({ issue: '8', job: 'j-8', stage: 'finish' }) },
        ccc000: { code: 125, stderr: 'no such container' },
      },
      () => ({ code: 125, stderr: 'Error: cannot stop: sandbox-token-value\n' }),
    ),
  });
  h.repo(EXEC).runs.push({ id: 11, name: 'CI', status: 'in_progress' });
  const kit = { ...h.kit, now: () => started + (17 * 60 + 3) * 1000 };
  const msg = String(await quiesceContainers(kit, EXEC, 60).catch((e: Error) => e.message));
  equal(
    msg,
    `timed out after 0 s waiting for the earlier Job containers of ${EXEC} to end (3 container(s)): ` +
      'abc123: Issue #7, job j-7, stage shape, running 17 min 03 s, podman stop failed: exited 125: Error: cannot stop: [secret value removed by nibfin-e2e]; ' +
      'def456: Issue #8, job j-8, stage finish, running time unread; ccc000: already gone when inspected; cancel requested for runs 11',
  );
  deepEqual(h.fake.writes, [`POST /repos/${EXEC}/actions/runs/11/cancel`]);
  equal(h.logs.some((l) => l.includes('stopped Job container')), false);
  equal(h.events.open, 0);
});

test('describeRemaining marks every field it cannot read as unread', () => {
  equal(
    describeRemaining({ id: '0123456789abcdef', projection: project([{}]) }, 0),
    '0123456789ab: Issue unread, job unread, stage unread, running time unread',
  );
  equal(
    describeRemaining(
      {
        id: 'abc',
        projection: { ...(project([{}]) as Projection), issue: '3', job: 'j', stage: 'deliver', startedAt: '1970-01-01T00:00:00Z' },
      },
      2 * 3600_000 + 5_000,
    ),
    'abc: Issue #3, job j, stage deliver, running 2 h 00 min 05 s',
  );
  equal(
    quiesceTimeout('o/r', 900_000, [], [], 0),
    'timed out after 900 s waiting for the earlier Job containers of o/r to end (0 container(s)): ; cancel requested for runs none',
  );
});

/** A ruleset like the one `gh nibfin init` gives the default branch (Proposal R5.76). */
function initRuleset(id = 40): FakeRuleset {
  return {
    id,
    name: 'nibfin-default-branch',
    enforcement: 'active',
    target: 'branch',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [],
    rules: [
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          required_review_thread_resolution: true,
        },
      },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } },
      { type: 'non_fast_forward' },
      { type: 'deletion' },
    ],
  };
}

const A: FixtureState = { files: [{ path: 'a.txt', content: 'a\n' }] };

test('without a ruleset covering main the content write touches no ruleset, in the same order as before', async () => {
  const h = setup();
  await prepareFixture(h.kit, EXEC, A);
  const w = h.fake.writes.filter((x) => !x.includes('/actions/'));
  deepEqual(w, [`POST /repos/${EXEC}/git/trees`, `POST /repos/${EXEC}/git/commits`, `PATCH /repos/${EXEC}/git/refs/heads/main`]);
  const before = h.fake.writes.length;
  await writeFixtureContent(h.kit, EXEC, []);
  equal(h.fake.writes.slice(before).some((x) => x.includes('/rulesets')), false);
  equal(h.repo(EXEC).branches.get('main') !== 'c0', true);
});

test("init's ruleset covering main is disabled only around the ref update, then restored and read back unchanged", async () => {
  for (const write of ['prepareFixture', 'writeFixtureContent'] as const) {
    const h = setup();
    const original = initRuleset();
    h.repo(EXEC).rulesets = [structuredClone(original)];
    const { tree } =
      write === 'prepareFixture' ? await prepareFixture(h.kit, EXEC, A) : await writeFixtureContent(h.kit, EXEC, A.files);
    const w = h.fake.writes.filter((x) => x.includes('/git/') || x.includes('/rulesets'));
    deepEqual(
      w,
      [
        `POST /repos/${EXEC}/git/trees`,
        `POST /repos/${EXEC}/git/commits`,
        `PUT /repos/${EXEC}/rulesets/40`,
        `PATCH /repos/${EXEC}/git/refs/heads/main`,
        `PUT /repos/${EXEC}/rulesets/40`,
      ],
      write,
    );
    deepEqual(h.repo(EXEC).rulesets, [original], write);
    equal(h.repo(EXEC).commits.get(h.repo(EXEC).branches.get('main') as string)?.tree, tree, write);
  }
});

test('a refused ref update under a covering ruleset still restores it and names the ruleset and its rule types', async () => {
  const h = setup();
  const original = initRuleset();
  h.repo(EXEC).rulesets = [structuredClone(original)];
  h.fake.failures.set(`PATCH /repos/${EXEC}/git/refs/heads/main`, 422);
  const err = await prepareFixture(h.kit, EXEC, A).catch((e: Error) => e.message);
  match(String(err), /^o\/exec: fast-forwarding main to the fixture commit c\d+ was refused: GitHub PATCH \/repos\/o\/exec\/git\/refs\/heads\/main returned 422: refused by fake; /);
  match(
    String(err),
    /ruleset "nibfin-default-branch" \(id 40, enforcement active\): pull_request, required_status_checks, non_fast_forward, deletion; the harness had disabled them for this write/,
  );
  deepEqual(h.repo(EXEC).rulesets, [original]);
  equal(h.fake.writes.filter((x) => x === `PUT /repos/${EXEC}/rulesets/40`).length, 2);
});

test('a refused ref update without a covering ruleset names that none covers main', async () => {
  const h = setup();
  h.fake.failures.set(`PATCH /repos/${EXEC}/git/refs/heads/main`, 422);
  await rejects(prepareFixture(h.kit, EXEC, A), /was refused: .*returned 422: refused by fake; no ruleset covers main$/);
});

test('a restore that reads back different fails naming the ruleset and the field, and includes a write failure', async () => {
  const h = setup();
  h.repo(EXEC).rulesets = [initRuleset()];
  // The restore PUT is answered but does not stick: the ruleset stays disabled.
  const fetchFn = h.fake.fetch;
  let puts = 0;
  h.fake.fetch = async (input, init) => {
    if (init?.method === 'PUT' && new URL(String(input)).pathname === `/repos/${EXEC}/rulesets/40` && ++puts === 2)
      return new Response('{}', { status: 200 });
    return fetchFn(input, init);
  };
  const kit = { ...h.kit, github: createGitHub(() => 'tok', h.fake.fetch) };
  const err = await prepareFixture(kit, EXEC, A).catch((e: Error) => e.message);
  match(
    String(err),
    /^o\/exec: after fast-forwarding main to the fixture commit c\d+, ruleset "nibfin-default-branch" \(id 40\) reads back enforcement "disabled" after the restore, expected "active"; it may be left disabled$/,
  );

  const g = setup();
  g.repo(EXEC).rulesets = [initRuleset()];
  g.fake.failures.set(`PATCH /repos/${EXEC}/git/refs/heads/main`, 422);
  const original = g.fake.fetch;
  let n = 0;
  const failing: typeof fetch = async (input, init) => {
    if (init?.method === 'PUT' && new URL(String(input)).pathname === `/repos/${EXEC}/rulesets/40` && ++n === 2)
      return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
    return original(input, init);
  };
  const err2 = await prepareFixture({ ...g.kit, github: createGitHub(() => 'tok', failing) }, EXEC, A).catch(
    (e: Error) => e.message,
  );
  match(String(err2), /restoring ruleset "nibfin-default-branch" \(id 40\) to enforcement active failed: .*422: Validation Failed; it may be left disabled; the write itself also failed: .*was refused: .*refused by fake/);
});

test('an e2e- fixture ruleset is still created after the content write while init\'s ruleset is restored', async () => {
  const h = setup();
  const original = initRuleset();
  h.repo(EXEC).rulesets = [structuredClone(original)];
  await prepareFixture(h.kit, EXEC, { ...A, ruleset: approvalRuleset() });
  const w = h.fake.writes;
  const restore = w.lastIndexOf(`PUT /repos/${EXEC}/rulesets/40`);
  const create = w.indexOf(`POST /repos/${EXEC}/rulesets`);
  ok(restore > w.indexOf(`PATCH /repos/${EXEC}/git/refs/heads/main`) && create > restore, w.join('\n'));
  deepEqual(
    (h.repo(EXEC).rulesets as FakeRuleset[]).map((r) => [r.name, r.enforcement]),
    [
      ['nibfin-default-branch', 'active'],
      ['e2e-approval', 'active'],
    ],
  );
  deepEqual((h.repo(EXEC).rulesets as FakeRuleset[])[0], original);
  // The next fixture removes the e2e- ruleset and again writes past init's own.
  await prepareFixture(h.kit, EXEC, { files: [] });
  deepEqual(h.repo(EXEC).rulesets, [original]);
});

test('a disabled or evaluate ruleset does not cover main; an organization ruleset is named and nothing is written', async () => {
  const h = setup();
  h.repo(EXEC).rulesets = [{ ...initRuleset(), enforcement: 'evaluate' }];
  await prepareFixture(h.kit, EXEC, A);
  equal(h.fake.writes.some((x) => x.includes('/rulesets/')), false);

  const g = setup();
  const original = g.fake.fetch;
  const org: typeof fetch = async (input, init) =>
    new URL(String(input)).pathname === `/repos/${EXEC}/rules/branches/main`
      ? new Response(
          JSON.stringify([
            { type: 'pull_request', ruleset_id: 9, ruleset_source_type: 'Organization', ruleset_source: 'o' },
          ]),
        )
      : original(input, init);
  await rejects(
    prepareFixture({ ...g.kit, github: createGitHub(() => 'tok', org) }, EXEC, A),
    /main is covered by rules the harness cannot change: pull_request of ruleset 9 from Organization o; fast-forwarding main to the fixture commit c\d+ was not attempted/,
  );
  equal(g.fake.writes.some((x) => x.includes('/rulesets/') || x.includes('/refs/')), false);
});

test('on the peer whose plan has no rulesets the content write is direct', async () => {
  const h = setup({ peerRulesets: 'upgrade' });
  await prepareFixture(h.kit, PEER, A);
  ok(h.fake.reads.includes(`/repos/${PEER}/rules/branches/main`));
  equal(h.fake.writes.some((x) => x.includes('/rulesets')), false);
  ok(h.fake.writes.includes(`PATCH /repos/${PEER}/git/refs/heads/main`));
});

test('a deletion entry removes the path from main, with and without a ruleset covering main; the empty write brings it back', async () => {
  const CI = '.github/workflows/nibfin-issue.yml';
  for (const covered of [false, true]) {
    const h = setup();
    const original = initRuleset();
    if (covered) h.repo(EXEC).rulesets = [structuredClone(original)];
    const { tree } = await writeFixtureContent(h.kit, EXEC, [{ path: CI, delete: true }]);
    deepEqual([...(mainFiles(h, EXEC)?.keys() ?? [])], ['README.md'], String(covered));
    equal(h.repo(EXEC).commits.get(h.repo(EXEC).branches.get('main') as string)?.tree, tree);
    const sent = h.fake.writes.filter((x) => x.includes('/git/') || x.includes('/rulesets'));
    deepEqual(
      sent,
      covered
        ? [
            `POST /repos/${EXEC}/git/trees`,
            `POST /repos/${EXEC}/git/commits`,
            `PUT /repos/${EXEC}/rulesets/40`,
            `PATCH /repos/${EXEC}/git/refs/heads/main`,
            `PUT /repos/${EXEC}/rulesets/40`,
          ]
        : [`POST /repos/${EXEC}/git/trees`, `POST /repos/${EXEC}/git/commits`, `PATCH /repos/${EXEC}/git/refs/heads/main`],
      String(covered),
    );
    if (covered) deepEqual(h.repo(EXEC).rulesets, [original]);
    const back = await writeFixtureContent(h.kit, EXEC, []);
    equal(back.tree, BASE_TREE);
    deepEqual([...(mainFiles(h, EXEC)?.keys() ?? [])].sort(), [CI, 'README.md']);
  }
});

test('content and symlink entries are written as before next to a deletion', async () => {
  const h = setup();
  await writeFixtureContent(h.kit, EXEC, [
    { path: 'a.txt', content: 'a\n' },
    { path: 'l', symlink: 'a.txt' },
    { path: 'README.md', delete: true },
  ]);
  const files = mainFiles(h, EXEC);
  deepEqual(files?.get('a.txt'), { mode: '100644', content: 'a\n' });
  deepEqual(files?.get('l'), { mode: '120000', content: 'a.txt' });
  equal(files?.has('README.md'), false);
});

const PIN = '.github/workflows/nibfin-issue.yml';
const ADDED = '.github/workflows/nibfin-extra.yml';
const gitOrRulesetWrites = (h: ReturnType<typeof setup>, from = 0) =>
  h.fake.writes.slice(from).filter((x) => x.includes('/git/') || x.includes('/rulesets'));

test('writeMainFiles writes nothing when main already has the wanted content, with and without a covering ruleset', async () => {
  for (const covered of [false, true]) {
    const h = setup();
    if (covered) h.repo(EXEC).rulesets = [initRuleset()];
    const files = [{ path: PIN, content: 'pinned\n' }];
    await writeMainFiles(h.kit.github, EXEC, files, 'pin');
    const before = h.fake.writes.length;
    const head = h.repo(EXEC).branches.get('main');
    await writeMainFiles(h.kit.github, EXEC, files, 'pin');
    deepEqual(gitOrRulesetWrites(h, before), [], String(covered));
    equal(h.repo(EXEC).branches.get('main'), head, String(covered));
  }
});

test('writeMainFiles changes and adds files by one commit past a covering ruleset, which reads back unchanged', async () => {
  const h = setup();
  const original = initRuleset();
  h.repo(EXEC).rulesets = [structuredClone(original)];
  const start = h.repo(EXEC).branches.get('main') as string;
  await writeMainFiles(
    h.kit.github,
    EXEC,
    [
      { path: PIN, content: 'pinned\n' },
      { path: ADDED, content: 'added\n' },
    ],
    'pin',
  );
  deepEqual(gitOrRulesetWrites(h), [
    `POST /repos/${EXEC}/git/trees`,
    `POST /repos/${EXEC}/git/commits`,
    `PUT /repos/${EXEC}/rulesets/40`,
    `PATCH /repos/${EXEC}/git/refs/heads/main`,
    `PUT /repos/${EXEC}/rulesets/40`,
  ]);
  deepEqual(h.repo(EXEC).rulesets, [original]);
  const head = h.repo(EXEC).branches.get('main') as string;
  deepEqual(h.repo(EXEC).commits.get(head)?.parents, [start]);
  const files = mainFiles(h, EXEC);
  equal(files?.get(PIN)?.content, 'pinned\n');
  equal(files?.get(ADDED)?.content, 'added\n');
  ok(files?.has('README.md'));
});

test('writeMainFiles fast-forwards main directly when no rule covers main', async () => {
  const h = setup();
  await writeMainFiles(h.kit.github, EXEC, [{ path: PIN, content: 'pinned\n' }], 'pin');
  deepEqual(gitOrRulesetWrites(h), [
    `POST /repos/${EXEC}/git/trees`,
    `POST /repos/${EXEC}/git/commits`,
    `PATCH /repos/${EXEC}/git/refs/heads/main`,
  ]);
  equal(h.fake.reads.some((x) => /\/rulesets\//.test(x)), false);
  equal(mainFiles(h, EXEC)?.get(PIN)?.content, 'pinned\n');
});

test('a refused ref update in writeMainFiles names the paths and that main was not written, and restores the ruleset', async () => {
  const h = setup();
  const original = initRuleset();
  h.repo(EXEC).rulesets = [structuredClone(original)];
  const start = h.repo(EXEC).branches.get('main');
  h.fake.failures.set(`PATCH /repos/${EXEC}/git/refs/heads/main`, 422);
  const err = await writeMainFiles(
    h.kit.github,
    EXEC,
    [
      { path: PIN, content: 'pinned\n' },
      { path: ADDED, content: 'added\n' },
    ],
    'pin',
  ).catch((e: Error) => e.message);
  match(
    String(err),
    new RegExp(
      `^o/exec: ${PIN}, ${ADDED} could not be written to main; main was not written: it is still at ${String(start)}; o/exec: fast-forwarding main .* was refused: `,
    ),
  );
  deepEqual(h.repo(EXEC).rulesets, [original]);
  equal(h.repo(EXEC).branches.get('main'), start);
});

test('writeMainFiles removes a file by one commit past a covering ruleset, which reads back unchanged', async () => {
  const h = setup();
  const original = initRuleset();
  h.repo(EXEC).rulesets = [structuredClone(original)];
  // Seeded through a tree write: the fake answers a Contents GET on main from mainFiles first.
  await writeMainFiles(h.kit.github, EXEC, [{ path: ADDED, content: 'added\n' }], 'seed');
  const before = h.fake.writes.length;
  const start = h.repo(EXEC).branches.get('main') as string;
  await writeMainFiles(h.kit.github, EXEC, [{ path: ADDED, delete: true }], 'remove');
  deepEqual(gitOrRulesetWrites(h, before), [
    `POST /repos/${EXEC}/git/trees`,
    `POST /repos/${EXEC}/git/commits`,
    `PUT /repos/${EXEC}/rulesets/40`,
    `PATCH /repos/${EXEC}/git/refs/heads/main`,
    `PUT /repos/${EXEC}/rulesets/40`,
  ]);
  deepEqual(h.repo(EXEC).rulesets, [original]);
  const head = h.repo(EXEC).branches.get('main') as string;
  deepEqual(h.repo(EXEC).commits.get(head)?.parents, [start]);
  const files = mainFiles(h, EXEC);
  equal(files?.has(ADDED), false);
  ok(files?.has('README.md'));
});

test('writeMainFiles writes nothing to remove a file main does not have, with and without a covering ruleset', async () => {
  for (const covered of [false, true]) {
    const h = setup();
    if (covered) h.repo(EXEC).rulesets = [initRuleset()];
    const head = h.repo(EXEC).branches.get('main');
    await writeMainFiles(h.kit.github, EXEC, [{ path: ADDED, delete: true }], 'remove');
    deepEqual(gitOrRulesetWrites(h), [], String(covered));
    equal(h.repo(EXEC).branches.get('main'), head, String(covered));
  }
});

test('writeMainFiles removes a file by a direct fast-forward when no rule covers main', async () => {
  const h = setup();
  await writeMainFiles(h.kit.github, EXEC, [{ path: ADDED, content: 'added\n' }], 'seed');
  const before = h.fake.writes.length;
  const readsBefore = h.fake.reads.length;
  await writeMainFiles(h.kit.github, EXEC, [{ path: ADDED, delete: true }], 'remove');
  deepEqual(gitOrRulesetWrites(h, before), [
    `POST /repos/${EXEC}/git/trees`,
    `POST /repos/${EXEC}/git/commits`,
    `PATCH /repos/${EXEC}/git/refs/heads/main`,
  ]);
  equal(h.fake.reads.slice(readsBefore).some((x) => /\/rulesets\//.test(x)), false);
  equal(mainFiles(h, EXEC)?.has(ADDED), false);
});

test('a failure in writeMainFiles before main is moved names the path and that main was not written, and writes no ruleset', async () => {
  const h = setup();
  h.repo(EXEC).rulesets = [initRuleset()];
  const start = h.repo(EXEC).branches.get('main');
  h.fake.failures.set(`POST /repos/${EXEC}/git/trees`, 422);
  const err = await writeMainFiles(h.kit.github, EXEC, [{ path: PIN, content: 'pinned\n' }], 'pin').catch(
    (e: Error) => e.message,
  );
  match(String(err), new RegExp(`^o/exec: ${PIN} could not be written to main; main was not written: `));
  equal(h.fake.writes.some((x) => x.includes('/rulesets')), false);
  equal(h.repo(EXEC).branches.get('main'), start);
});

test('writeMainFiles changes one file and removes another in one commit', async () => {
  const h = setup();
  h.repo(EXEC).rulesets = [initRuleset()];
  await writeMainFiles(h.kit.github, EXEC, [{ path: ADDED, content: 'added\n' }], 'seed');
  const start = h.repo(EXEC).branches.get('main') as string;
  const before = h.fake.writes.length;
  await writeMainFiles(
    h.kit.github,
    EXEC,
    [
      { path: PIN, content: 'pinned\n' },
      { path: ADDED, delete: true },
    ],
    'mixed',
  );
  equal(gitOrRulesetWrites(h, before).filter((x) => x.endsWith('/git/commits')).length, 1);
  const head = h.repo(EXEC).branches.get('main') as string;
  deepEqual(h.repo(EXEC).commits.get(head)?.parents, [start]);
  const files = mainFiles(h, EXEC);
  equal(files?.get(PIN)?.content, 'pinned\n');
  equal(files?.has(ADDED), false);
});

/**
 * A kit whose branch reads of main, once the ref update was sent, show the previous head for `lag`
 * reads (as while GitHub's branch read trails a ref update), and whose ref update runs `after`
 * once it applied.
 */
function settling(h: ReturnType<typeof setup>, opts: { lag?: number; after?: (fixture: string) => void; fail?: string[] }) {
  const real = h.fake.fetch;
  const repo = h.repo(EXEC);
  let lag = opts.lag ?? 0;
  let previous: string | undefined;
  const tampered: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (opts.fail?.some((p) => decodeURIComponent(pathname).includes(p)))
      return new Response(JSON.stringify({ message: 'boom' }), { status: 500 });
    if (method === 'PATCH' && pathname === `/repos/${EXEC}/git/refs/heads/main`) {
      previous = repo.branches.get('main');
      const out = await real(input, init);
      opts.after?.(repo.branches.get('main') as string);
      return out;
    }
    if (method === 'GET' && pathname === `/repos/${EXEC}/branches/main` && previous !== undefined && lag > 0) {
      lag--;
      const tree = repo.commits.get(previous)?.tree;
      return new Response(JSON.stringify({ commit: { sha: previous, commit: { tree: { sha: tree } } } }));
    }
    return real(input, init);
  };
  return { ...h.kit, github: createGitHub(() => 'tok', tampered) };
}

const commitOn = (h: ReturnType<typeof setup>, sha: string, tree: string, parents: string[], message: string) =>
  h.repo(EXEC).commits.set(sha, { tree, parents, message, author: { name: 'Mallory', login: 'mallory' } });

test('main is re-read until it shows the fixture commit when the branch read lags the fast-forward', async () => {
  const h = setup();
  const before = h.kit.now();
  const out = await writeFixtureContent(settling(h, { lag: 3 }), EXEC, A.files);
  equal(out.commit, h.repo(EXEC).branches.get('main'));
  equal(h.kit.now() - before, 3 * 2000);
  equal(h.fake.reads.some((p) => p.includes('/compare/') || p.includes(`/repos/${EXEC}/commits/`)), false);
});

test('a write that settles at once costs no extra read or time', async () => {
  const h = setup();
  const before = h.kit.now();
  await writeFixtureContent(h.kit, EXEC, A.files);
  equal(h.kit.now(), before);
  equal(h.fake.reads.filter((p) => p === `/repos/${EXEC}/branches/main`).length, 2);
});

const FIELDS = (fixture: string) => new RegExp(`${EXEC}: main did not settle on the fixture commit ${fixture} \\(tree [0-9a-f]+\\) after 16 reads over 30 s; main's head as last read is `);

test('main moved past the fixture commit: the error names the head, its parents, message and author and the later write', async () => {
  const h = setup();
  const kit = settling(h, {
    after: (fixture) => {
      commitOn(h, 'cafter', BASE_TREE, [fixture], 'later write');
      h.repo(EXEC).branches.set('main', 'cafter');
    },
  });
  const err = String(await writeFixtureContent(kit, EXEC, A.files).catch((e: Error) => e.message));
  const fixture = /fixture commit (c\d+)/.exec(err)?.[1] as string;
  match(err, FIELDS(fixture));
  match(err, new RegExp(`is cafter \\(tree ${BASE_TREE}\\), parents ${fixture}, "later write" by Mallory \\[mallory\\] at `));
  match(err, /the fixture commit is an ancestor of main's head \(compare: ahead, ahead_by 1, behind_by 0\)/);
  match(err, /main moved past the fixture commit: a later write on top of it/);
});

test('main on a foreign commit: the error says the fixture commit is not an ancestor and names a foreign write', async () => {
  const h = setup();
  const kit = settling(h, {
    after: () => {
      commitOn(h, 'cforeign', BASE_TREE, ['c0'], 'foreign write');
      h.repo(EXEC).branches.set('main', 'cforeign');
    },
  });
  const err = String(await writeFixtureContent(kit, EXEC, A.files).catch((e: Error) => e.message));
  match(err, FIELDS(/fixture commit (c\d+)/.exec(err)?.[1] as string));
  match(err, /is cforeign \(tree .*parents c0, "foreign write" by Mallory \[mallory\]/);
  match(err, /the fixture commit is not an ancestor of main's head \(compare: diverged/);
  match(err, /a foreign write; find the writer of that commit/);
});

test("main stuck at the old head: the error names the fixture commit's parent case", async () => {
  const h = setup();
  const err = String(await writeFixtureContent(settling(h, { lag: Infinity }), EXEC, A.files).catch((e: Error) => e.message));
  match(err, FIELDS(/fixture commit (c\d+)/.exec(err)?.[1] as string));
  match(err, /is c0 \(tree .*\), parents none, "" by fake-author at /);
  match(err, /the fixture commit is not an ancestor of main's head \(compare: behind/);
  match(err, /main is still behind, at the fixture commit's parent: the branch read lagged or the ref update did not apply/);
});

test('when the commit and compare reads fail the error says so and keeps the mismatch', async () => {
  const h = setup();
  const err = String(
    await writeFixtureContent(settling(h, { lag: Infinity, fail: ['/commits/', '/compare/'] }), EXEC, A.files).catch(
      (e: Error) => e.message,
    ),
  );
  match(err, /main did not settle on the fixture commit c\d+ .*after 16 reads over 30 s; main's head as last read is c0 /);
  match(err, /reading main's head c0 failed: .*boom/);
  match(err, /reading the comparison of c\d+ with c0 failed: .*boom/);
  match(err, /main is still behind/);
});

test('an abort during the wait ends it with the abort reason', async () => {
  const h = setup();
  const kit = settling(h, { lag: Infinity });
  h.abort('budget over');
  await rejects(writeFixtureContent(kit, EXEC, A.files), /budget over/);
});
