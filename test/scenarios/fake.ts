import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import type { WorkerRead } from '../../scenarios/lib/issue-jobs.ts';
import { createGitHub } from '../../src/host/github.ts';
import type { RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../host/fakes.ts';
import { WORKER, eventLine } from './nibfin-host.ts';
import type { FakeContainer, FakeJob, FakeRecord } from './nibfin-host.ts';

export type Handler = (
  body: Record<string, unknown> | undefined,
  url: URL,
) => { status?: number; data?: unknown; headers?: Record<string, string> } | unknown;

/**
 * A GitHub fake answering "METHOD /path" (query ignored) from a table of values or
 * handlers; unknown routes answer 404. Records every call as "METHOD /path?query".
 */
export function routes(table: Record<string, Handler | object>) {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url.pathname}${url.search}`);
    const h = table[`${method} ${url.pathname}`];
    if (!h) return new Response(JSON.stringify({ message: `no route ${method} ${url.pathname}` }), { status: 404 });
    const out =
      typeof h === 'function'
        ? (h as Handler)(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined, url)
        : h;
    const r = (out !== null && typeof out === 'object' && ('status' in out || 'data' in out) ? out : { data: out }) as {
      status?: number;
      data?: unknown;
      headers?: Record<string, string>;
    };
    const status = r.status ?? 200;
    return new Response(status === 204 || r.data === undefined ? null : JSON.stringify(r.data), {
      status,
      headers: r.headers,
    });
  };
  return { fetchFn, calls, github: createGitHub(() => 'tok', fetchFn) };
}

/** What a test's host and Worker show at one moment. */
export interface HostShows {
  jobs?: FakeJob[];
  records?: FakeRecord[];
  containers?: FakeContainer[];
  queued?: number;
  /** Extra or replaced fields of the Worker's status. */
  worker?: Record<string, unknown>;
  /** Extra or replaced fields of nibfin-host's status. */
  host?: Record<string, unknown>;
}

/** The `ghNibfin` and `exec` of a host that answers the jobs reads with what `shows` gives at that moment. */
export function jobsHost(shows: () => HostShows): Pick<RunContext, 'ghNibfin' | 'exec'> {
  return {
    ghNibfin: async () => {
      const s = shows();
      const worker = {
        url: WORKER,
        owner: 'o',
        queue: { queued: s.queued ?? 0, running: 0, hostsOnline: 1, hostsTotal: 1 },
        // The product leaves an empty list out.
        ...(s.records?.length ? { records: s.records } : {}),
        repos: [],
        ...s.worker,
      };
      const nibfinHost = { installed: true, service: 'active', name: 'desk-1', link: { state: 'connected' }, slots: [], jobs: s.jobs ?? [], ...s.host };
      const stdout = JSON.stringify({ host: { nibfinHost }, nibfin: { path: 'worker', source: 'host', host: 'present', workers: [worker] } });
      return { code: 0, stdout, stderr: '' };
    },
    exec: async (argv) => {
      const lines = (shows().containers ?? [])
        .filter((c) => argv.includes(`label=io.github.taco3064.nibfin.repo=${c.repo}`))
        .flatMap((c) => [eventLine('start', c), ...(c.endedAt === undefined ? [] : [eventLine('died', c)])]);
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    },
  };
}

/** The status read of a jobs read whose Worker counts no queued or running job and prints no list. */
export function idleWorker(): WorkerRead {
  const queue = { queued: 0, running: 0, hostsOnline: 1, hostsTotal: 1 };
  const stdout = JSON.stringify({
    host: {},
    nibfin: { path: 'worker', source: 'host', host: 'present', workers: [{ url: WORKER, owner: 'o', queue, repos: [] }] },
  });
  return { stdout, status: parseHostStatus(stdout), owner: 'o' };
}

/** A run context over the fake GitHub, with the given secrets and log sink. */
export function context(github: RunContext['github'], extra: Partial<RunContext> = {}): RunContext {
  return {
    ...fakeHostContext,
    ...jobsHost(() => ({})),
    sandbox: { execution: 'o/exec', peer: 'o/peer' },
    github,
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false },
    log: () => {},
    facts: () => undefined,
    defer: () => {},
    upcoming: () => [],
    ...extra,
  };
}

/** A fake clock whose sleep advances time. */
export function clock(start = Date.parse('2026-11-26T10:00:00Z')) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
}
