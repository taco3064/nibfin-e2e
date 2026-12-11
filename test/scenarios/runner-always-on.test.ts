import { deepEqual, equal, match, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { readHostState, readRequestsOverride } from '../../src/host/hoststate.ts';
import type { HostRun } from '../../src/host/hoststate.ts';
import {
  ALWAYS_ON_WAIT_MS,
  nibfinPowerCaller,
  overrideLines,
  parseInhibitors,
  parsePowerRequests,
  createRunnerAlwaysOn,
} from '../../scenarios/management/runner-always-on.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { context } from './fake.ts';
import { setup } from './kit.ts';

test('the idle wait is longer than WSL vmIdleTimeout (60 s)', () => {
  equal(ALWAYS_ON_WAIT_MS > 60_000, true);
});

test('parseInhibitors reads busctl a(ssssuu) JSON and throws on anything else', () => {
  const json = JSON.stringify({
    type: 'a(ssssuu)',
    data: [
      [
        ['sleep', 'NetworkManager', 'NetworkManager needs to turn off networks', 'delay', 0, 812],
        ['sleep:idle', 'podman run', 'keep', 'block', 1001, 4242],
        ['shutdown', 'Unattended Upgrades Shutdown', 'Stop ongoing upgrades', 'delay', 0, 900],
      ],
    ],
  });
  const locks = parseInhibitors(json);
  equal(locks.length, 3);
  deepEqual(locks[1], { what: ['sleep', 'idle'], who: 'podman run', why: 'keep', mode: 'block', uid: 1001, pid: 4242 });
  deepEqual(locks[2]?.what, ['shutdown']);
  deepEqual(parseInhibitors('{"type":"a(ssssuu)","data":[[]]}'), []);
  throws(() => parseInhibitors('Failed to connect to bus'), /not a\(ssssuu\) JSON: Failed to connect/);
  throws(() => parseInhibitors('{"type":"s","data":["x"]}'), /not a\(ssssuu\)/);
  throws(() => parseInhibitors('{"type":"a(ssssuu)","data":[[["sleep","w","y","block",1]]]}'), /not a\(ssssuu\)/);
});

test('parsePowerRequests reads sections, entries and their reason lines, CRLF too; no header throws', () => {
  const none = [
    'DISPLAY:',
    'None.',
    '',
    'SYSTEM:',
    'None.',
    '',
    'AWAYMODE:',
    'None.',
    '',
    'EXECUTION:',
    'None.',
    '',
    'PERFBOOST:',
    'None.',
    '',
    'ACTIVELOCKSCREEN:',
    'None.',
    '',
  ].join('\r\n');
  deepEqual(parsePowerRequests(none), []);
  const held = [
    'DISPLAY:',
    'None.',
    '',
    'SYSTEM:',
    '[DRIVER] Legacy Kernel Caller',
    '[PROCESS] \\Device\\HarddiskVolume3\\Windows\\System32\\vmmem',
    'Virtual machine running',
    '',
    'EXECUTION:',
    'None.',
    '',
  ].join('\r\n');
  deepEqual(parsePowerRequests(held), [
    { section: 'SYSTEM', entry: '[DRIVER] Legacy Kernel Caller', detail: '' },
    {
      section: 'SYSTEM',
      entry: '[PROCESS] \\Device\\HarddiskVolume3\\Windows\\System32\\vmmem',
      detail: 'Virtual machine running',
    },
  ]);
  throws(
    () => parsePowerRequests('This command requires administrator privileges'),
    /no known section header: This command requires/,
  );
  throws(() => parsePowerRequests(''), /no known section header: \(empty\)/);
});

test('nibfinPowerCaller matches Podman, WSL and Nibfin but not the hosted agent or a driver', () => {
  for (const s of [
    '[PROCESS] \\Device\\HarddiskVolume3\\Program Files\\RedHat\\Podman\\podman.exe',
    '[PROCESS] \\Device\\HarddiskVolume3\\Program Files\\RedHat\\Podman\\gvproxy.exe',
    '[PROCESS] \\Device\\HarddiskVolume3\\Windows\\System32\\wsl.exe',
    '[PROCESS] \\Device\\HarddiskVolume3\\Program Files\\WSL\\wslservice.exe',
    '[PROCESS] vmmem',
    '[SERVICE] LxssManager',
    '[PROCESS] \\Device\\HarddiskVolume3\\Users\\runner\\AppData\\Local\\GitHub CLI\\extensions\\gh-nibfin\\gh-nibfin.exe',
  ])
    equal(nibfinPowerCaller(s), true, s);
  equal(nibfinPowerCaller('[PROCESS] \\Device\\HarddiskVolume2\\actions-runner\\bin\\Runner.Listener.exe'), false);
  equal(nibfinPowerCaller('[DRIVER] Legacy Kernel Caller'), false);
});

test('overrideLines skips headers and blanks; gained lines are found', () => {
  const before = '[SERVICE]\r\n\r\n[PROCESS]\r\n\r\n[DRIVER]\r\n';
  deepEqual(overrideLines(before), []);
  const now = '[SERVICE]\r\n\r\n[PROCESS]\r\nwsl.exe SYSTEM\r\n\r\n[DRIVER]\r\n';
  const had = new Set(overrideLines(before));
  deepEqual(
    overrideLines(now).filter((l) => !had.has(l)),
    ['[PROCESS] wsl.exe SYSTEM'],
  );
});

test('readHostState on Windows records requestsOverride instead of throwing when powercfg fails', async () => {
  const run: HostRun = async (argv) => {
    if (argv[0] === 'powershell') return { code: 0, stdout: '["\\\\A"]', stderr: '' };
    if (argv[0] === 'powercfg') return { code: 1, stdout: '', stderr: 'Access denied' };
    throw new Error(`unexpected ${argv.join(' ')}`);
  };
  const s = await readHostState(run, 'windows');
  equal(s.platform, 'windows');
  if (s.platform !== 'windows') return;
  deepEqual(s.tasks, ['\\A']);
  equal(s.requestsOverride.ok, false);
  match(s.requestsOverride.output, /powercfg \/requestsoverride exited 1: Access denied/);
  const thrown = await readRequestsOverride(async () => {
    throw new Error('spawn powercfg ENOENT');
  });
  deepEqual(thrown, { ok: false, output: 'powercfg /requestsoverride: spawn powercfg ENOENT' });
  deepEqual(await readRequestsOverride(async () => ({ code: 0, stdout: '[SERVICE]\n', stderr: '' })), {
    ok: true,
    output: '[SERVICE]\n',
  });
});

// ---- The scenario against a fake host, with a clock that only moves by its own waits. ----

const POWER = 'DISPLAY:\nNone.\n\nSYSTEM:\nNone.\n';

/** runner-always-on over a nibfin-host that serves its slots; `during` runs while the scenario waits idle. */
function alwaysOn(platform: 'linux' | 'windows', during: (h: ReturnType<typeof setup>) => void = () => {}) {
  const h = setup({
    respond: (argv): Partial<ExecResult> | undefined => {
      const x = argv.join(' ');
      if (argv[0] === 'busctl') return { stdout: '{"type":"a(ssssuu)","data":[[]]}' };
      if (x.startsWith('systemctl show -p LoadState')) return { stdout: 'loaded\nloaded\n' };
      if (x === 'powercfg /requests') return { stdout: POWER };
      if (argv[0] === 'powershell') return { stdout: '[]' };
      return undefined;
    },
  });
  h.kit.platform = platform;
  const sleep = h.kit.sleep;
  let callsAtWait: [number, number] | undefined;
  h.kit.sleep = async (ms) => {
    if (ms === ALWAYS_ON_WAIT_MS) {
      const at = h.calls.length;
      during(h);
      callsAtWait = [at, h.calls.length];
    }
    await sleep(ms);
  };
  const hostBefore =
    platform === 'linux'
      ? { platform, units: [], linger: 'no', systemFiles: [], readAt: 1, pathDirs: [] }
      : { platform, wslconfig: null, tasks: [], requestsOverride: { ok: true, output: '' } };
  const ctx = context(h.kit.github, {
    exec: (argv, o) => h.kit.exec(argv, o),
    target: { ghNibfinCommit: 'a'.repeat(40), platform, realAi: false },
    facts: () => ({ commands: [{ args: ['runner', 'add'], code: 0 }], imageDigest: 'sha256:x', runnerCount: 2, hostBefore }),
  });
  const run = async () => createRunnerAlwaysOn({ host: () => h.kit, uid: 1001 }).run(ctx);
  return { h, run, callsAtWait: () => callsAtWait };
}

for (const platform of ['linux', 'windows'] as const) {
  test(`runner-always-on on ${platform} passes when the same container still runs and is connected`, async () => {
    const t = alwaysOn(platform);
    const out = await t.run();
    equal(out.status, 'passed', out.reason);
    match(out.reason, /after 300 s idle, the container c10+ of nibfin-host still runs and is connected/);
    equal(t.h.kit.now(), ALWAYS_ON_WAIT_MS);
    const after = t.h.calls.slice(t.callsAtWait()?.[1]).map((c) => c.argv.join(' '));
    if (platform === 'windows') equal(after[0], 'podman machine inspect');
  });

  test(`runner-always-on on ${platform} fails when nibfin-host was restarted during the wait, even if it serves again`, async () => {
    const out = await alwaysOn(platform, (h) => void h.nibfin.respond(['systemctl', '--user', 'restart', h.nibfin.unit])).run();
    equal(out.status, 'failed');
    match(out.reason, /^R5\.11: the container nibfin-host-1-e2e is c20+ after 300 s idle and was c10+ before, so nibfin-host stopped and started again during the wait$/);
  });

  test(`runner-always-on on ${platform} passes when a dropped link is back in time, and quotes the host when it is not`, async () => {
    for (const back of [true, false]) {
      const t = alwaysOn(platform, ({ nibfin, kit }) => {
        nibfin.link = { state: 'connecting' };
        const sleep = kit.sleep;
        kit.sleep = async (ms) => {
          await sleep(ms);
          if (back && kit.now() >= ALWAYS_ON_WAIT_MS + 30_000) nibfin.link = { state: 'connected' };
        };
      });
      const out = await t.run();
      equal(out.status, back ? 'passed' : 'failed', out.reason);
      if (back) equal(t.h.kit.now(), ALWAYS_ON_WAIT_MS + 30_000);
      else
        match(
          out.reason,
          /^R5\.11: after 300 s idle: timed out after 300 s waiting for nibfin-host to be connected to the Worker; nibfin-host desk-1a2b3c4d: service active, link connecting/,
        );
    }
  });
}

test('runner-always-on fails on the first read when the service is not active after the wait', async () => {
  const t = alwaysOn('linux', (h) => (h.nibfin.service = 'failed'));
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /nibfin-host's service is failed after 300 s idle, expected active; nibfin-host desk-1a2b3c4d: service failed/);
  match(out.reason, /podman container inspect nibfin-host-1-e2e exited 125/);
  match(out.reason, /user unit nibfin-host-1-e2e\.service is not active after 300 s idle \(ActiveState=failed/);
  equal(t.h.kit.now(), ALWAYS_ON_WAIT_MS);
});

test('runner-always-on fails when nibfin-host is down before the wait, and has no subject when it is not installed', async () => {
  const down = alwaysOn('linux');
  down.h.nibfin.link = { state: 'connecting' };
  match((await down.run()).reason, /before the wait, .*nibfin-host does not serve its slots: its link to the Worker is connecting; nibfin-host desk/);

  const none = alwaysOn('linux');
  const status = { host: { nibfinHost: { installed: false, slots: [], jobs: [] } }, nibfin: { path: 'worker', host: 'absent' } };
  none.h.kit.ghNibfin = async () => ({ code: 0, stdout: JSON.stringify(status), stderr: '' });
  const out = await none.run();
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: nibfin-host is not installed/);
  equal(none.h.kit.now(), 0);
});

test('runner-always-on on Windows names a machine that stopped during the wait', async () => {
  const out = await alwaysOn('windows', (h) => {
    h.nibfin.machine = 'stopped';
    h.nibfin.service = 'inactive';
  }).run();
  match(out.reason, /^R5\.11: podman machine is stopped after 300 s idle, expected running; /);
});

test('runner-always-on on Linux fails for a unit in a login session and one without a main process', async () => {
  const session = alwaysOn('linux');
  session.h.nibfin.unitProps = { ControlGroup: '/user.slice/user-1001.slice/session-3.scope' };
  match((await session.run()).reason, /does not run under user@1001\.service outside any login session \(.*ControlGroup=\S+session-3\.scope/);
  const noPid = alwaysOn('linux');
  noPid.h.nibfin.unitProps = { MainPID: undefined };
  const out = await noPid.run();
  match(out.reason, /user unit nibfin-host-1-e2e\.service has no main process/);
  ok(!noPid.h.calls.some((c) => c.argv.join(' ') === 'cat /proc/500/cgroup'));
});
