import type { ExecResult } from '../../src/host/exec.ts';
import { tail } from './check.ts';
import { hostContainer } from './runners.ts';
import type { RunnerHost } from './runners.ts';
import { readMachine, shQuote, tryExec, vmExec } from './vm.ts';

/*
 * Whether nibfin-host accepts connections (Proposal R6.33: it opens no inbound port): the ports
 * Podman publishes for its container, and the TCP sockets that listen inside the container.
 */

/** The state of a listening socket in `/proc/net/tcp` and `/proc/net/tcp6`. */
const LISTEN = '0A';

/**
 * An address of those tables as text. The kernel prints each 32-bit word of it as a host-order
 * number, so on the little-endian hosts Nibfin runs on the bytes of each word are reversed.
 */
function addressOf(hex: string): string {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((word) => (word.match(/../g) ?? []).reverse());
  if (bytes.length === 4) return bytes.map((b) => parseInt(b, 16)).join('.');
  const groups = Array.from({ length: 8 }, (_, i) => `${bytes[2 * i]}${bytes[2 * i + 1]}`);
  // The URL parser writes the short form of an IPv6 address, in brackets.
  return new URL(`http://[${groups.join(':')}]`).hostname;
}

/**
 * The listening sockets of one table, as `address:port`. `source` names the read in the error for
 * a table without its header or with a row that cannot be read; neither is taken for no listener.
 */
export function parseListeners(text: string, source: string): string[] {
  const [header = '', ...rows] = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!/^\s*sl\s+local_address\s/.test(header))
    throw new Error(`${source} printed no table of sockets: "${header.trim().slice(0, 200)}"`);
  const out: string[] = [];
  for (const row of rows) {
    const m = /^\s*\d+:\s+([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})\s+[0-9A-F]+:[0-9A-F]{4}\s+([0-9A-F]{2})\s/i.exec(row);
    if (!m) throw new Error(`${source} printed a row that cannot be read: "${row.trim().slice(0, 200)}"`);
    if (m[3]?.toUpperCase() === LISTEN) out.push(`${addressOf(m[1] as string)}:${parseInt(m[2] as string, 16)}`);
  }
  return out;
}

/**
 * The network mode and the published ports, each as `<port>/<protocol> on <host address>:<port>`,
 * from the JSON pair `[NetworkMode, PortBindings]`. A port without a binding is not published.
 */
export function parsePorts(text: string, source: string): { networkMode: string; published: string[] } {
  const bad = () => new Error(`${source} did not print the network mode and the port bindings: "${text.trim().slice(0, 200)}"`);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw bad();
  }
  const [mode, bindings] = Array.isArray(v) ? (v as unknown[]) : [];
  if (typeof mode !== 'string' || !mode || typeof bindings !== 'object' || Array.isArray(bindings)) throw bad();
  const published: string[] = [];
  for (const [port, list] of Object.entries(bindings ?? {})) {
    if (list !== null && !Array.isArray(list)) throw bad();
    for (const b of (list ?? []) as ({ HostIp?: unknown; HostPort?: unknown } | null)[])
      published.push(`${port} on ${String(b?.HostIp || '*')}:${String(b?.HostPort || '?')}`);
  }
  return { networkMode: mode, published };
}

export interface HostPorts {
  container: string;
  networkMode: string;
  published: string[];
  /** Absent when the container shares the host's network: its sockets cannot be told from the host's. */
  listening?: string[];
}

/** Only these two fields are read: the whole inspection would hold the container's environment. */
const FORMAT = '[{{json .HostConfig.NetworkMode}},{{json .HostConfig.PortBindings}}]';

/**
 * Reads the ports of a user's nibfin-host container. On Windows Podman runs inside the machine's
 * VM, as the other reads of the Runner do (Proposal R5.10). A failed command throws naming it.
 */
export async function readHostPorts(host: Pick<RunnerHost, 'exec' | 'platform'>, userId: number): Promise<HostPorts> {
  const container = hostContainer(userId);
  const machine = host.platform === 'windows' ? (await readMachine(host.exec)).name : undefined;
  const run = async (argv: string[]): Promise<string> => {
    if (machine !== undefined) {
      try {
        return await vmExec(host.exec, machine, argv.map(shQuote).join(' '));
      } catch (error) {
        throw new Error(`${argv.join(' ')}: ${(error as Error).message}`, { cause: error });
      }
    }
    const r: ExecResult = await tryExec(host.exec, argv);
    if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}`);
    return r.stdout;
  };
  const inspect = ['podman', 'container', 'inspect', '--format', FORMAT, container];
  const ports = parsePorts(await run(inspect), inspect.join(' '));
  if (ports.networkMode === 'host') return { container, ...ports };
  const listening: string[] = [];
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const cat = ['podman', 'exec', container, 'cat', table];
    listening.push(...parseListeners(await run(cat), cat.join(' ')));
  }
  return { container, ...ports, listening };
}
