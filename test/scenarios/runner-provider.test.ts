import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareFixture } from '../../scenarios/lib/fixture.ts';
import { providerOf, readProviders, requireProvider, setRunnerProvider } from '../../scenarios/lib/runner-env.ts';
import { restartSlots, slotUnits, unitText } from '../../scenarios/lib/runners.ts';
import { ACTIVE_UNIT } from '../host/fakes.ts';
import { EXEC, setup } from './kit.ts';

const envOf = (dataHome: string, slot: string) =>
  readFileSync(join(dataHome, 'nibfin', 'runners', slot, '.env'), 'utf8');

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

test('setRunnerProvider writes the provider line, keeps every other line, reads it back and restarts each slot', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  await setRunnerProvider(h.kit, 'scripted', ['claude-1', 'claude-2']);
  equal(envOf(h.dataHome, 'claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
  equal(envOf(h.dataHome, 'claude-2'), 'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=scripted\n');
  const SHOW = 'systemctl --user show -p ActiveState -p SubState -p NRestarts -p ActiveEnterTimestamp';
  // The restart lines are unchanged; the settle then reads each unit's state in two consecutive reads.
  deepEqual(
    h.calls.filter((c) => c.argv[0] === 'systemctl').map((c) => c.argv.join(' ')),
    [
      'systemctl --user restart nibfin-runner-claude-1.service',
      'systemctl --user restart nibfin-runner-claude-2.service',
      `${SHOW} nibfin-runner-claude-1.service`,
      `${SHOW} nibfin-runner-claude-2.service`,
      `${SHOW} nibfin-runner-claude-1.service`,
      `${SHOW} nibfin-runner-claude-2.service`,
    ],
  );
  match(h.logs.join('\n'), /Runners claude-1, claude-2 run with NIBFIN_PROVIDER=scripted/);
  // Idempotent: a second call leaves the same text.
  await setRunnerProvider(h.kit, 'scripted', ['claude-1']);
  equal(envOf(h.dataHome, 'claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
});

test('setRunnerProvider waits for the Runners it changes to be idle before writing', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  const r1 = h.repo(EXEC).runners[0] as { busy?: boolean };
  r1.busy = true;
  let reads = 0;
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    if (++reads === 2) r1.busy = false;
    await sleep(ms);
  };
  await setRunnerProvider(h.kit, 'scripted', ['claude-1']);
  equal(reads >= 2, true);
  equal(envOf(h.dataHome, 'claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
  // claude-2 was not asked for and keeps its line.
  equal(envOf(h.dataHome, 'claude-2'), 'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=claude\n');
});

test('requireProvider names every Runner whose .env sets another provider or none', async () => {
  const ok = setup({ runners: 2 });
  await requireProvider(ok.kit, 'scripted');
  const wrong = setup({ runners: 2, provider: 'claude' });
  await rejects(
    requireProvider(wrong.kit, 'scripted'),
    new Error(
      "run state: Runner claude-1's .env has NIBFIN_PROVIDER=claude, expected scripted; Runner claude-2's .env has NIBFIN_PROVIDER=claude, expected scripted (Proposal R8.27)",
    ),
  );
  const none = setup({ runners: 1, provider: null });
  await rejects(
    requireProvider(none.kit, 'scripted'),
    /^Error: run state: Runner claude-1's .env has NIBFIN_PROVIDER=none, expected scripted \(Proposal R8\.27\)$/,
  );
  const gone = setup({ runners: 1 });
  rmSync(join(gone.dataHome, 'nibfin', 'runners', 'claude-1', '.env'));
  await rejects(requireProvider(gone.kit, 'scripted'), /run state: Runner claude-1's \.env .* cannot be read/);
});

test('prepareFixture stops before any write when a Runner is not on the expected provider', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /run state: Runner claude-1's \.env has NIBFIN_PROVIDER=claude, expected scripted/,
  );
  deepEqual(h.fake.writes, []);
  // A real-AI scenario whose Runners run Claude passes its provider.
  await prepareFixture(h.kit, EXEC, { files: [], provider: 'claude' });
});

test('on Windows the provider is written, read back and restarted inside the podman machine VM, one script each', async () => {
  const scripts: string[] = [];
  let vmEnv = 'RUNNER_NAME=x\nNIBFIN_PROVIDER=claude\n';
  const h = setup({
    runners: 2,
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[0] === 'podman' && argv[2] === 'ssh') {
        const script = argv[4] as string;
        scripts.push(script);
        if (script.includes('sed -i')) vmEnv = 'RUNNER_NAME=x\nNIBFIN_PROVIDER=scripted\n';
        if (script.includes('grep'))
          return {
            stdout: `banner\r\n${['claude-1', 'claude-2'].map((s) => `nibfin-e2e-provider ${s} ${providerOf(vmEnv) === undefined ? '' : `NIBFIN_PROVIDER=${providerOf(vmEnv)}`}`).join('\n')}\n`,
          };
      }
      return undefined;
    },
  });
  h.kit.platform = 'windows';
  deepEqual(
    [...(await readProviders(h.kit, ['claude-1', 'claude-2']))],
    [
      ['claude-1', 'claude'],
      ['claude-2', 'claude'],
    ],
  );
  await setRunnerProvider(h.kit, 'scripted', ['claude-1', 'claude-2']);
  const [, write, , restart] = scripts;
  match(write ?? '', /sed -i '\/\^NIBFIN_PROVIDER=\/d' "\$f"/);
  match(write ?? '', /printf '%s\\n' 'NIBFIN_PROVIDER=scripted' >> "\$f"/);
  match(write ?? '', /\/nibfin\/runners\/"'claude-2'\/\.env/);
  match(restart ?? '', /systemctl --user restart 'nibfin-runner-claude-1\.service' 'nibfin-runner-claude-2\.service'$/);
  equal(
    h.calls.some((c) => c.argv[0] === 'systemctl'),
    false,
  );
  await requireProvider(h.kit, 'scripted');
});

test('on Windows a slot without a provider line reads as none, and an unreadable .env fails naming the slot', async () => {
  let out = '';
  const h = setup({
    runners: 2,
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[0] === 'podman' && argv[2] === 'ssh') return { stdout: out };
      return undefined;
    },
  });
  h.kit.platform = 'windows';
  // No trailing space after a slot without a provider line; claude-10 must not count for claude-1.
  out = 'nibfin-e2e-provider claude-10 NIBFIN_PROVIDER=claude\nnibfin-e2e-provider claude-1\nnibfin-e2e-provider claude-2 NIBFIN_PROVIDER=scripted\n';
  deepEqual(
    [...(await readProviders(h.kit, ['claude-1', 'claude-2']))],
    [
      ['claude-1', undefined],
      ['claude-2', 'scripted'],
    ],
  );
  out = 'nibfin-e2e-provider claude-1 -\n';
  await rejects(
    readProviders(h.kit, ['claude-1']),
    /^Error: run state: Runner claude-1's \.env cannot be read inside podman machine podman-machine-default$/,
  );
});

test('a settled restart is two consecutive good reads one interval apart, and returns when it was issued and settled', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  const restart = await setRunnerProvider(h.kit, 'scripted', ['claude-1', 'claude-2']);
  deepEqual(restart, {
    provider: 'scripted',
    slots: ['claude-1', 'claude-2'],
    restartedAt: '1970-01-01T00:00:00.000Z',
    settledAt: '1970-01-01T00:00:10.000Z',
  });
  equal(Date.parse(restart.settledAt) - Date.parse(restart.restartedAt) >= 10_000, true);
  match(h.logs.join('\n'), /restarted at 1970-01-01T00:00:00\.000Z, settled at 1970-01-01T00:00:10\.000Z/);
});

test('a restart whose registration reads online once and then offline is not settled, and the timeout names history and unit state', async () => {
  const h = setup({ runners: 2 });
  const r1 = h.repo(EXEC).runners[0] as { status: string };
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    r1.status = 'offline';
    await sleep(ms);
  };
  await rejects(restartSlots(h.kit, ['claude-1', 'claude-2']), (error: Error) => {
    match(
      error.message,
      /^timed out after 300 s waiting for Runners claude-1, claude-2 to settle online after their restart: claude-1: history 00:00:00Z online, 00:00:10Z offline, 00:00:20Z offline, .*00:05:00Z offline; unit active\/running, NRestarts=0, active since Mon 2026-11-30 03:00:20 UTC; claude-2: history 00:00:00Z online, 00:00:10Z online, .*; unit active\/running, NRestarts=0, active since Mon 2026-11-30 03:00:20 UTC; restarted at 1970-01-01T00:00:00\.000Z$/,
    );
    return true;
  });
});

test('a restart whose unit enters active again between two online reads is not settled; an inactive unit is not good', async () => {
  let reads = 0;
  const flapping = setup({
    runners: 1,
    respond: (argv) =>
      argv[2] === 'show'
        ? { stdout: `ActiveState=active\nSubState=running\nNRestarts=${reads}\nActiveEnterTimestamp=Mon 2026-11-30 03:00:${10 + reads++} UTC\n` }
        : undefined,
  });
  await rejects(
    restartSlots(flapping.kit, ['claude-1']),
    /settle online after their restart: claude-1: history 00:00:00Z online, 00:00:10Z online, .*; unit active\/running, NRestarts=30, active since Mon 2026-11-30 03:00:40 UTC; restarted at/,
  );
  const stopped = setup({
    runners: 1,
    respond: (argv) => (argv[2] === 'show' ? { stdout: ACTIVE_UNIT.replace('active\nSubState=running', 'activating\nSubState=auto-restart') } : undefined),
  });
  await rejects(restartSlots(stopped.kit, ['claude-1']), /unit activating\/auto-restart, NRestarts=0/);
  const unreadable = setup({ runners: 1, respond: (argv) => (argv[2] === 'show' ? { code: 1, stdout: '' } : undefined) });
  await rejects(
    restartSlots(unreadable.kit, ['claude-1']),
    /unit unreadable: systemctl --user show nibfin-runner-claude-1\.service exited 1 with no ActiveState; restarted at/,
  );
});

test('a restart with a wrong set of registrations fails at once, as before', async () => {
  const h = setup({ runners: 2 });
  h.repo(EXEC).runners.pop();
  await rejects(restartSlots(h.kit, ['claude-1']), /^Error: o\/exec: expected exactly 2 runner registrations/);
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
