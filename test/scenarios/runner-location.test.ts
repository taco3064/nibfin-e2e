import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import {
  VM_USER,
  parseVmUser,
  parseWinList,
  runnerLocation,
  serviceProgram,
  winHostProblems,
} from '../../scenarios/management/runner-location.ts';
import type { WinProcess, WinService } from '../../scenarios/management/runner-location.ts';
import { readMachine, runningMachines, shQuote, vmExec } from '../../scenarios/lib/vm.ts';
import { setup } from './kit.ts';

test('runner location: the VM user comes from the marked lines only', () => {
  const out = [
    'Welcome to Fedora',
    'banner nibfin-e2e uid 5',
    'nibfin-e2e uid 1000',
    'nibfin-e2e home /home/user',
    'nibfin-e2e config /home/user/.config',
    'nibfin-e2e data /home/user/my data',
  ];
  deepEqual(parseVmUser(out.join('\r\n')), {
    uid: 1000,
    home: '/home/user',
    config: '/home/user/.config',
    data: '/home/user/my data',
  });
  throws(() => parseVmUser(out.slice(0, 5).join('\n')), /the VM printed no usable data line: Welcome to Fedora/);
  throws(() => parseVmUser(out.join('\n').replace('uid 1000', 'uid x')), /no usable uid line/);
  throws(() => parseVmUser(''), /no usable uid line: no output/);
  ok(!VM_USER.includes('\n'));
});

test('runner location: PowerShell lists may be empty, one object or an array; other text is not quoted', () => {
  deepEqual(parseWinList(''), []);
  deepEqual(parseWinList('\uFEFF{"Name":"a"}\r\n'), [{ Name: 'a' }]);
  deepEqual(parseWinList('[{"Name":"a"},{"Name":"b"}]'), [{ Name: 'a' }, { Name: 'b' }]);
  throws(() => parseWinList('x.exe --key s3cret'), (e: Error) => e.message === '18 characters that are not JSON');
});

test('runner location: the program of a service path', () => {
  equal(serviceProgram('"C:\\Program Files\\x\\a.exe" run'), 'C:\\Program Files\\x\\a.exe');
  equal(serviceProgram('C:\\Program Files\\x\\a.exe run'), 'C:\\Program Files\\x\\a.exe');
  equal(serviceProgram(' C:\\x\\a '), 'C:\\x\\a');
});

const proc = (o: Partial<WinProcess>): WinProcess => ({ ProcessId: 9, Name: 'x.exe', ExecutablePath: null, CommandLine: null, ...o });
const service = (o: Partial<WinService>): WinService => ({ Name: 's', State: 'Running', PathName: 'C:\\x\\s.exe', ...o });

test('runner location: nibfin-host on the Windows host is found by its name, its program or its command line', () => {
  const found = [
    proc({ Name: 'nibfin-host.exe' }),
    proc({ ExecutablePath: 'C:\\Nibfin-Host\\run.exe' }),
    proc({ CommandLine: '"C:\\Program Files\\nibfin.exe" host run' }),
    proc({ CommandLine: 'node C:\\x\\nibfin.js "host" "run" --x' }),
    proc({ CommandLine: 'nibfin host run' }),
  ];
  for (const p of found) equal(winHostProblems([p], []).length, 1, JSON.stringify(p));
  const others = [
    proc({}),
    proc({ Name: null }),
    proc({ Name: 'Runner.Listener.exe', ExecutablePath: 'C:\\actions-runner\\bin\\Runner.Listener.exe' }),
    proc({ CommandLine: 'gh nibfin status --json' }),
    proc({ CommandLine: 'podman exec nibfin-host-1-e2e nibfin host log 5' }),
  ];
  deepEqual(winHostProblems(others, [service({}), service({ Name: 'actions.runner.o-r.h' }), service({ PathName: null })]), []);
  equal(winHostProblems([], [service({ Name: 'nibfin-host-1-e2e' }), service({ PathName: '"C:\\x\\nibfin-host.exe" run' })]).length, 2);
});

test('runner location: machine reads and ssh fail loudly', async () => {
  const exec = (r: Partial<ExecResult>) => async () => ({ code: 0, stdout: '', stderr: '', ...r });
  deepEqual(await readMachine(exec({ stdout: '[{"Name":"m","State":"running"}]' })), { name: 'm', state: 'running' });
  await rejects(readMachine(exec({ code: 125, stderr: 'no machine' })), /podman machine inspect exited 125: no machine/);
  await rejects(readMachine(exec({ stdout: '[]' })), /reports no Name/);
  await rejects(vmExec(exec({ code: 255, stderr: 'refused' }), 'm', 'true'), /podman machine ssh m … exited 255: refused/);
  equal(shQuote("a'b"), `'a'\\''b'`);
  deepEqual(await runningMachines(exec({ stdout: '[]' })), []);
  deepEqual(
    await runningMachines(exec({ stdout: '[{"Name":"a","Running":false},{"Name":"b","Running":true}]' })),
    ['b'],
  );
  await rejects(runningMachines(exec({ stdout: '{"Name":"a"}' })), /did not print a JSON array/);
  await rejects(runningMachines(exec({ code: 125, stderr: 'boom' })), /podman machine list exited 125: boom/);
});

// ---- The scenario against a fake host and VM. ----

const PROCS = [proc({ ProcessId: 4, Name: 'System' }), proc({ ProcessId: 100, Name: 'Runner.Listener.exe' })];

function scenario(
  platform: 'linux' | 'windows',
  o: { processes?: unknown[]; services?: unknown[]; respond?: (a: string) => Partial<ExecResult> | undefined } = {},
) {
  const h = setup({
    respond: (argv) => {
      const own = o.respond?.(argv.join(' '));
      if (own || argv[0] !== 'powershell') return own;
      const list = argv.at(-1)?.includes('Win32_Process') ? (o.processes ?? PROCS) : (o.services ?? [service({})]);
      return { stdout: JSON.stringify(list) };
    },
  });
  h.kit.platform = platform;
  h.kit.env = { HOME: '/h', XDG_DATA_HOME: h.nibfin.data, XDG_RUNTIME_DIR: '/run/user/1001' };
  const s = runnerLocation(() => h.kit, { uid: 1001 });
  return { h, s, run: () => s.run({ target: { platform } } as RunContext) };
}

test('runner-location declares R5.10 on linux and windows', () => {
  const { s } = scenario('linux');
  deepEqual([s.id, s.rules, s.platforms, s.requires], ['runner-location', ['R5.10'], ['linux', 'windows'], ['nibfin']]);
});

test('runner-location passes on Linux with nibfin-host as a quadlet user service on the host', async () => {
  const { h, run } = scenario('linux');
  const out = await run();
  equal(out.status, 'passed', out.reason);
  match(
    out.reason,
    /nibfin-host-1-e2e\.service, generated from \/h\/\.config\/containers\/systemd\/nibfin-host-1-e2e\.container, runs the container nibfin-host-1-e2e with \S+\/nibfin\/host\/1-e2e under user@1001\.service on the Linux host/,
  );
  ok(!h.calls.some((c) => c.argv.includes('ssh') || c.argv[0] === 'powershell'));
  // No GitHub runner registration is read.
  deepEqual(h.fake.writes, []);
});

test('runner-location passes on Windows with nibfin-host in the VM; a GitHub runner on the host does not matter', async () => {
  const { h, run } = scenario('windows');
  const out = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /none of 2 processes and 1 services of the Windows host is nibfin-host/);
  match(out.reason, /under user@1001\.service inside podman machine podman-machine-default/);
  ok(!h.calls.some((c) => c.argv[0] === 'systemctl' || c.argv[0] === 'cat'));
  ok(!h.calls.some((c) => c.argv[0] === 'powershell' && /nibfin/i.test(c.argv.join(' '))));
});

type Host = ReturnType<typeof setup>['nibfin'];
/** Each row of the install path wrong once, and the failure that names what was read. */
const WRONG: [string, (n: Host) => void, RegExp][] = [
  ['an inactive unit', (n) => (n.unitProps = { ActiveState: 'failed' }), /is ActiveState=failed UnitFileState=generated, expected active and generated/],
  ['an enabled unit', (n) => (n.unitProps = { UnitFileState: 'enabled' }), /UnitFileState=enabled, expected active and generated/],
  [
    'another quadlet',
    (n) => (n.unitProps = { SourcePath: '/etc/containers/systemd/nibfin-host-1-e2e.container' }),
    /is generated from \/etc\/containers\/systemd\/nibfin-host-1-e2e\.container, expected \/h\/\.config\/containers\/systemd\/nibfin-host-1-e2e\.container/,
  ],
  ['no quadlet', (n) => (n.unitProps = { SourcePath: undefined }), /is generated from \(no SourcePath\)/],
  [
    'a login session',
    (n) => (n.unitProps = { ControlGroup: '/user.slice/user-1001.slice/session-3.scope' }),
    /runs in cgroup \/user\.slice\/user-1001\.slice\/session-3\.scope, expected one under user@1001\.service and in no login session/,
  ],
  ['a stopped container', (n) => (n.inspected = { running: false }), /the container nibfin-host-1-e2e \(c10+\) is not running/],
  ['a container elsewhere', (n) => (n.cgroup = '0::/machine.slice/x\n'), /process 600 of the container nibfin-host-1-e2e is in cgroup \/machine\.slice\/x, expected one below/],
  [
    'another mount',
    (n) => (n.inspected = { mounts: [{ Source: '/h/x', Destination: `${n.data}/nibfin/host/1-e2e` }] }),
    /does not mount \S+\/nibfin\/host\/1-e2e at the same path; its mounts: \/h\/x:/,
  ],
];
for (const platform of ['linux', 'windows'] as const)
  for (const [what, change, want] of WRONG)
    test(`runner-location on ${platform} fails with ${what}`, async () => {
      const { h, run } = scenario(platform);
      change(h.nibfin);
      const out = await run();
      equal(out.status, 'failed');
      match(out.reason, want);
    });

test('runner-location on Linux fails with a running podman machine', async () => {
  const { run } = scenario('linux', {
    respond: (a) => (a === 'podman machine list --format json' ? { stdout: '[{"Name":"m","Running":true}]' } : undefined),
  });
  match((await run()).reason, /^R5\.10: podman machine m is running; on Linux nibfin-host runs directly on the host$/);
});

test('runner-location on Windows names nibfin-host on the host without its command line', async () => {
  const { run } = scenario('windows', {
    processes: [...PROCS, proc({ ProcessId: 77, Name: 'nibfin.exe', CommandLine: 'nibfin.exe host run --key s3cret' })],
    services: [service({ Name: 'nibfin-host', PathName: 'C:\\x\\svc.exe --key s3cret' })],
  });
  const out = await run();
  equal(out.status, 'failed');
  match(out.reason, /the Windows host runs nibfin-host as the process nibfin\.exe PID 77; nibfin-host must run inside the podman machine VM/);
  match(out.reason, /has nibfin-host as the service nibfin-host \(Running\)/);
  ok(!out.reason.includes('s3cret'));
});

test('runner-location on Windows does not pass on a process list it could not read, and quotes none of it', async () => {
  for (const [answer, want] of [
    [{ code: 1, stdout: '[{"CommandLine":"s3cret', stderr: 'Access denied' }, /Win32_Process exited 1: Access denied/],
    [{ stdout: '[{"CommandLine":"s3cret' }, /Win32_Process printed 23 characters that are not JSON: no error output/],
    [{ stdout: '' }, /Win32_Process listed nothing/],
  ] as [Partial<ExecResult>, RegExp][]) {
    const { run } = scenario('windows', { respond: (a) => (a.includes('Win32_Process') ? answer : undefined) });
    const out = await run();
    equal(out.status, 'failed');
    match(out.reason, want);
    ok(!out.reason.includes('s3cret'));
  }
});

test('runner-location on Windows fails with a stopped machine and reads nothing inside it', async () => {
  const { h, run } = scenario('windows');
  h.nibfin.machine = 'stopped';
  match((await run()).reason, /^R5\.10: podman machine podman-machine-default is stopped, expected running$/);
  ok(!h.calls.some((c) => c.argv.includes('ssh')));
});
