import { deepEqual, equal, match, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPodmanMachineDetached,
  machineState,
  parseProcesses,
  parseTaskRun,
  provisioningAdd,
  strandedConsoles,
  taskEnded,
  unitDetached,
} from '../../scenarios/management/podman-machine-detached.ts';
import type { Snapshot } from '../../scenarios/management/podman-machine-detached.ts';
import { startsMachine, startTask } from '../../scenarios/lib/start-task.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import { context } from './fake.ts';
import { setup } from './kit.ts';

const before = parseTaskRun('{"state":"Ready","lastRunTime":"2026-11-27T08:00:00.0000000+00:00","lastResult":0}');
const run = (state: string, lastRunTime: string, lastResult?: number) => ({ state, lastRunTime, lastResult });
const T2 = '2026-11-27T09:00:00.0000000+00:00';

test('task run: parsed and judged ended only after a new, final run', () => {
  deepEqual(before, { state: 'Ready', lastRunTime: '2026-11-27T08:00:00.0000000+00:00', lastResult: 0 });
  equal(taskEnded(run('Ready', T2, 0), before), true);
  equal(taskEnded(run('Ready', T2, 1), before), true);
  equal(taskEnded(run('Running', T2, 0), before), false);
  equal(taskEnded(run('Queued', T2, 0), before), false);
  equal(taskEnded(run('Ready', T2, 0x41301), before), false);
  equal(taskEnded(run('Ready', T2, 0x41303), before), false);
  equal(taskEnded(run('Ready', T2), before), false);
  equal(taskEnded(run('Ready', before.lastRunTime, 0), before), false);
  equal(parseTaskRun('{"state":"Ready","lastResult":"x"}').lastResult, undefined);
  throws(() => parseTaskRun('Get-ScheduledTaskInfo : not found'), /not JSON: Get-ScheduledTaskInfo/);
  throws(() => parseTaskRun('[1]'), /has no state/);
});

const p = (pid: number, ppid: number, name: string, created: string) => ({ pid, ppid, name, created });
const at = (m: number) => `2026-11-27T08:${String(m).padStart(2, '0')}:00.0000000+00:00`;
const base: Snapshot = {
  self: 100,
  procs: [
    p(4, 0, 'System', at(0)),
    p(10, 4, 'explorer.exe', at(1)),
    p(50, 999, 'conhost.exe', at(1)),
    p(100, 10, 'powershell.exe', at(2)),
    p(101, 100, 'conhost.exe', at(2)),
  ],
};

test('process snapshot: lenient parse, malformed input throws', () => {
  const s = parseProcesses(
    JSON.stringify({
      self: 7,
      procs: [{ pid: 1, ppid: 0, name: 'a', created: at(1) }, { name: 'no pid' }, { pid: 'x' }, { pid: 2 }],
    }),
  );
  deepEqual(s, { self: 7, procs: [p(1, 0, 'a', at(1)), p(2, -1, '', '')] });
  throws(() => parseProcesses('not json'), /not JSON/);
  throws(() => parseProcesses('{"self":1}'), /no procs array/);
});

test('stranded consoles: orphaned new consoles and new podman.exe are flagged', () => {
  const after: Snapshot = {
    self: 300,
    procs: [
      ...base.procs.filter((x) => x.pid !== 100 && x.pid !== 101),
      p(300, 10, 'powershell.exe', at(9)),
      p(301, 300, 'conhost.exe', at(9)), // the snapshot's own console
      p(200, 777, 'conhost.exe', at(5)), // opener gone
      p(201, 10, 'conhost.exe', at(5)), // opener alive
      p(202, 203, 'OpenConsole.exe', at(5)), // pid 203 reused by a later process
      p(203, 10, 'notepad.exe', at(7)),
      p(204, 10, 'podman.exe', at(6)),
    ],
  };
  const flagged = strandedConsoles(base, after);
  deepEqual(
    flagged.map((x) => [x.pid, x.name]),
    [
      [200, 'conhost.exe'],
      [202, 'OpenConsole.exe'],
      [204, 'podman.exe'],
    ],
  );
  match(flagged[2]?.why ?? '', /podman\.exe still alive \(parent explorer\.exe\)/);
  // The pre-existing orphaned conhost (pid 50) and the earlier snapshot's own processes are not flagged.
  deepEqual(strandedConsoles(base, { ...base, self: 999 }), []);
});

test('start task: the task that runs podman machine start', () => {
  const d = (execute: string, args: string) => ({
    actions: [{ execute, arguments: args }],
    triggers: [],
    repetitions: [],
  });
  const picked = startTask([
    { t: '\\Other\\x', d: d('C:\\x.exe', 'machine start') },
    { t: '\\Nibfin\\start', d: d('C:\\Program Files\\RedHat\\Podman\\podman.exe', 'machine start') },
  ]);
  equal(picked?.t, '\\Nibfin\\start');
  equal(startTask([{ t: '\\a', d: d('podman.exe', 'machine stop') }]), undefined);
  const conhost = startTask([
    { t: '\\Other\\x', d: d('conhost.exe', '--headless C:\\x.exe machine start') },
    {
      t: '\\Nibfin podman machine',
      d: d('conhost.exe', '--headless C:\\Program Files\\RedHat\\Podman\\podman.exe machine start podman-machine-default'),
    },
  ]);
  equal(conhost?.t, '\\Nibfin podman machine');
});

test('start task: podman run directly, quoted or not, with any path', () => {
  const ok = (execute: string, args = 'machine start') => equal(startsMachine({ execute, arguments: args }), true, execute);
  ok('podman');
  ok('podman.exe');
  ok('PODMAN.EXE');
  ok('C:\\Program Files\\RedHat\\Podman\\podman.exe');
  ok('"C:\\Program Files\\RedHat\\Podman\\podman.exe"');
  ok(' "C:\\Podman\\podman.exe" ');
  ok('/usr/bin/podman', 'machine start podman-machine-default');
});

test('start task: podman run through conhost --headless, quoted or not, with any path', () => {
  const ok = (execute: string, args: string) => equal(startsMachine({ execute, arguments: args }), true, `${execute} ${args}`);
  const podman = 'C:\\Program Files\\RedHat\\Podman\\podman.exe';
  for (const execute of ['conhost.exe', 'conhost', 'C:\\Windows\\System32\\conhost.exe', '"C:\\Windows\\System32\\conhost.exe"']) {
    ok(execute, `--headless ${podman} machine start podman-machine-default`);
    ok(execute, `--headless "${podman}" machine start podman-machine-default`);
  }
  ok('conhost.exe', '--headless podman.exe machine start');
  ok('conhost.exe', '--headless podman machine start');
  ok('conhost.exe', `--headless --width 80 "${podman}" machine start`);
  ok('conhost.exe', `--width 80 --headless ${podman} machine start`);
});

test('start task: other subcommands, other programs and conhost without --headless are not the start task', () => {
  const no = (execute: string, args: string) => equal(startsMachine({ execute, arguments: args }), false, `${execute} ${args}`);
  no('podman.exe', 'machine stop');
  no('C:\\Podman\\podman.exe', 'machine list');
  no('conhost.exe', '--headless podman.exe machine stop');
  no('conhost.exe', '--headless "C:\\Podman\\podman.exe" machine stop podman-machine-default');
  no('conhost.exe', 'C:\\Podman\\podman.exe machine start');
  no('conhost.exe', '--headlessly podman.exe machine start');
  no('conhost.exe', 'podman.exe machine start --headless');
  no('conhost.exe', '--headless C:\\x.exe machine start');
  no('conhost.exe', '--headless C:\\notpodman.exe machine start');
  no('C:\\x.exe', 'machine start');
  no('notpodman.exe', 'machine start');
  no('C:\\Tools\\notpodman.exe', 'machine start');
  no('cmd.exe', '/c podman.exe machine start');
  no('notconhost.exe', '--headless podman.exe machine start');
});

test('podman machine inspect: the state, or a throw', () => {
  equal(machineState('[{"Name":"podman-machine-default","State":"running"}]'), 'running');
  throws(() => machineState('[]'), /no State/);
  throws(() => machineState('Error: no machine'));
});

test('user unit: active under user@<uid>.service and not in a session scope', () => {
  const show = (ActiveState: string, ControlGroup: string) => ({ unit: 'x.service', ActiveState, ControlGroup });
  equal(
    unitDetached(show('active', '/user.slice/user-1001.slice/user@1001.service/app.slice/x.service'), 1001),
    undefined,
  );
  match(
    unitDetached(show('active', '/user.slice/user-1001.slice/session-3.scope'), 1001) ?? '',
    /not in a login session; it is active in \S+session-3\.scope/,
  );
  match(
    unitDetached(show('inactive', '/user.slice/user-1001.slice/user@1001.service/app.slice/x.service'), 1001) ?? '',
    /it is inactive in/,
  );
  match(
    unitDetached(show('active', '/user.slice/user-1002.slice/user@1002.service/app.slice/x.service'), 1001) ?? '',
    /must be active under user@1001\.service.* it is active in \S+user-1002/,
  );
  match(unitDetached({ unit: 'x.service' }, 1001) ?? '', /it is of unknown state in no control group \(no property\)/);
});

// ---- The scenario against a fake host, with a clock that only moves by its own waits. ----

const TASK = '\\Nibfin podman machine';

/**
 * podman-machine-detached over a nibfin-host that serves two slots. On Windows stopping the machine
 * takes nibfin-host down and starting it brings it back; `onStart` replaces what a start does.
 */
function detached(platform: 'linux' | 'windows', o: { onStart?: (start: () => void, by: 'task' | 'podman') => void } = {}) {
  let taskRuns = 0;
  const start = () => {
    h.nibfin.machine = 'running';
    void h.nibfin.respond(['systemctl', '--user', 'restart', h.nibfin.unit]);
  };
  const started = (by: 'task' | 'podman') => (o.onStart ? o.onStart(start, by) : start());
  const h: ReturnType<typeof setup> = setup({
    respond: (argv): Partial<ExecResult> | undefined => {
      const x = argv.join(' ');
      if (x === 'systemctl --user list-unit-files --no-legend --plain') return { stdout: 'a.service enabled enabled\n' };
      if (argv[0] === 'loginctl') return { stdout: 'yes\n' };
      if (x === 'podman machine stop') {
        h.nibfin.machine = 'stopped';
        h.nibfin.service = 'inactive';
        return {};
      }
      if (x === 'podman machine start') {
        started('podman');
        return {};
      }
      if (argv[0] === 'powercfg') return { stdout: '' };
      if (argv[0] !== 'powershell') return undefined;
      const script = argv.at(-1) as string;
      if (script.startsWith('Start-ScheduledTask')) {
        taskRuns++;
        started('task');
        return {};
      }
      if (script.includes('Get-ScheduledTaskInfo'))
        return { stdout: JSON.stringify({ state: 'Ready', lastRunTime: taskRuns ? T2 : '', lastResult: taskRuns ? 0 : 0x41303 }) };
      if (script.includes('Win32_Process')) return { stdout: '{"self":1,"procs":[]}' };
      if (script.includes('$t.Actions')) return { stdout: '{"actions":[{"execute":"podman.exe","arguments":"machine start"}],"triggers":[]}' };
      return { stdout: JSON.stringify([TASK]) };
    },
  });
  h.kit.platform = platform;
  const hostBefore =
    platform === 'linux'
      ? { platform, units: [], linger: 'no', systemFiles: [], readAt: 1, pathDirs: [] }
      : { platform, wslconfig: null, tasks: [], requestsOverride: { ok: true, output: '' } };
  const deferred: (() => Promise<void>)[] = [];
  const ctx = context(h.kit.github, {
    exec: (argv, opts) => h.kit.exec(argv, opts),
    target: { ghNibfinCommit: 'a'.repeat(40), platform, realAi: false },
    facts: () => ({ commands: [{ args: ['station', 'add', 'claude', '--jobs', '2', '--yes'], code: 0 }], imageDigest: 'sha256:x', runnerCount: 2, hostBefore }),
    defer: ((fn: () => Promise<void>) => void deferred.push(fn)) as RunContext['defer'],
  });
  const ran = (command: string) => h.calls.filter((c) => c.argv.join(' ') === command).length;
  return { h, ran, deferred, run: async () => createPodmanMachineDetached({ host: () => h.kit, uid: 1001 }).run(ctx) };
}

test("podman-machine-detached on Linux judges nibfin-host's own unit", async () => {
  const good = await detached('linux').run();
  equal(good.status, 'passed', good.reason);
  const t = detached('linux');
  t.h.nibfin.unitProps = { ControlGroup: '/user.slice/user-1001.slice/session-3.scope' };
  match((await t.run()).reason, /^R5\.12: user unit nibfin-host-1-e2e\.service must be active under user@1001\.service and not in a login session; it is active in \S+session-3\.scope/);
});

test('podman-machine-detached on Windows passes when nibfin-host serves before the stop and after the task', async () => {
  const t = detached('windows');
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /task \\Nibfin podman machine restarted the machine and ended \(last result 0x0\)/);
  equal(t.ran('podman machine stop'), 1);
  equal(t.ran('podman machine start'), 0);
  equal(t.deferred.length, 1);
});

test('podman-machine-detached on Windows does not stop the machine while a slot is busy, and names a nibfin-host that is down', async () => {
  const busy = detached('windows');
  busy.h.nibfin.busy = { scripted: 1 };
  const out = await busy.run();
  equal(out.status, 'failed');
  match(out.reason, /^R5\.12: the Runner slots did not get idle, so the machine was not stopped: .*busy: 1 of 2 scripted/);
  equal(busy.ran('podman machine stop'), 0);

  const down = detached('windows');
  down.h.nibfin.link = { state: 'connecting' };
  match((await down.run()).reason, /after the station add that started the machine exited \(code 0\): its link to the Worker is connecting; nibfin-host desk/);
  equal(down.ran('podman machine stop'), 0);
});

test('podman-machine-detached on Windows fails when nibfin-host is down or short of slots after the task', async () => {
  const down = detached('windows', { onStart: (start) => (start(), (down.h.nibfin.service = 'failed')) });
  const out = await down.run();
  equal(out.status, 'failed');
  match(out.reason, /nibfin-host does not serve its slots 120 s after task \\Nibfin podman machine restarted the machine: its service is failed; nibfin-host desk/);
  match(out.reason, /restore: timed out after 300 s waiting for nibfin-host to serve its slots again; last seen: its service is failed/);

  const short = detached('windows', { onStart: (start) => (short.h.nibfin.install({ scripted: 1 }), start()) });
  match((await short.run()).reason, /: it has 1 slot\(s\), expected the 2 provisioned; nibfin-host desk/);
});

test('podman-machine-detached on Windows starts a machine the task left stopped, and reads status again until it answers', async () => {
  const t = detached('windows', { onStart: (start, by) => void (by === 'podman' && start()) });
  const ghNibfin = t.h.kit.ghNibfin;
  let failures = 2;
  t.h.kit.ghNibfin = async (args) =>
    t.ran('podman machine start') && failures-- > 0 ? { code: 1, stdout: '', stderr: 'machine_starting' } : ghNibfin(args);
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /podman machine is stopped 120 s after task/);
  ok(!out.reason.includes('restore:'), out.reason);
  equal(t.ran('podman machine start'), 1);
  equal(failures, -1);
  equal(t.h.nibfin.machine, 'running');
});

test('provisioning add: only a first recorded station add with an exit code started the machine', () => {
  const add = { args: ['station', 'add', 'claude', '--jobs', '2', '--yes'], code: 0 };
  equal(provisioningAdd([add]), add);
  equal(provisioningAdd([]), undefined);
  equal(provisioningAdd([{ args: ['runner', 'add', 'claude'], code: 0 }]), undefined);
  equal(provisioningAdd([{ args: ['station', 'list'], code: 0 }, add]), undefined);
});
