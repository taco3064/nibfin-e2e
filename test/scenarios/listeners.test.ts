// Whether nibfin-host's container publishes or listens on a port (Proposal R6.33).
import { deepEqual, equal, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { parseListeners, parsePorts, readHostPorts } from '../../scenarios/lib/listeners.ts';
import { setup } from './kit.ts';
import { TCP6_HEADER, TCP_HEADER, socketRow } from './nibfin-host.ts';

test('only rows in the listening state count, with their decoded IPv4 or IPv6 address and port', () => {
  const v4 = [TCP_HEADER, socketRow('0100007F:1F90', '0A'), socketRow('0500000A:C350', '01', '08080808:01BB'), socketRow('00000000:0050', '0a')];
  deepEqual(parseListeners(v4.join('\n') + '\n', 'x'), ['127.0.0.1:8080', '0.0.0.0:80']);
  const v6 = [
    TCP6_HEADER,
    socketRow('00000000000000000000000001000000:0016', '0A'),
    socketRow('00000000000000000000000000000000:0BB8', '0A'),
    socketRow('B80D0120000000000000000001000000:01BB', '06'),
  ];
  deepEqual(parseListeners(v6.join('\n'), 'x'), ['[::1]:22', '[::]:3000']);
  deepEqual(parseListeners(`${TCP_HEADER}\n`, 'x'), []);
});

test('a table without its header, or with a row that cannot be read, is an error and not "no listener"', () => {
  for (const text of ['', '\n', socketRow('0100007F:1F90', '0A')])
    throws(() => parseListeners(text, 'podman exec h cat /proc/net/tcp'), /^Error: podman exec h cat \/proc\/net\/tcp printed no table of sockets: "/);
  for (const row of ['garbage', socketRow('0100:1F90', '0A'), '   0: 0100007F:1F90 00000000:0000'])
    throws(() => parseListeners(`${TCP_HEADER}\n${row}\n`, 'cmd'), /^Error: cmd printed a row that cannot be read: "/);
});

test('published ports of any protocol are named; a port without a binding is not published', () => {
  deepEqual(parsePorts('["slirp4netns",{}]\n', 'x'), { networkMode: 'slirp4netns', published: [] });
  deepEqual(parsePorts('["pasta",null]', 'x'), { networkMode: 'pasta', published: [] });
  deepEqual(
    parsePorts('["bridge",{"80/tcp":[{"HostIp":"","HostPort":"8080"}],"53/udp":[{"HostIp":"127.0.0.1","HostPort":"5353"}],"9/tcp":null}]', 'x').published,
    ['80/tcp on *:8080', '53/udp on 127.0.0.1:5353'],
  );
  for (const text of ['', '[]', '["",{}]', '["bridge"]', '["bridge",[]]', '["bridge",{"80/tcp":"8080"}]', 'null'])
    throws(() => parsePorts(text, 'cmd'), /^Error: cmd did not print the network mode and the port bindings: "/);
});

test('the reads select two fields and both tables, and share no listener when the container has the host network', async () => {
  const h = setup();
  h.nibfin.sockets['/proc/net/tcp6'] = [TCP6_HEADER, socketRow('00000000000000000000000000000000:0BB8', '0A')].join('\n');
  deepEqual(await readHostPorts(h.kit, 1), { container: 'nibfin-host-1-e2e', networkMode: 'slirp4netns', published: [], listening: ['[::]:3000'] });
  deepEqual(h.calls.map((c) => c.argv.join(' ')), [
    'podman container inspect --format [{{json .HostConfig.NetworkMode}},{{json .HostConfig.PortBindings}}] nibfin-host-1-e2e',
    'podman exec nibfin-host-1-e2e cat /proc/net/tcp',
    'podman exec nibfin-host-1-e2e cat /proc/net/tcp6',
  ]);
  h.nibfin.network = 'host';
  equal((await readHostPorts(h.kit, 1)).listening, undefined);
  h.nibfin.network = 'pasta';
  delete h.nibfin.sockets['/proc/net/tcp6'];
  await rejects(readHostPorts(h.kit, 1), /^Error: podman exec nibfin-host-1-e2e cat \/proc\/net\/tcp6 exited 1: cat: \/proc\/net\/tcp6: No such file/);
  await rejects(readHostPorts(h.kit, 0), /is not a positive integer/);
});

test('on Windows the same commands run inside the podman machine, each word quoted', async () => {
  const scripts: string[] = [];
  const h = setup({
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect') return { stdout: '[{"Name":"m1","State":"running"}]' };
      if (argv[2] !== 'ssh') return undefined;
      scripts.push(argv.slice(3).join(' '));
      return { stdout: argv[4]?.includes('inspect') ? '["pasta",{}]' : `${TCP_HEADER}\n` };
    },
  });
  h.kit.platform = 'windows';
  deepEqual((await readHostPorts(h.kit, 1)).listening, []);
  equal(scripts[0], "m1 'podman' 'container' 'inspect' '--format' '[{{json .HostConfig.NetworkMode}},{{json .HostConfig.PortBindings}}]' 'nibfin-host-1-e2e'");
  equal(scripts[2], "m1 'podman' 'exec' 'nibfin-host-1-e2e' 'cat' '/proc/net/tcp6'");
});
