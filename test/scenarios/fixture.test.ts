import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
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
import { project } from '../../scenarios/lib/containers.ts';
import type { Projection } from '../../scenarios/lib/containers.ts';
import type { FixtureState } from '../../scenarios/lib/fixture.ts';
import {
  localRunners,
  recordRunnerEvent,
  registrationUser,
  runnerSlot,
  setSlotServices,
  slotsOf,
  withRunnerHistory,
} from '../../scenarios/lib/runners.ts';
import type { RunnerEvent } from '../../scenarios/lib/runners.ts';
import { DEADLINE } from '../../scenarios/lib/waits.ts';
import { createGitHub } from '../../src/host/github.ts';
import type { FakeRuleset } from '../host/fakes.ts';
import { EXEC, PEER, BASE_TREE, mainFiles, runner, setup } from './kit.ts';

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

test('registrationUser reads the User ID after the host ID, and nothing from older or other names', () => {
  equal(registrationUser('ip-10-0-128-241-ca1872b2-u333159609-claude-1'), 333159609);
  equal(registrationUser('ca1872b2-u127829492-claude-2'), 127829492);
  equal(registrationUser('myhost-1a2b3c4d-claude-1'), undefined);
  equal(registrationUser('ip-10-0-128-241-ca1872b2-claude-1'), undefined);
  equal(registrationUser('claude-1'), undefined);
  equal(registrationUser('myhost-u12-claude-1'), undefined);
  equal(registrationUser('x-u1-codex-1'), undefined);
  equal(registrationUser('ca1872b2-u0-claude-1'), undefined);
});

test('slotsOf lists claude-1 to claude-<count>', () => {
  deepEqual(slotsOf(2), ['claude-1', 'claude-2']);
  deepEqual(slotsOf(4), ['claude-1', 'claude-2', 'claude-3', 'claude-4']);
});

test('localRunners resolves host-style names to both slots and fails on any other set, listing what it saw', async () => {
  const h = setup();
  deepEqual(
    (await localRunners(h.kit.github, EXEC, 2)).map((r) => [r.slot, r.name]),
    [
      ['claude-1', 'myhost-1a2b3c4d-claude-1'],
      ['claude-2', 'myhost-1a2b3c4d-claude-2'],
    ],
  );
  const sets = {
    missing: [runner(1, 'claude-1')],
    third: [runner(1, 'claude-1'), runner(2, 'claude-2'), runner(3, 'claude-3')],
    duplicated: [runner(1, 'claude-1'), { ...runner(2, 'claude-1'), name: 'otherhost-99999999-claude-1' }],
    unmatched: [runner(1, 'claude-1'), { id: 2, name: 'claude-2', status: 'online', busy: false }],
  };
  for (const [what, list] of Object.entries(sets)) {
    h.repo(EXEC).runners = list;
    const err = await localRunners(h.kit.github, EXEC, 2).catch((e: Error) => e.message);
    match(String(err), /expected exactly 2 runner registrations ending in -claude-1, -claude-2; saw /, what);
    for (const r of list) ok(String(err).includes(r.name), `${what}: lists ${r.name}`);
  }
});

test('localRunners with a count of four expects claude-1 to claude-4, in slot order', async () => {
  const h = setup({ runners: 4 });
  h.repo(EXEC).runners.reverse();
  deepEqual(
    (await localRunners(h.kit.github, EXEC, 4)).map((r) => r.slot),
    ['claude-1', 'claude-2', 'claude-3', 'claude-4'],
  );
  const err = await localRunners(h.kit.github, EXEC, 2).catch((e: Error) => e.message);
  match(String(err), /expected exactly 2 runner registrations ending in -claude-1, -claude-2; saw .*claude-4/);
  h.repo(EXEC).runners = [runner(1, 'claude-1'), runner(2, 'claude-2'), runner(3, 'claude-3')];
  match(
    String(await localRunners(h.kit.github, EXEC, 4).catch((e: Error) => e.message)),
    /expected exactly 4 runner registrations ending in -claude-1, -claude-2, -claude-3, -claude-4; saw /,
  );
});

test('prepareFixture waits for every Runner the nibfin step added, not only two', async () => {
  const h = setup({ runners: 4 });
  h.repo(EXEC).runners[3] = runner(4, 'claude-4', { busy: true });
  const err = await prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }).catch(
    (e: Error) => e.message,
  );
  match(String(err), /^Runners not online and idle: claude-4 \(registration myhost-1a2b3c4d-claude-4\) is online and busy/);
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

function systemctlHost(states: Record<string, string>, fail?: string) {
  const calls: { argv: string[]; env?: Record<string, string> }[] = [];
  const exec = async (argv: string[], options?: { env?: Record<string, string> }) => {
    calls.push({ argv, env: options?.env });
    const unit = argv.at(-1) ?? '';
    if (argv[2] === 'is-active') return { code: 0, stdout: `${states[unit] ?? 'active'}\n`, stderr: '' };
    if (unit === fail) return { code: 5, stdout: '', stderr: 'Unit not loaded.' };
    if (argv[2] === 'stop') states[unit] = 'inactive';
    if (argv[2] === 'start') states[unit] = 'active';
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, exec, states };
}

test('setSlotServices stops and starts the named slots only, with the user runtime directory, and reads them back', async () => {
  const host = systemctlHost({});
  await setSlotServices(host.exec, { XDG_RUNTIME_DIR: '/run/user/1001' }, 'stop', ['claude-3', 'claude-4']);
  deepEqual(
    host.calls.map((c) => c.argv.join(' ')),
    [
      'systemctl --user stop nibfin-runner-claude-3.service',
      'systemctl --user stop nibfin-runner-claude-4.service',
      'systemctl --user is-active nibfin-runner-claude-3.service',
      'systemctl --user is-active nibfin-runner-claude-4.service',
    ],
  );
  ok(host.calls.every((c) => c.env?.XDG_RUNTIME_DIR === '/run/user/1001'));
  await setSlotServices(host.exec, { XDG_RUNTIME_DIR: '/run/user/1001' }, 'start', ['claude-3', 'claude-4']);
  deepEqual(host.states, {
    'nibfin-runner-claude-3.service': 'active',
    'nibfin-runner-claude-4.service': 'active',
  });
});

test('setSlotServices fails naming a unit whose command failed or that reads back in the wrong state', async () => {
  const failing = systemctlHost({}, 'nibfin-runner-claude-4.service');
  await rejects(
    setSlotServices(failing.exec, {}, 'stop', ['claude-3', 'claude-4']),
    /^Error: systemctl --user stop nibfin-runner-claude-4\.service exited 5: Unit not loaded\.$/,
  );
  const stuck = systemctlHost({});
  const exec = async (argv: string[], options?: { env?: Record<string, string> }) =>
    argv[2] === 'is-active' && argv[3] === 'nibfin-runner-claude-3.service'
      ? { code: 0, stdout: 'deactivating\n', stderr: '' }
      : stuck.exec(argv, options);
  await rejects(
    setSlotServices(exec, {}, 'stop', ['claude-3', 'claude-4']),
    /^Error: after systemctl --user stop: nibfin-runner-claude-3\.service is deactivating$/,
  );
});

const runnerReads = (h: ReturnType<typeof setup>) =>
  h.fake.reads.filter((r) => r === `/repos/${EXEC}/actions/runners`).length;

test('a busy or offline Runner that becomes online and idle within the quiesce deadline lets prepareFixture continue', async () => {
  for (const state of [{ busy: true }, { status: 'offline' }]) {
    const h = setup();
    h.repo(EXEC).runners = [runner(1, 'claude-1'), runner(2, 'claude-2', state)];
    let sleeps = 0;
    const kit = {
      ...h.kit,
      sleep: async (ms: number) => {
        await h.kit.sleep(ms);
        if (++sleeps === 3) h.repo(EXEC).runners = [runner(1, 'claude-1'), runner(2, 'claude-2')];
      },
    };
    await prepareFixture(kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] });
    // Four reads while waiting, then one for the provider check (R8.27).
    equal(runnerReads(h), 5, JSON.stringify(state));
    ok(h.fake.writes.length > 0);
    ok(
      h.logs.some((l) => /waiting for the Runners: .*claude-2 \(registration myhost-1a2b3c4d-claude-2\)/.test(l)),
      h.logs.join('\n'),
    );
  }
});

test('a Runner still busy or offline when the quiesce deadline ends fails before any write, naming its slot, registration and the time waited', async () => {
  for (const state of [{ busy: true }, { status: 'offline' }]) {
    const h = setup();
    h.repo(EXEC).runners = [runner(1, 'claude-1'), runner(2, 'claude-2', state)];
    const err = await prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }).catch(
      (e: Error) => e.message,
    );
    match(
      String(err),
      /^Runners not online and idle: claude-2 \(registration myhost-1a2b3c4d-claude-2\) is (offline|online and busy) \(after waiting 900 s\)$/,
    );
    equal(h.kit.now(), DEADLINE.quiesce);
    ok(runnerReads(h) > 1);
    deepEqual(h.fake.writes, []);
  }
});

test('a wrong set of Runner registrations fails prepareFixture at once, without waiting or writing', async () => {
  const h = setup();
  h.repo(EXEC).runners = [runner(1, 'claude-1')];
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /expected exactly 2 runner registrations ending in -claude-1, -claude-2/,
  );
  equal(runnerReads(h), 1);
  equal(h.kit.now(), 0);
  deepEqual(h.fake.writes, []);
});

test('an abort during the Runner wait ends it with the abort reason and no write', async () => {
  const h = setup();
  h.repo(EXEC).runners = [runner(1, 'claude-1'), runner(2, 'claude-2', { busy: true })];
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
      ['.nibfin.json', { mode: '100644', content: '{}' }],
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

test('preparing the peer reads the Runners from the execution sandbox only', async () => {
  const h = setup({ peerRulesets: 'upgrade' });
  await prepareFixture(h.kit, PEER, { files: [] });
  ok(h.fake.reads.includes(`/repos/${EXEC}/actions/runners`));
  equal(h.fake.reads.includes(`/repos/${PEER}/actions/runners`), false);
});

test('clearLibraryVariables removes only the library variables, writes nothing when none is set, and reports what stays', async () => {
  const h = setup();
  const r = h.repo(EXEC);
  r.variables.push('NIBFIN_CONTAINER_LIMITS', 'NIBFIN_MEMORY', 'NIBFIN_INIT_OWNED');
  r.variableValues.set('NIBFIN_MEMORY', '1024g');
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
  r.variables.push('NIBFIN_CONTAINER_LIMITS', 'NIBFIN_MODEL', 'NIBFIN_INIT_OWNED');
  r.variableValues.set('NIBFIN_MODEL', 'opus');
  await prepareFixture(h.kit, EXEC, {
    files: [{ path: 'a.txt', content: 'a\n' }],
    variables: { NIBFIN_MODEL: 'haiku', NIBFIN_MEMORY: '1024g' },
  });
  deepEqual([...r.variables].sort(), ['NIBFIN_INIT_OWNED', 'NIBFIN_MEMORY', 'NIBFIN_MODEL']);
  deepEqual([r.variableValues.get('NIBFIN_MODEL'), r.variableValues.get('NIBFIN_MEMORY')], ['haiku', '1024g']);
  const w = h.fake.writes;
  ok(
    w.indexOf(`DELETE /repos/${EXEC}/actions/variables/NIBFIN_CONTAINER_LIMITS`) <
      w.indexOf(`PATCH /repos/${EXEC}/git/refs/heads/main`),
  );
});

test('open Issues are closed as not planned; running Job containers are waited for on events', async () => {
  const h = setup({ respond: (argv) => (argv[1] === 'ps' ? { stdout: 'abc123\n' } : undefined) });
  h.repo(EXEC).issues.push({ number: 4, node_id: 'I4', state: 'open' }, { number: 5, node_id: 'I5', state: 'closed' });
  const done = prepareFixture(h.kit, EXEC, { files: [] });
  for (let i = 0; i < 50 && !h.calls.some((c) => c.argv[1] === 'ps'); i++) await new Promise((r) => setImmediate(r));
  h.events.emit(JSON.stringify({ Status: 'died', ID: 'abc123', Type: 'container' }));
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
    files: [{ path: '.nibfin.json', content: '{"tools":{}}\n' }],
    variables: { NIBFIN_MODEL: 'haiku' },
    ruleset: approvalRuleset(),
  };
  const b: FixtureState = { files: [], variables: { NIBFIN_CONTAINER_LIMITS: 'off' } };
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
  deepEqual(state(ab[1]), [BASE_TREE, ['NIBFIN_CONTAINER_LIMITS=off'], []]);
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
const PRECONDITION = 'o/exec: expected exactly 2 runner registrations ending in -claude-1, -claude-2; saw x-claude-2 (online)';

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
    /^run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it, so this scenario's checks were not reached: claude-1 after the public runner add in collaborator-register: replaced .*; next step: fix the cause named there \(the next run starts from the reset sandboxes, Proposal R8\.19\); this scenario's precondition: o\/exec: expected exactly 2 runner registrations .*saw x-claude-2 \(online\)$/,
  );
  equal(err.cause, original);
});

test('a later Runner precondition failure after a restored loss is still run state naming the loss and the recorded restore', async () => {
  const err = await historyError([LOST, RESTORED]);
  match(
    err.message,
    /^run state: an earlier scenario changed the Owner's Runners \(claude-1 after the public runner add in collaborator-register: [^)]*\(id 1\)\); a restore was recorded after it \(the Owner's slots were restored after collaborator-private: missing: claude-1\), yet this scenario's Runner precondition still fails, so its checks were not reached; next step: check the Runner set the restore left and the cause named in the earlier scenario; this scenario's precondition: o\/exec: expected exactly 2 /,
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
  h.repo(EXEC).runners = [runner(2, 'claude-2')];
  recordRunnerEvent(h.kit.github, LOST);
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /^Error: run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it, so this scenario's checks were not reached: claude-1 after the public runner add in collaborator-register: .*this scenario's precondition: o\/exec: expected exactly 2 runner registrations ending in -claude-1, -claude-2/,
  );
  deepEqual(h.fake.writes, []);
});

/** An inspect document for a Job container, with only the fields the projection reads. */
const inspectDoc = (o: { issue?: string; runId?: string; runRepo?: string; startedAt?: string }) =>
  JSON.stringify([
    {
      ImageName: 'ghcr.io/taco3064/nibfin@sha256:abc',
      Config: {
        Env: [
          'NIBFIN_GITHUB_TOKEN=sandbox-token-value',
          ...(o.runId ? [`NIBFIN_RUN_ID=${o.runId}`] : []),
          ...(o.runRepo ? [`NIBFIN_RUN_REPO=${o.runRepo}`] : []),
        ],
        Labels: {
          'io.github.taco3064.nibfin.repo': EXEC,
          ...(o.issue ? { 'io.github.taco3064.nibfin.issue': o.issue } : {}),
        },
      },
      State: o.startedAt ? { StartedAt: o.startedAt } : {},
    },
  ]);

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
    { id: 11, name: 'Nibfin · o/exec#4 · route', status: 'queued' },
    { id: 12, name: 'Nibfin · o/exec#4 · shape', status: 'in_progress' },
    { id: 13, name: 'CI', status: 'completed' },
  );
  // Run 12 finishes while run 11's cancel is sent, so its own cancel answers 409.
  h.fake.onCancel = (repo, id) => {
    if (id === 11) (repo.runs.find((r) => r.id === 12) as { status: string }).status = 'completed';
  };
  const done = prepareFixture(h.kit, EXEC, { files: [] });
  await tick(h);
  h.events.emit(JSON.stringify({ Status: 'died', ID: 'abc123', Type: 'container' }));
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
  ok(h.logs.includes(`${EXEC}: cancel requested for workflow run 11 (Nibfin · o/exec#4 · route, queued)`), h.logs.join('\n'));
  ok(
    h.logs.some((l) =>
      l.startsWith(`${EXEC}: cancel requested for workflow run 12 (Nibfin · o/exec#4 · shape, in_progress); GitHub answered 409: `),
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
  await rejects(quiesceContainers(h.kit, EXEC, 50, 10), /POST \/repos\/o\/exec\/actions\/runs\/12\/cancel returned 404: Not Found/);
  equal(h.calls.some((c) => c.argv[1] === 'ps'), false);
});

test('containers that end before the force interval get no force-cancel', async () => {
  const h = setup({ respond: (argv) => (argv[1] === 'ps' ? { stdout: 'abc123\n' } : undefined) });
  h.repo(EXEC).runs.push({ id: 11, name: 'Nibfin · o/exec#4 · shape', status: 'in_progress' });
  const done = quiesceContainers(h.kit, EXEC, 5_000, 2_000);
  await tick(h);
  h.events.emit(JSON.stringify({ Status: 'died', ID: 'abc123', Type: 'container' }));
  await done;
  deepEqual(h.fake.writes, [`POST /repos/${EXEC}/actions/runs/11/cancel`]);
});

test('at the deadline the quiesce force-cancels once the runs that ignored the cancel and names each remaining container', async () => {
  const started = Date.parse('2026-11-29T10:00:00.000000000Z');
  const h = setup({
    respond: (argv) => {
      if (argv[1] === 'ps') return { stdout: 'abc123abc123abc123\ndef456\nfff789\nccc000\n' };
      if (argv[1] !== 'container') return undefined;
      const id = argv.at(-1);
      if (id === 'abc123abc123abc123')
        return {
          stdout: inspectDoc({ issue: '7', runId: '11', runRepo: EXEC, startedAt: '2026-11-29T10:00:00.123456789Z' }),
        };
      if (id === 'fff789') return { stdout: inspectDoc({ runId: '99', runRepo: EXEC }) };
      if (id === 'ccc000') return { stdout: inspectDoc({ issue: '8', runId: '11; rm', runRepo: EXEC }) };
      return { code: 125, stderr: 'no such container' };
    },
  });
  h.repo(EXEC).runs.push(
    { id: 11, name: 'Nibfin · o/exec#7 · shape sandbox-token-value', status: 'in_progress' },
    { id: 12, name: 'Nibfin · o/exec#7 · route', status: 'queued' },
  );
  // Run 12 obeys the plain cancel; run 11 ignores it.
  h.fake.onCancel = (repo, id, force) => {
    if (id === 12 && !force) (repo.runs.find((r) => r.id === 12) as { status: string }).status = 'completed';
  };
  const kit = { ...h.kit, now: () => started + (17 * 60 + 3) * 1000 };
  const err = await quiesceContainers(kit, EXEC, 60, 20).catch((e: Error) => e.message);
  deepEqual(
    h.fake.writes.filter((w) => w.includes('/actions/runs/')),
    [
      `POST /repos/${EXEC}/actions/runs/12/cancel`,
      `POST /repos/${EXEC}/actions/runs/11/cancel`,
      `POST /repos/${EXEC}/actions/runs/11/force-cancel`,
    ],
  );
  ok(h.logs.includes(`${EXEC}: force-cancel requested for workflow run 11 (Nibfin · o/exec#7 · shape sandbox-token-value, in_progress)`));
  const msg = String(err);
  ok(msg.startsWith(`timed out after 0 s waiting for the earlier Job containers of ${EXEC} to end (4 container(s)): `), msg);
  ok(
    msg.includes(`abc123abc123: Issue #7, run 11 of ${EXEC}, "Nibfin · o/exec#7 · shape [secret value removed by nibfin-e2e]" (in_progress), running 17 min 03 s`),
    msg,
  );
  ok(msg.includes('def456: already gone when inspected'), msg);
  match(msg, new RegExp(`fff789: Issue unread, run 99 of ${EXEC}, run name and status unread: .*404.*, running time unread`));
  ok(msg.includes('ccc000: Issue #8, run 11; rm of o/exec, run name and status unread: the container names no valid run id and repository'), msg);
  ok(msg.endsWith('; cancel requested for runs 12, 11; force-cancel for 11'), msg);
  equal(msg.includes('sandbox-token-value'), false);
  equal(h.events.open, 0);
});

/**
 * A podman whose `ps` lists `ids` until each one's `podman rm` was called (a removal in `stays`
 * leaves its container listed), with `inspect` giving each id's document from `docs`.
 */
function removalPodman(
  ids: string[],
  docs: Record<string, Partial<{ stdout: string; code: number; stderr: string }>>,
  rm: (id: string) => Partial<{ stdout: string; code: number; stderr: string }> = () => ({ stdout: '' }),
  stays: string[] = [],
) {
  const removed = new Set<string>();
  return (argv: string[]) => {
    if (argv[1] === 'ps') return { stdout: ids.filter((id) => !removed.has(id)).map((id) => `${id}\n`).join('') };
    if (argv[1] === 'rm') {
      const id = argv.at(-1) as string;
      if (!stays.includes(id)) removed.add(id);
      return rm(id);
    }
    if (argv[1] === 'container') return docs[argv.at(-1) as string] ?? { code: 125, stderr: 'no such container' };
    return undefined;
  };
}

const rmCalls = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.argv[1] === 'rm').map((c) => c.argv.join(' '));

test('a Job container whose run is completed is removed, logged with its Issue, run, stage and running time, and the quiesce returns', async () => {
  const started = Date.parse('2026-11-29T10:00:00Z');
  const h = setup({
    respond: removalPodman(['abc123abc123abc123'], {
      abc123abc123abc123: {
        stdout: inspectDoc({ issue: '1296', runId: '46', runRepo: EXEC, startedAt: '2026-11-29T10:00:00Z' }),
      },
    }),
  });
  h.repo(EXEC).runs.push({ id: 46, name: 'Nibfin · o/exec#1296 · shape sandbox-token-value', status: 'completed' });
  const kit = { ...h.kit, now: () => started + (30 * 60 + 44) * 1000 };
  // No `died` event is emitted: the read-back alone decides that the container ended.
  await quiesceContainers(kit, EXEC, 60_000, 20_000);
  deepEqual(rmCalls(h), ['podman rm --force abc123abc123abc123']);
  equal(h.calls.filter((c) => c.argv[1] === 'ps').length, 2);
  ok(
    h.logs.includes(
      `${EXEC}: ended Job container abc123abc123: Issue #1296, run 46 of ${EXEC}, "Nibfin · o/exec#1296 · shape [secret value removed by nibfin-e2e]" (completed), running 30 min 44 s with podman rm --force, its run being completed`,
    ),
    h.logs.join('\n'),
  );
  ok(!h.logs.some((l) => l.includes('waiting for')), h.logs.join('\n'));
  ok(!h.logs.join('\n').includes('sandbox-token-value'));
  equal(h.events.open, 0);
});

test('only the completed run\'s container is removed; the unfinished one is still waited for', async () => {
  const h = setup({
    respond: removalPodman(['aaa111', 'bbb222'], {
      aaa111: { stdout: inspectDoc({ issue: '3', runId: '31', runRepo: EXEC }) },
      bbb222: { stdout: inspectDoc({ issue: '4', runId: '32', runRepo: EXEC }) },
    }),
  });
  h.repo(EXEC).runs.push(
    { id: 31, name: 'Nibfin · o/exec#3 · deliver', status: 'completed' },
    { id: 32, name: 'Nibfin · o/exec#4 · shape', status: 'in_progress' },
  );
  const done = quiesceContainers(h.kit, EXEC, 5_000, 2_000);
  for (let i = 0; i < 200 && !h.logs.some((l) => l.includes('waiting for')); i++) await new Promise((r) => setImmediate(r));
  h.events.emit(JSON.stringify({ Status: 'died', ID: 'bbb222', Type: 'container' }));
  await done;
  deepEqual(rmCalls(h), ['podman rm --force aaa111']);
  ok(h.logs.includes(`${EXEC}: waiting for 1 Job container(s) to end`), h.logs.join('\n'));
});

test('an unfinished run\'s container is not removed and still times out with the existing message', async () => {
  const h = setup({
    respond: removalPodman(['abc123'], { abc123: { stdout: inspectDoc({ issue: '7', runId: '11', runRepo: EXEC }) } }),
  });
  h.repo(EXEC).runs.push({ id: 11, name: 'Nibfin · o/exec#7 · shape', status: 'in_progress' });
  const err = await quiesceContainers(h.kit, EXEC, 60, 20).catch((e: Error) => e.message);
  deepEqual(rmCalls(h), []);
  const msg = String(err);
  ok(msg.startsWith(`timed out after 0 s waiting for the earlier Job containers of ${EXEC} to end (1 container(s)): abc123: Issue #7, run 11 of ${EXEC}, "Nibfin · o/exec#7 · shape" (in_progress), running time unread; `), msg);
  ok(msg.endsWith('; cancel requested for runs 11; force-cancel for 11'), msg);
  ok(!msg.includes('podman rm'), msg);
});

test('a container whose run cannot be read, or whose inspect gives no projection, is not removed and is still waited for', async () => {
  const h = setup({
    respond: removalPodman(['fff789', 'eee000', 'ddd111'], {
      fff789: { stdout: inspectDoc({ issue: '5', runId: '99', runRepo: EXEC }) },
      eee000: { stdout: inspectDoc({ issue: '6' }) },
      ddd111: { stdout: 'not json' },
    }),
  });
  const err = await quiesceContainers(h.kit, EXEC, 60, 20).catch((e: Error) => e.message);
  deepEqual(rmCalls(h), []);
  const msg = String(err);
  ok(msg.includes('(3 container(s))'), msg);
  match(msg, /fff789: Issue #5, run 99 of o\/exec, run name and status unread: .*404/);
  ok(msg.includes('eee000: Issue #6, run unread, run name and status unread: the container names no run'), msg);
  ok(msg.includes('ddd111: already gone when inspected'), msg);
});

test('a removal that leaves the container running is named in the timeout with the podman error', async () => {
  const h = setup({
    respond: removalPodman(
      ['abc123', 'bcd234'],
      {
        abc123: { stdout: inspectDoc({ issue: '7', runId: '11', runRepo: EXEC }) },
        bcd234: { stdout: inspectDoc({ issue: '8', runId: '12', runRepo: EXEC }) },
      },
      (id) => (id === 'abc123' ? { code: 2, stderr: 'Error: cannot remove container abc123: device busy\n' } : { stdout: '' }),
      ['abc123', 'bcd234'],
    ),
  });
  h.repo(EXEC).runs.push(
    { id: 11, name: 'Nibfin · o/exec#7 · shape', status: 'completed' },
    { id: 12, name: 'Nibfin · o/exec#8 · route', status: 'completed' },
  );
  const err = await quiesceContainers(h.kit, EXEC, 60, 20).catch((e: Error) => e.message);
  // Removed once after the list and once more before the force-cancel.
  deepEqual(rmCalls(h), [
    'podman rm --force abc123',
    'podman rm --force bcd234',
    'podman rm --force abc123',
    'podman rm --force bcd234',
  ]);
  const msg = String(err);
  ok(msg.startsWith(`timed out after 0 s waiting for the earlier Job containers of ${EXEC} to end (2 container(s)): `), msg);
  ok(
    msg.includes(
      `abc123: Issue #7, run 11 of ${EXEC}, "Nibfin · o/exec#7 · shape" (completed), running time unread, podman rm --force failed: exited 2: Error: cannot remove container abc123: device busy`,
    ),
    msg,
  );
  ok(msg.includes('bcd234: Issue #8, run 12 of o/exec, "Nibfin · o/exec#8 · route" (completed), running time unread, podman rm --force failed: exited 0 but the container is still running'), msg);
  ok(msg.endsWith('; cancel requested for runs none; force-cancel for none'), msg);
  ok(!h.logs.some((l) => l.includes('ended Job container')), h.logs.join('\n'));
});

test('a container already gone at removal ("no such container") counts as ended and gives no error', async () => {
  const h = setup({
    respond: removalPodman(['abc123'], { abc123: { stdout: inspectDoc({ issue: '7', runId: '11', runRepo: EXEC }) } }, () => ({
      code: 1,
      stderr: 'Error: no such container abc123\n',
    })),
  });
  h.repo(EXEC).runs.push({ id: 11, name: 'Nibfin · o/exec#7 · shape', status: 'completed' });
  await quiesceContainers(h.kit, EXEC, 60, 20);
  deepEqual(rmCalls(h), ['podman rm --force abc123']);
  ok(h.logs.some((l) => l.startsWith(`${EXEC}: ended Job container abc123: Issue #7, run 11 of ${EXEC}`)), h.logs.join('\n'));
});

test('a failed read-back after the removal keeps the container and names the podman ps error at the deadline', async () => {
  let ps = 0;
  const h = setup({
    respond: (argv) => {
      if (argv[1] === 'ps') return ++ps === 1 ? { stdout: 'abc123\n' } : { code: 125, stderr: 'cannot connect to Podman' };
      if (argv[1] === 'container') return { stdout: inspectDoc({ issue: '7', runId: '11', runRepo: EXEC }) };
      return undefined;
    },
  });
  h.repo(EXEC).runs.push({ id: 11, name: 'Nibfin · o/exec#7 · shape', status: 'completed' });
  const msg = String(await quiesceContainers(h.kit, EXEC, 60, 20).catch((e: Error) => e.message));
  ok(msg.includes('(1 container(s))'), msg);
  ok(msg.includes('podman rm --force failed: the read-back failed: podman ps exited 125: cannot connect to Podman'), msg);
});

test('describeRemaining marks every field it cannot read as unread', () => {
  equal(
    describeRemaining({ id: '0123456789abcdef', projection: project([{}]), run: { error: 'the container names no run' } }, 0),
    '0123456789ab: Issue unread, run unread, run name and status unread: the container names no run, running time unread',
  );
  equal(
    describeRemaining(
      {
        id: 'abc',
        projection: { ...(project([{}]) as Projection), issue: '3', runId: '5', runRepo: 'o/r', startedAt: '1970-01-01T00:00:00Z' },
        run: { name: 'Nibfin · o/r#3 · deliver', status: 'in_progress' },
      },
      2 * 3600_000 + 5_000,
    ),
    'abc: Issue #3, run 5 of o/r, "Nibfin · o/r#3 · deliver" (in_progress), running 2 h 00 min 05 s',
  );
  equal(
    quiesceTimeout('o/r', 900_000, [], [], [], 0),
    'timed out after 900 s waiting for the earlier Job containers of o/r to end (0 container(s)): ; cancel requested for runs none; force-cancel for none',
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
