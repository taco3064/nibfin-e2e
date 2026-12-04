// Setting, checking and restoring the Runner slots of nibfin-host (Proposal R4.17, R5.79, R8.26, R8.27).
import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { prepareFixture } from '../../scenarios/lib/fixture.ts';
import {
  changeHostSettings,
  providerOf,
  requireProvider,
  restoreOwnerSlots,
  setRunnerProvider,
  withLimits,
  withModel,
  withProviderSlots,
  withRestoredSettings,
} from '../../scenarios/lib/runner-env.ts';
import { hostUnit, restartHost, slotUnits, unitText } from '../../scenarios/lib/runners.ts';
import { EXEC, setup } from './kit.ts';

test('providerOf reads the last NIBFIN_PROVIDER line and nothing else', () => {
  deepEqual(
    [
      providerOf('A=1\nNIBFIN_PROVIDER=claude\n'),
      providerOf('NIBFIN_PROVIDER=claude\r\nNIBFIN_PROVIDER=scripted\r\n'),
      providerOf('XNIBFIN_PROVIDER=claude\nA=NIBFIN_PROVIDER=x\n'),
    ],
    ['claude', 'scripted', undefined],
  );
});

test('withProviderSlots moves every slot to the provider and keeps the model, the limits, other fields and the order', () => {
  const settings = {
    worker: 'https://w',
    providers: { codex: { slots: 1 }, claude: { slots: 2, model: 'haiku' } },
    limits: { enabled: false },
    later: { added: true },
  };
  const next = withProviderSlots(settings, 'scripted', 2);
  equal(
    JSON.stringify(next),
    '{"worker":"https://w","providers":{"codex":{"slots":0},"claude":{"slots":0,"model":"haiku"},"scripted":{"slots":2}},"limits":{"enabled":false},"later":{"added":true}}',
  );
  equal(JSON.stringify(withProviderSlots(next, 'claude', 4).providers), '{"codex":{"slots":0},"claude":{"slots":4,"model":"haiku"},"scripted":{"slots":0}}');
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

test('withLimits merges into the limits, or adds them, and keeps everything else and the order', () => {
  const settings = { limits: { enabled: true, memory: '3g', pids: 4096 }, worker: 'w' };
  equal(
    JSON.stringify(withLimits(settings, { enabled: false, memory: '1024g' })),
    '{"limits":{"enabled":false,"memory":"1024g","pids":4096},"worker":"w"}',
  );
  equal(JSON.stringify(withLimits({ worker: 'w' }, { enabled: false })), '{"worker":"w","limits":{"enabled":false}}');
  equal(settings.limits.memory, '3g', 'the input is not changed');
  throws(() => withLimits({ limits: 'off' }, { enabled: false }), /limits in nibfin-host's settings\.json are not an object/);
});

test('the user id must be a positive integer before it forms a unit name or a path', () => {
  equal(hostUnit(7), 'nibfin-host-7.service');
  for (const id of [0, -1, 1.5, Number.NaN, '1; rm' as unknown as number]) throws(() => hostUnit(id), /is not a positive integer/);
});

test('setRunnerProvider replaces the settings file whole, restarts nibfin-host once and returns when it settled', async () => {
  const h = setup({ provider: 'claude' });
  h.nibfin.install({ claude: 2 }, { limits: { enabled: false } });
  const restart = await setRunnerProvider(h.kit, 'scripted');
  deepEqual(h.nibfin.slots(), { claude: 0, scripted: 2 });
  deepEqual(h.nibfin.settings().limits, { enabled: false });
  deepEqual(h.nibfin.loaded, { claude: 0, scripted: 2 });
  equal(statSync(h.nibfin.file).mode & 0o777, 0o600);
  deepEqual(readdirSync(dirname(h.nibfin.file)), ['settings.json'], 'no temporary file is left');
  deepEqual(
    h.calls.filter((c) => c.argv[0] === 'systemctl').map((c) => c.argv.join(' ')),
    ['systemctl --user restart nibfin-host-1.service'],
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
  deepEqual(h.nibfin.loaded, { claude: 0, scripted: 2 });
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
  deepEqual(h.nibfin.slots(), { claude: 0, scripted: 2 });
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
    /^Error: timed out after 300 s waiting for nibfin-host-1\.service to connect to the Worker after its restart: nibfin-host desk-1a2b3c4d: service active, link connected since 2026-11-30T03:00:01\.000Z, slots .*; restarted at 1970-01-01T00:00:00\.000Z, connected before it since 2026-11-30T03:00:01\.000Z$/,
  );

  const failed = setup({ respond: (argv) => (argv[0] === 'systemctl' ? { code: 5, stderr: 'Unit not found' } : undefined) });
  await rejects(restartHost(failed.kit), /^Error: systemctl --user restart nibfin-host-1\.service exited 5: Unit not found$/);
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
      else if (script.includes('systemctl')) h.nibfin.respond(['systemctl', '--user', 'restart', 'nibfin-host-1.service']);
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
  deepEqual(h.nibfin.slots(), { claude: 0, scripted: 2 });
  deepEqual(h.nibfin.loaded, { claude: 0, scripted: 2 });
  equal(scripts.length, 4, 'read, write, read back, restart');
  for (const s of scripts.slice(0, 3)) match(s, /f="\$\{XDG_DATA_HOME:-\$HOME\/\.local\/share\}\/nibfin\/host\/1\/settings\.json"/);
  match(scripts[1] ?? '', /^umask 077; /);
  match(scripts[3] ?? '', /^export XDG_RUNTIME_DIR=.*; systemctl --user restart 'nibfin-host-1\.service'$/);
  equal(scripts.some((s) => s.includes('host-key')), false);
  equal(h.calls.some((c) => c.argv[0] === 'systemctl'), false);
});

const OFF = (s: Record<string, unknown>) => withLimits(s, { enabled: false, memory: '1024g' });
const passed = { status: 'passed', reason: 'ok' } as const;

test('changeHostSettings waits for idle slots, writes the change and restarts once with it', async () => {
  const h = setup();
  h.nibfin.busy = { scripted: 1 };
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    equal(h.nibfin.settings().limits, undefined);
    h.nibfin.busy = {};
    await sleep(ms);
  };
  await changeHostSettings(h.kit, OFF);
  deepEqual(h.nibfin.restarts.map((s) => s.limits), [{ enabled: false, memory: '1024g' }]);
  deepEqual(h.nibfin.settings().providers, { scripted: { slots: 2 } });

  rmSync(h.nibfin.file);
  await rejects(changeHostSettings(h.kit, OFF), /the Runner slots cannot be idle: /);
});

for (const [what, extra] of [
  ['without limits', {}],
  ['with the limits a WSL machine has', { limits: { enabled: false } }],
  ['with limits of its own', { limits: { enabled: true, memory: '4g' } }],
] as const)
  test(`withRestoredSettings puts providers and limits back ${what}, after a pass, a failure and a throw`, async () => {
    for (const end of ['pass', 'fail', 'throw'] as const) {
      const h = setup();
      h.nibfin.install({ claude: 0, scripted: 2 }, extra);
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
  const cause = "run state: restoring nibfin-host's settings failed: systemctl --user restart nibfin-host-1.service exited 5: Unit not found";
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
  await rejects(withRestoredSettings(none.kit, async () => ((ran = true), passed)), /^Error: run state: nibfin-host-1 has no settings\.json/);
  equal(ran, false);
});

const cli = (h: ReturnType<typeof setup>) =>
  h.calls.map((c) => c.argv.slice(2).join(' ')).filter((c) => c.startsWith('runner '));

test('restoreOwnerSlots does nothing for served slots, busy or not, and whatever their provider', async () => {
  for (const provider of ['scripted', 'claude']) {
    const h = setup({ provider });
    h.nibfin.busy = { [provider]: 2 };
    equal(await restoreOwnerSlots(h.kit, 2), undefined);
    deepEqual(cli(h), []);
    deepEqual(h.nibfin.slots(), { [provider]: 2 });
  }
});

test('restoreOwnerSlots ends nibfin-host and adds it again for each gap and for a recorded change', async () => {
  const cases: [string, (n: ReturnType<typeof setup>['nibfin']) => void, { slot: string; text: string }[], RegExp][] = [
    ['short', (n) => n.install({ scripted: 1 }), [], /^\[\["claude-2"\],\[\],\[\],\[\]\]$/],
    ['surplus', (n) => n.install({ claude: 1, scripted: 2 }), [], /^\[\[\],\[\],\["claude-3"\],\[\]\]$/],
    ['down', (n) => (n.service = 'failed'), [], /^\[\[\],\["claude-1","claude-2"\],\[\],\[\]\]$/],
    ['not installed', (n) => rmSync(n.file), [], /^\[\["claude-1","claude-2"\],\[\],\[\],\[\]\]$/],
    ['recorded', () => {}, [{ slot: 'claude-2', text: 'x' }, { slot: 'claude-9', text: 'not ours' }], /^\[\[\],\[\],\[\],\["claude-2"\]\]$/],
  ];
  for (const [what, make, recorded, want] of cases) {
    const h = setup();
    make(h.nibfin);
    const gaps = await restoreOwnerSlots(h.kit, 2, recorded);
    match(JSON.stringify([gaps?.missing, gaps?.offline.map((o) => o.slot), gaps?.extra, gaps?.recorded]), want, what);
    deepEqual(gaps?.foreign, []);
    deepEqual(cli(h), ['runner remove claude --yes', 'runner add claude --count 2 --yes'], what);
    // Every old slot was found by the removal, so exactly the added ones are there, on scripted.
    deepEqual([h.nibfin.slots().claude, h.nibfin.slots().scripted], [0, 2], what);
    equal(h.nibfin.service, 'active');
  }
});

test('a restore that fails, or still leaves a gap, throws as run state with the gaps and the cause', async () => {
  const refused = setup({ respond: (argv) => (argv[3] === 'add' ? { code: 1, stderr: 'worker_missing: no record' } : undefined) });
  refused.nibfin.install({ scripted: 1 });
  await rejects(
    restoreOwnerSlots(refused.kit, 2),
    /^Error: run state: restoring the Owner's 2 Runner slots \(missing: claude-2; offline: none; read: nibfin-host desk-1a2b3c4d: .*\): gh nibfin runner add claude --count 2 --yes exited 1: stderr: worker_missing: no record; stdout: no output$/,
  );
  const short = setup({ respond: (argv) => (argv[3] === 'add' ? short.nibfin.ghNibfin(['runner', 'add', 'claude', '--count', '1']) : undefined) });
  short.nibfin.install({ scripted: 1 });
  await rejects(
    restoreOwnerSlots(short.kit, 2),
    /^Error: run state: restoring the Owner's 2 Runner slots \(.*\): the 2 Runner slots are not idle \(after waiting 900 s\): it has 1 slot\(s\), expected 2;/,
  );
});

test('on Windows the unit states are read in one VM script, parsed by marker and kept to the four properties', async () => {
  const scripts: string[] = [];
  const h = setup({
    runners: 2,
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[0] === 'podman' && argv[2] === 'ssh') {
        scripts.push(argv[4] ?? '');
        return {
          stdout:
            'banner\r\nnibfin-e2e-unit claude-10 0\r\nActiveState=failed\r\nnibfin-e2e-unit claude-1 0\r\nActiveState=active\r\nSubState=running\r\nNRestarts=3\r\nActiveEnterTimestamp=Mon 2026-11-30 03:00:20 UTC\r\nDescription=secret journal text\r\nnibfin-e2e-unit claude-2 4\r\n\r\n',
        };
      }
      return undefined;
    },
  });
  h.kit.platform = 'windows';
  const units = await slotUnits(h.kit, ['claude-1', 'claude-2', 'claude-3']);
  equal(scripts.length, 1);
  const [script] = scripts;
  match(script ?? '', /^export XDG_RUNTIME_DIR="\$\{XDG_RUNTIME_DIR:-\/run\/user\/\$\(id -u\)\}"; /);
  match(
    script ?? '',
    /o=\$\(systemctl --user show -p ActiveState -p SubState -p NRestarts -p ActiveEnterTimestamp 'nibfin-runner-claude-2\.service' 2>\/dev\/null\); e=\$\?; printf '%s %s %s\\n' nibfin-e2e-unit 'claude-2' "\$e"/,
  );
  deepEqual(units.get('claude-1'), {
    activeState: 'active',
    subState: 'running',
    nRestarts: '3',
    activeEnterTimestamp: 'Mon 2026-11-30 03:00:20 UTC',
  });
  equal(unitText(units.get('claude-1')), 'active/running, NRestarts=3, active since Mon 2026-11-30 03:00:20 UTC');
  equal(
    unitText(units.get('claude-2')),
    'unreadable: systemctl --user show nibfin-runner-claude-2.service exited 4 with no ActiveState',
  );
  equal(unitText(units.get('claude-3')), 'unreadable: podman machine podman-machine-default printed no state for nibfin-runner-claude-3.service');
  equal([...units.values()].some((u) => JSON.stringify(u).includes('journal')), false);
});
