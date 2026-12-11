import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import {
  cgroupOf,
  containerProblem,
  inUserManager,
  parseShow,
  readCgroup,
  readHostContainer,
  readHostUnit,
  showText,
} from '../../scenarios/lib/host-unit.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { IMAGE } from './nibfin-host.ts';
import { setup } from './kit.ts';

type Platform = 'linux' | 'windows';

function harness(platform: Platform, respond?: (argv: string[]) => Partial<ExecResult> | undefined) {
  const h = setup(respond ? { respond } : {});
  h.kit.platform = platform;
  h.kit.env = { XDG_RUNTIME_DIR: '/run/user/1001' };
  return h;
}

test('systemctl show lines, with CRLF and values that hold an equals sign', () => {
  deepEqual(parseShow('banner\r\nActiveState=active\r\nFragmentPath=/h/x=y\r\nSourcePath=\r\n'), {
    ActiveState: 'active',
    FragmentPath: '/h/x=y',
    SourcePath: '',
  });
  deepEqual(parseShow(''), {});
});

test('a cgroup is placed under the user manager, not in a session', () => {
  const unit = '/user.slice/user-1001.slice/user@1001.service/app.slice/x.service';
  equal(cgroupOf(`0::${unit}\n`), unit);
  equal(cgroupOf('12:pids:/user.slice\n1:name=systemd:/user.slice/user-1001.slice/session-3.scope\n'), undefined);
  equal(inUserManager(unit, 1001), true);
  equal(inUserManager(unit, 1002), false);
  equal(inUserManager(unit, undefined), false);
  equal(inUserManager('/user.slice/user-1001.slice/session-3.scope', 1001), false);
  equal(inUserManager('/system.slice/nibfin-host-1-e2e.service', 1001), false);
  equal(inUserManager(undefined, 1001), false);
});

for (const platform of ['linux', 'windows'] as const) {
  test(`${platform}: the service and the container of the test owner's nibfin-host are read`, async () => {
    const h = harness(platform);
    const unit = await readHostUnit(h.kit);
    deepEqual(unit, {
      unit: 'nibfin-host-1-e2e.service',
      ActiveState: 'active',
      SubState: 'running',
      UnitFileState: 'generated',
      ControlGroup: h.nibfin.controlGroup,
      MainPID: '500',
      FragmentPath: '/run/user/1001/systemd/generator/nibfin-host-1-e2e.service',
      SourcePath: '/h/.config/containers/systemd/nibfin-host-1-e2e.container',
    });
    const dir = `${h.nibfin.data}/nibfin/host/1-e2e`;
    const container = await readHostContainer(h.kit);
    deepEqual(container, {
      name: 'nibfin-host-1-e2e',
      id: h.nibfin.containerId,
      image: IMAGE,
      running: true,
      pid: 600,
      command: ['nibfin', 'host', 'run'],
      mounts: [{ source: dir, destination: dir }],
    });
    equal(await containerProblem(h.kit, unit, container), undefined);
    const systemctl = h.calls.filter((c) => c.argv.join(' ').includes('--user'));
    equal(systemctl.length, 1);
    if (platform === 'linux') deepEqual(systemctl[0]?.options.env, { XDG_RUNTIME_DIR: '/run/user/1001' });
    else deepEqual(systemctl[0]?.argv.slice(0, 4), ['podman', 'machine', 'ssh', 'podman-machine-default']);
  });

  test(`${platform}: a failed command throws with its exit code and output; a missing property stays absent`, async () => {
    const down = harness(platform, (argv) =>
      argv.join(' ').includes('--user') || argv[0] === 'cat' || argv[4]?.startsWith('cat')
        ? { code: 4, stderr: 'Failed to connect to bus' }
        : undefined,
    );
    await rejects(readHostUnit(down.kit), /exited 4: Failed to connect to bus/);
    await rejects(readCgroup(down.kit, 600), /exited 4: Failed to connect to bus/);
    const h = harness(platform);
    h.nibfin.unitProps = { SourcePath: undefined, ControlGroup: '' };
    const unit = await readHostUnit(h.kit);
    equal('SourcePath' in unit, false);
    match(showText(unit), /ControlGroup=\(empty\)/);
    match(
      (await containerProblem(h.kit, unit, await readHostContainer(h.kit))) ?? '',
      /expected one below \(no ControlGroup\) of nibfin-host-1-e2e\.service/,
    );
    const silent = harness(platform, (argv) => (argv.join(' ').includes('--user') ? { stdout: 'banner\n' } : undefined));
    await rejects(readHostUnit(silent.kit), /systemctl --user show nibfin-host-1-e2e\.service printed no property: banner/);
  });
}

test('a container that is gone, or whose answer lacks a field, throws', async () => {
  const h = harness('linux');
  h.nibfin.inspected = { image: '' };
  await rejects(readHostContainer(h.kit), /podman container inspect nibfin-host-1-e2e did not print the id, image, state, command and mounts/);
  h.nibfin.service = 'inactive';
  await rejects(readHostContainer(h.kit), /podman container inspect nibfin-host-1-e2e exited 125: .*no such container/);
});

test('each start of the service makes a new container', async () => {
  const h = harness('linux');
  const { id } = await readHostContainer(h.kit);
  equal((await readHostContainer(h.kit)).id, id);
  await h.kit.exec(['systemctl', '--user', 'restart', 'nibfin-host-1-e2e.service']);
  equal((await readHostContainer(h.kit)).id === id, false);
});

test('a process directly in the cgroup of the service, or a stopped container, is a problem', async () => {
  const h = harness('linux');
  const unit = await readHostUnit(h.kit);
  h.nibfin.cgroup = `0::${h.nibfin.controlGroup}\n`;
  match((await containerProblem(h.kit, unit, await readHostContainer(h.kit))) ?? '', /expected one below/);
  h.nibfin.cgroup = '1:cpu:/x\n';
  match((await containerProblem(h.kit, unit, await readHostContainer(h.kit))) ?? '', /unknown \(read: 1:cpu:\/x\)/);
  h.nibfin.inspected = { running: false, pid: 0 };
  match((await containerProblem(h.kit, unit, await readHostContainer(h.kit))) ?? '', /is not running/);
});

test('an invalid user id or pid never reaches a command', async () => {
  const h = harness('windows');
  h.kit.github = { ...h.kit.github, rest: async () => ({ status: 200, data: { login: 'o', id: '1; rm' } }) } as unknown as typeof h.kit.github;
  await rejects(readHostUnit(h.kit), /the GitHub user id 1; rm is not a positive integer/);
  await rejects(readHostContainer(h.kit), /is not a positive integer/);
  for (const pid of [0, -1, 1.5, NaN]) await rejects(readCgroup(h.kit, pid), /is not a positive integer/);
  deepEqual(h.calls, []);
});
