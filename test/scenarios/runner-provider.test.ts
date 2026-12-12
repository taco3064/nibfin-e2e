// Setting, checking and restoring the Runner slots of nibfin-host (Proposal R4.17, R5.79, R8.26, R8.27).
import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { prepareFixture } from '../../scenarios/lib/fixture.ts';
import {
  changeHostSettings,
  requireProvider,
  restoreOwnerSlots,
  setRunnerProvider,
  slotsToClaude,
  withClaudeSlots,
  withJobMemory,
  withModel,
  withProviderSlots,
  withRestoredSettings,
  hostDir,
} from '../../scenarios/lib/runner-env.ts';
import { hostContainer, hostUnit, recordRunnerEvent, restartHost, withRunnerHistory } from '../../scenarios/lib/runners.ts';
import { EXEC, setup } from './kit.ts';

test('withProviderSlots writes the station form with that provider alone and keeps its model, the limits, other fields and the order', () => {
  const settings = {
    worker: 'https://w',
    providers: { codex: { slots: 1 }, claude: { slots: 2, model: 'haiku' } },
    limits: { enabled: false },
    later: { added: true },
  };
  const next = withProviderSlots(settings, 'scripted', 2);
  equal(JSON.stringify(next), '{"worker":"https://w","providers":{"scripted":{}},"limits":{"enabled":false},"later":{"added":true},"slots":2}');
  equal(
    JSON.stringify(withProviderSlots(settings, 'claude', 4)),
    '{"worker":"https://w","providers":{"claude":{"model":"haiku"}},"limits":{"enabled":false},"later":{"added":true},"slots":4}',
  );
  equal(settings.providers.claude.slots, 2, 'the input is not changed');
  throws(() => withProviderSlots({}, 'claude', 1), /settings\.json has no providers object/);
});

test('withModel sets and removes one provider\'s model and keeps everything else and the order', () => {
  const settings = { worker: 'w', providers: { codex: { slots: 1, model: 'c' }, claude: { slots: 2, later: 1 } }, limits: { enabled: false } };
  const set = withModel(settings, 'claude', 'sonnet');
  equal(
    JSON.stringify(set),
    '{"worker":"w","providers":{"codex":{"slots":1,"model":"c"},"claude":{"slots":2,"later":1,"model":"sonnet"}},"limits":{"enabled":false}}',
  );
  equal(JSON.stringify(withModel(set, 'claude', undefined)), JSON.stringify(settings));
  equal(JSON.stringify(withModel(settings, 'claude', undefined)), JSON.stringify(settings));
  throws(() => withModel(settings, 'scripted', 'x'), /settings\.json has no provider scripted/);
});

test('withJobMemory sets jobMemory, or replaces it, and keeps everything else and the order', () => {
  const settings = { slots: 2, jobMemory: '3g', worker: 'w' };
  equal(JSON.stringify(withJobMemory(settings, '1024g')), '{"slots":2,"jobMemory":"1024g","worker":"w"}');
  equal(JSON.stringify(withJobMemory({ worker: 'w' }, '1024g')), '{"worker":"w","jobMemory":"1024g"}');
  equal(settings.jobMemory, '3g', 'the input is not changed');
});

test('the user id must be a positive integer before it forms a unit name or a path', () => {
  equal(hostUnit(7), 'nibfin-host-7-e2e.service');
  equal(hostUnit(7, 'e2e'), 'nibfin-host-7-e2e.service');
  deepEqual([hostContainer(7), hostContainer(7, ''), hostContainer(7, 'x')], ['nibfin-host-7-e2e', 'nibfin-host-7', 'nibfin-host-7-x']);
  const env = { XDG_DATA_HOME: '/d' };
  deepEqual([hostDir(env, 7), hostDir(env, 7, '')], ['/d/nibfin/host/7-e2e', '/d/nibfin/host/7']);
  for (const id of [0, -1, 1.5, Number.NaN, '1; rm' as unknown as number]) throws(() => hostUnit(id), /is not a positive integer/);
});

test('setRunnerProvider replaces the settings file whole, restarts nibfin-host once and returns when it settled', async () => {
  const h = setup({ provider: 'claude' });
  h.nibfin.install({ claude: 2 }, { limits: { enabled: false } });
  const restart = await setRunnerProvider(h.kit, 'scripted');
  deepEqual(h.nibfin.slots(), { scripted: 2 });
  deepEqual(h.nibfin.settings().limits, { enabled: false });
  deepEqual(h.nibfin.loaded, { scripted: 2 });
  equal(statSync(h.nibfin.file).mode & 0o777, 0o600);
  deepEqual(readdirSync(dirname(h.nibfin.file)), ['settings.json'], 'no temporary file is left');
  deepEqual(
    h.calls.filter((c) => c.argv[0] === 'systemctl').map((c) => c.argv.join(' ')),
    ['systemctl --user restart nibfin-host-1-e2e.service'],
  );
  deepEqual(restart, {
    provider: 'scripted',
    slots: ['claude-1', 'claude-2'],
    restartedAt: '1970-01-01T00:00:00.000Z',
    settledAt: '1970-01-01T00:00:00.000Z',
  });
  // The file already has the split, but an earlier write may not have been loaded: it restarts again.
  h.nibfin.loaded = {};
  await setRunnerProvider(h.kit, 'scripted');
  deepEqual(h.nibfin.loaded, { scripted: 2 });
});

test('setRunnerProvider waits for the slots to be idle before it writes', async () => {
  const h = setup({ provider: 'claude' });
  h.nibfin.busy = { claude: 1 };
  let sleeps = 0;
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    deepEqual(h.nibfin.slots(), { claude: 2 });
    if (++sleeps === 2) h.nibfin.busy = {};
    await sleep(ms);
  };
  await setRunnerProvider(h.kit, 'scripted');
  equal(sleeps, 2);
  deepEqual(h.nibfin.slots(), { scripted: 2 });
});

test('a restart counts only once the link is connected since another time; the timeout names the last state', async () => {
  const late = setup();
  const { onRestart } = late.nibfin;
  late.nibfin.onRestart = () => {};
  let sleeps = 0;
  const sleep = late.kit.sleep;
  late.kit.sleep = async (ms) => {
    if (++sleeps === 3) onRestart();
    await sleep(ms);
  };
  // Until then status still shows the old connection as active and connected.
  deepEqual(await restartHost(late.kit), { restartedAt: '1970-01-01T00:00:00.000Z', settledAt: '1970-01-01T00:00:30.000Z' });

  const never = setup();
  never.nibfin.onRestart = () => {};
  await rejects(
    setRunnerProvider(never.kit, 'claude'),
    /^Error: timed out after 300 s waiting for nibfin-host-1-e2e\.service to connect to the Worker after its restart: nibfin-host desk-1a2b3c4d: service active, link connected since 2026-11-30T03:00:01\.000Z, concurrent jobs .*; restarted at 1970-01-01T00:00:00\.000Z, connected before it since 2026-11-30T03:00:01\.000Z$/,
  );

  const failed = setup({ respond: (argv) => (argv[0] === 'systemctl' ? { code: 5, stderr: 'Unit not found' } : undefined) });
  await rejects(restartHost(failed.kit), /^Error: systemctl --user restart nibfin-host-1-e2e\.service exited 5: Unit not found$/);
});

test('requireProvider names the slots found, the provider expected and the host state', async () => {
  await requireProvider(setup().kit, 'scripted');
  await rejects(
    requireProvider(setup({ provider: 'claude' }).kit, 'scripted'),
    /^Error: run state: the Runner slots are 2 claude, not 2 scripted; expected scripted \(Proposal R8\.27\); nibfin-host desk-1a2b3c4d: service active, /,
  );
});

test('prepareFixture stops before any write when the slots are not on the expected provider', async () => {
  const h = setup({ provider: 'claude' });
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /^Error: run state: the Runner slots are 2 claude, not 2 scripted; expected scripted/,
  );
  deepEqual(h.fake.writes, []);
  // A real-AI scenario whose slots run Claude passes its provider.
  await prepareFixture(h.kit, EXEC, { files: [], provider: 'claude' });
});

/** A Windows kit whose VM scripts act on the fake host's settings file. */
function windows() {
  const scripts: string[] = [];
  const h = setup({
    provider: 'claude',
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[2] !== 'ssh') return undefined;
      const script = argv[4] as string;
      scripts.push(script);
      const written = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > "\$t" && mv -f "\$t" "\$f"/.exec(script)?.[1];
      if (written) writeFileSync(h.nibfin.file, Buffer.from(written, 'base64'));
      else if (script.includes('systemctl')) h.nibfin.respond(['systemctl', '--user', 'restart', 'nibfin-host-1-e2e.service']);
      else return { stdout: `banner\r\nnibfin-e2e-settings ${readFileSync(h.nibfin.file).toString('base64')}\r\n` };
      return { stdout: '' };
    },
  });
  h.kit.platform = 'windows';
  return { h, scripts };
}

test('on Windows the settings are read, written and loaded inside the podman machine VM', async () => {
  const { h, scripts } = windows();
  await setRunnerProvider(h.kit, 'scripted');
  deepEqual(h.nibfin.slots(), { scripted: 2 });
  deepEqual(h.nibfin.loaded, { scripted: 2 });
  equal(scripts.length, 4, 'read, write, read back, restart');
  for (const s of scripts.slice(0, 3)) match(s, /f="\$\{XDG_DATA_HOME:-\$HOME\/\.local\/share\}\/nibfin\/host\/1-e2e\/settings\.json"/);
  match(scripts[1] ?? '', /^umask 077; /);
  match(scripts[3] ?? '', /^export XDG_RUNTIME_DIR=.*; systemctl --user restart 'nibfin-host-1-e2e\.service'$/);
  equal(scripts.some((s) => s.includes('host-key')), false);
  equal(h.calls.some((c) => c.argv[0] === 'systemctl'), false);
});

const OFF = (s: Record<string, unknown>) => withJobMemory(s, '1024g');
const passed = { status: 'passed', reason: 'ok' } as const;

test('changeHostSettings waits for idle slots, writes the change and restarts once with it', async () => {
  const h = setup();
  h.nibfin.busy = { scripted: 1 };
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    equal(h.nibfin.settings().jobMemory, undefined);
    h.nibfin.busy = {};
    await sleep(ms);
  };
  await changeHostSettings(h.kit, OFF);
  deepEqual(h.nibfin.restarts.map((s) => s.jobMemory), ['1024g']);
  deepEqual(h.nibfin.settings().providers, { scripted: { slots: 2 } });

  rmSync(h.nibfin.file);
  await rejects(changeHostSettings(h.kit, OFF), /the Runner slots cannot be idle: /);
});

for (const [what, extra] of [
  ['without a job memory', {}],
  ['with the limits a WSL machine has', { limits: { enabled: false } }],
  ['with a job memory of its own', { jobMemory: '4g' }],
] as const)
  test(`withRestoredSettings puts providers and jobMemory back ${what}, after a pass, a failure and a throw`, async () => {
    for (const end of ['pass', 'fail', 'throw'] as const) {
      const h = setup();
      h.nibfin.install({ scripted: 2 }, extra);
      const before = h.nibfin.settings();
      const boom = new Error('boom');
      const run = withRestoredSettings(h.kit, async () => {
        await changeHostSettings(h.kit, (s) => ({ ...withModel(OFF(withProviderSlots(s, 'claude', 2)), 'claude', 'sonnet'), name: 'renamed' }));
        if (end === 'throw') throw boom;
        return end === 'pass' ? passed : { status: 'failed', reason: 'own failure' };
      });
      if (end === 'throw') await rejects(run, (e) => e === boom);
      else deepEqual(await run, end === 'pass' ? passed : { status: 'failed', reason: 'own failure' });
      // Only the two fields go back; what else changed meanwhile is kept.
      deepEqual(h.nibfin.settings(), { ...before, name: 'renamed' });
      equal(JSON.stringify(h.nibfin.settings().providers), JSON.stringify(before.providers), 'the order of the providers');
      equal(h.nibfin.restarts.length, 2);
      deepEqual(h.nibfin.restarts[1], h.nibfin.settings());
    }
  });

test('withRestoredSettings restarts also when the file already has the old values', async () => {
  const h = setup();
  await withRestoredSettings(h.kit, async () => passed);
  equal(h.nibfin.restarts.length, 1);
});

test('withRestoredSettings writes the old settings and issues the restart after an abort, while slots are busy', async () => {
  const h = setup();
  const before = h.nibfin.settings();
  await rejects(
    withRestoredSettings(h.kit, async () => {
      await changeHostSettings(h.kit, OFF);
      h.nibfin.busy = { scripted: 1 };
      h.abort('time limit of 75 min ran out');
      await h.kit.sleep(1);
      return passed;
    }),
    (e: Error) => {
      match(e.message, /^run state: restoring nibfin-host's settings failed: time limit of 75 min ran out; the scenario had also failed: time limit/);
      ok(e.cause instanceof Error);
      return true;
    },
  );
  deepEqual(h.nibfin.settings(), before);
  equal(h.nibfin.restarts.length, 2);
  deepEqual(h.nibfin.restarts[1], before);
});

test('withRestoredSettings reports a failed restore as run state and keeps the body\'s own failure', async () => {
  const broken = () => {
    let fail = false;
    const h = setup({ respond: (argv) => (fail && argv[0] === 'systemctl' ? { code: 5, stderr: 'Unit not found' } : undefined) });
    return { h, breakIt: () => (fail = true) };
  };
  const cause = "run state: restoring nibfin-host's settings failed: systemctl --user restart nibfin-host-1-e2e.service exited 5: Unit not found";
  const a = broken();
  deepEqual(await withRestoredSettings(a.h.kit, async () => (a.breakIt(), passed)), { status: 'failed', reason: cause });
  const b = broken();
  deepEqual(await withRestoredSettings(b.h.kit, async () => (b.breakIt(), { status: 'failed', reason: 'R6.3: x' })), {
    status: 'failed',
    reason: `${cause}; the scenario had also failed: R6.3: x`,
  });
  const c = broken();
  const boom = new Error('boom');
  await rejects(
    withRestoredSettings(c.h.kit, async () => {
      c.breakIt();
      throw boom;
    }),
    (e: Error) => e.message === `${cause}; the scenario had also failed: boom` && e.cause === boom,
  );
  // Without a settings file there is nothing to restore, so the body does not run.
  const none = setup();
  rmSync(none.nibfin.file);
  let ran = false;
  await rejects(withRestoredSettings(none.kit, async () => ((ran = true), passed)), /^Error: run state: nibfin-host-1-e2e has no settings\.json/);
  equal(ran, false);
});

const cli = (h: ReturnType<typeof setup>) =>
  h.calls.map((c) => c.argv.slice(2).join(' ')).filter((c) => c.startsWith('station '));

test('restoreOwnerSlots does nothing for served slots, busy or not, and whatever their provider', async () => {
  for (const provider of ['scripted', 'claude']) {
    const h = setup({ provider });
    h.nibfin.busy = { [provider]: 2 };
    equal(await restoreOwnerSlots(h.kit, 2), undefined);
    deepEqual(cli(h), []);
    deepEqual(h.nibfin.slots(), { [provider]: 2 });
  }
});

test('restoreOwnerSlots ends nibfin-host and adds it again for each gap', async () => {
  const cases: [string, (n: ReturnType<typeof setup>['nibfin']) => void, RegExp][] = [
    ['short', (n) => n.install({ scripted: 1 }), /^\[\["claude-2"\],\[\],\[\]\]$/],
    ['surplus', (n) => n.install({ claude: 1, scripted: 2 }), /^\[\[\],\[\],\["claude-3"\]\]$/],
    ['down', (n) => (n.service = 'failed'), /^\[\[\],\["claude-1","claude-2"\],\[\]\]$/],
    ['not installed', (n) => rmSync(n.file), /^\[\["claude-1","claude-2"\],\[\],\[\]\]$/],
  ];
  for (const [what, make, want] of cases) {
    const h = setup();
    make(h.nibfin);
    const gaps = await restoreOwnerSlots(h.kit, 2);
    match(JSON.stringify([gaps?.missing, gaps?.offline.map((o) => o.slot), gaps?.extra]), want, what);
    deepEqual(cli(h), ['station remove claude --yes', 'station add claude --jobs 2 --yes'], what);
    // Every old slot was found by the removal, so exactly the added ones are there, on scripted.
    deepEqual(h.nibfin.slots(), { scripted: 2 }, what);
    equal(h.nibfin.service, 'active');
  }
});

test('restoreOwnerSlots writes the Claude login back between station remove and station add', async () => {
  const order: string[] = [];
  // eslint-disable-next-line prefer-const
  let h: ReturnType<typeof setup>;
  h = setup({
    claudeLogin: async () => {
      order.push(...cli(h));
      return 'nibfin-home-claude/settings.json has the token in env';
    },
  });
  h.nibfin.install({ scripted: 1 });
  await restoreOwnerSlots(h.kit, 2);
  deepEqual(order, ['station remove claude --yes'], 'the login is written after the removal');
  deepEqual(cli(h), ['station remove claude --yes', 'station add claude --jobs 2 --yes']);
  ok(h.logs.some((l) => /wrote the Claude login back before station add/.test(l)));
});

test('restoreOwnerSlots writes nothing when the login is present, and calls nothing when no slot is missing', async () => {
  const present = setup({ claudeLogin: async () => undefined });
  present.nibfin.install({ scripted: 1 });
  await restoreOwnerSlots(present.kit, 2);
  deepEqual(cli(present), ['station remove claude --yes', 'station add claude --jobs 2 --yes']);
  ok(present.logs.some((l) => /nothing written before station add/.test(l)));

  const served = setup();
  equal(await restoreOwnerSlots(served.kit, 2), undefined);
  deepEqual(served.logins, []);
});

test('a failed login write is run state naming the step, and station add does not run', async () => {
  const h = setup({
    claudeLogin: async () => {
      throw new Error('missing environment variable E2E_CLAUDE_TOKEN');
    },
  });
  h.nibfin.install({ scripted: 1 });
  await rejects(
    restoreOwnerSlots(h.kit, 2),
    /^Error: run state: restoring the Owner's 2 Runner slots \(.*\): writing the Claude login back to nibfin-home-claude before station add failed: missing environment variable E2E_CLAUDE_TOKEN$/,
  );
  deepEqual(cli(h), ['station remove claude --yes']);

  const none = setup();
  none.nibfin.install({ scripted: 1 });
  await rejects(
    restoreOwnerSlots({ ...none.kit, claudeLogin: undefined }, 2),
    /the Claude login cannot be written back on this host/,
  );
});

test('a restore that fails, or still leaves a gap, throws as run state with the gaps and the cause', async () => {
  const refused = setup({ respond: (argv) => (argv[3] === 'add' ? { code: 1, stderr: 'worker_missing: no record' } : undefined) });
  refused.nibfin.install({ scripted: 1 });
  await rejects(
    restoreOwnerSlots(refused.kit, 2),
    /^Error: run state: restoring the Owner's 2 Runner slots \(missing: claude-2; offline: none; read: nibfin-host desk-1a2b3c4d: .*\): gh nibfin station add claude --jobs 2 --yes exited 1: stderr: worker_missing: no record; stdout: no output$/,
  );
  const short = setup({ respond: (argv) => (argv[3] === 'add' ? short.nibfin.ghNibfin(['station', 'add', 'claude', '--jobs', '1', '--yes']) : undefined) });
  short.nibfin.install({ scripted: 1 });
  await rejects(
    restoreOwnerSlots(short.kit, 2),
    /^Error: run state: restoring the Owner's 2 Runner slots \(.*\): the 2 Runner slots are not idle \(after waiting 900 s\): it has 1 slot\(s\), expected 2;/,
  );
});

test('slotsToClaude moves the station to claude by default, or keeps scripted beside it, without a restart', async () => {
  // From the earlier form, with a count per provider (Proposal R5.105), and from the station form.
  for (const extra of [{}, { slots: 4 }]) {
    const h = setup({ runners: 4 });
    h.nibfin.install({ codex: 0, claude: 0, scripted: 4 }, { limits: { enabled: false } });
    const settings = h.nibfin.settings();
    settings.providers = { codex: { slots: 0 }, claude: { slots: 0, model: 'haiku' }, scripted: { slots: 4 } };
    if (extra.slots) settings.providers = { claude: { model: 'haiku' }, scripted: {} };
    writeFileSync(h.nibfin.file, JSON.stringify({ ...settings, ...extra }));
    await slotsToClaude(h.kit, 1);
    deepEqual(h.nibfin.settings(), { ...settings, slots: 4, providers: { claude: { model: 'haiku' }, scripted: {} } });
    await slotsToClaude(h.kit);
    deepEqual(h.nibfin.settings(), { ...settings, slots: 4, providers: { claude: { model: 'haiku' } } });
    deepEqual(h.nibfin.loaded, { codex: 0, claude: 0, scripted: 4 });
    equal(h.calls.some((c) => c.argv[0] === 'systemctl'), false);

    const before = readFileSync(h.nibfin.file, 'utf8');
    for (const n of [5, -1, 1.5])
      await rejects(slotsToClaude(h.kit, n), new RegExp(`cannot keep ${n} slot\\(s\\) on scripted: the settings of nibfin-host-1-e2e have 4 slot\\(s\\)`));
    equal(readFileSync(h.nibfin.file, 'utf8'), before);
    // A station whose last provider was removed has no job, whatever count the file still names.
    writeFileSync(h.nibfin.file, JSON.stringify({ ...settings, slots: 4, providers: {} }));
    await slotsToClaude(h.kit);
    deepEqual(h.nibfin.settings().providers, {});
    rmSync(h.nibfin.file);
    await slotsToClaude(h.kit);
    await rejects(slotsToClaude(h.kit, 1), /have 0 slot\(s\)/);
  }
});

test('withClaudeSlots runs the body on claude slots and puts scripted back after a pass and after a throw', async () => {
  for (const end of ['pass', 'throw'] as const) {
    const h = setup();
    const before = h.nibfin.settings();
    const boom = new Error('R6.16: expected one field; observed a password field');
    const run = withClaudeSlots(h.kit, async () => {
      deepEqual(h.nibfin.slots(), { claude: 2 });
      deepEqual(h.nibfin.loaded, { claude: 2 });
      equal(h.nibfin.restarts.length, 1, 'the dialog opens only after the restart');
      if (end === 'throw') throw boom;
      return 'done';
    });
    if (end === 'throw') await rejects(run, (e) => e === boom);
    else equal(await run, 'done');
    deepEqual(h.nibfin.settings(), before);
    deepEqual(h.nibfin.loaded, { scripted: 2 });
    equal(h.nibfin.restarts.length, 2);
  }
});

test('withClaudeSlots reports slots that cannot be put on claude as run state and does not run the body', async () => {
  let restarts = 0;
  // Only the switch's restart fails; the restore's restart works.
  const h = setup({ respond: (argv) => (argv[0] === 'systemctl' && ++restarts === 1 ? { code: 5, stderr: 'Unit not found' } : undefined) });
  let ran = false;
  await rejects(
    withClaudeSlots(h.kit, async () => ((ran = true), 'x')),
    (e: Error) => {
      match(e.message, /^run state: no claude Runner slot could be put in place \(Proposal R5\.34\): .*Unit not found/);
      return true;
    },
  );
  equal(ran, false);
});

test('withClaudeSlots fails a failed restore as run state and keeps the body\'s failure', async () => {
  let fail = false;
  const h = setup({ respond: (argv) => (fail && argv[0] === 'systemctl' ? { code: 5, stderr: 'Unit not found' } : undefined) });
  await rejects(
    withClaudeSlots(h.kit, async () => ((fail = true), 'done')),
    /^Error: run state: restoring nibfin-host's settings failed: .*Unit not found$/,
  );
  const g = setup({ respond: (argv) => (fail && argv[0] === 'systemctl' ? { code: 5, stderr: 'Unit not found' } : undefined) });
  fail = false;
  await rejects(
    withClaudeSlots(g.kit, async () => {
      fail = true;
      throw new Error('R6.16: a password field');
    }),
    /^Error: run state: restoring nibfin-host's settings failed: .*; the scenario had also failed: R6\.16: a password field$/,
  );
});

test('an R6.16 failure inside withClaudeSlots keeps its reason although an earlier scenario lost a Runner', async () => {
  const h = setup();
  recordRunnerEvent(h.kit.github, { kind: 'lost', text: 'claude-1 after the public runner add in collaborator-register' });
  await rejects(
    withClaudeSlots(h.kit, async () => {
      throw new Error('R6.16: expected no password field; observed a password field');
    }),
    (e: Error) => e.message.startsWith('R6.16:') && !e.message.includes("an earlier scenario changed the Owner's Runners"),
  );
});

test('the scripted precondition behind withRunnerHistory writes nothing and names an earlier scenario\'s loss', async () => {
  const h = setup({ provider: 'claude' });
  recordRunnerEvent(h.kit.github, { kind: 'lost', text: 'claude-1 after the public runner add in collaborator-register' });
  const before = h.nibfin.settings();
  await rejects(
    withRunnerHistory(h.kit.github, () => requireProvider(h.kit, 'scripted')),
    /^Error: run state: an earlier scenario changed the Owner's Runners .*collaborator-register/,
  );
  deepEqual(h.nibfin.settings(), before);
  equal(h.nibfin.restarts.length, 0);
  await rejects(requireProvider(h.kit, 'scripted'), /^Error: run state: .*expected scripted/);
});
