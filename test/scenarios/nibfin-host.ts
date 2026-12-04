import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';

export const WORKER = 'https://nibfin-1.test.workers.dev';
export const IMAGE = `ghcr.io/taco3064/nibfin@sha256:${'d'.repeat(64)}`;

/** The first lines of `/proc/net/tcp` and `/proc/net/tcp6`. */
export const TCP_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
export const TCP6_HEADER =
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';

/** One row of those tables. */
export const socketRow = (local: string, state: string, remote = `${'0'.repeat(local.indexOf(':'))}:0000`) =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0`;

export interface FakeHostOptions {
  /** The GitHub user id whose nibfin-host it is; the FakeGitHub's user is 1. */
  userId?: number;
  /** Where `nibfin/host/<id>/settings.json` lies. */
  dataHome: string;
  /** The Worker's owner. */
  owner?: string;
  /** The Worker's address. */
  worker?: string;
}

export interface FakeJob {
  id: string;
  repo: string;
  issue?: number;
  stage: string;
  provider?: string;
  state: string;
  code?: string;
  startedAt: string;
}

/** A finished job as the Worker's records give it. */
export interface FakeRecord {
  repo: string;
  issue?: number;
  sha?: string;
  stage: string;
  host: string;
  startedAt: string;
  endedAt: string;
  result: string;
}

/** A Job container; without `endedAt` it still runs. Times are epoch milliseconds. */
export interface FakeContainer {
  id: string;
  repo: string;
  issue?: number;
  job: string;
  stage: string;
  provider?: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
}

/** A UUID that ends in `n`, as Nibfin job ids look. */
export const jobId = (n: number) => `0b5f7a52-3c1e-4d2a-9e41-${String(n).padStart(12, '0')}`;

/**
 * One `podman events --format json` line as Podman 4.9.3 prints it: an ISO `Time`, the labels in
 * `Attributes`, and no `ContainerExitCode` when the exit code is 0. `extra` sets or replaces fields.
 */
export function eventLine(kind: 'start' | 'died', c: FakeContainer, extra: Record<string, unknown> = {}): string {
  const label = 'io.github.taco3064.nibfin.';
  const attributes = {
    [`${label}repo`]: c.repo,
    ...(c.issue === undefined ? {} : { [`${label}issue`]: String(c.issue) }),
    [`${label}job`]: c.job,
    [`${label}stage`]: c.stage,
    ...(c.provider === undefined ? {} : { [`${label}provider`]: c.provider }),
  };
  return JSON.stringify({
    ...(kind === 'died' && c.exitCode ? { ContainerExitCode: c.exitCode } : {}),
    ID: c.id,
    Image: IMAGE,
    Name: `nibfin-job-${c.job}`,
    Status: kind,
    Time: new Date((kind === 'start' ? c.startedAt : c.endedAt) ?? 0).toISOString(),
    Type: 'container',
    Attributes: attributes,
    ...extra,
  });
}

/**
 * A nibfin-host and its Worker as `gh nibfin` and `systemctl` show them: the settings file is a real
 * file, status reads its slot totals from it, and each restart loads it and connects again. The
 * fields can be changed by a test at any time.
 */
export class FakeNibfinHost {
  readonly file: string;
  readonly unit: string;
  owner: string;
  worker: string;
  name = 'desk-1a2b3c4d';
  image = IMAGE;
  service = 'inactive';
  link: { state: string; since?: string } | undefined;
  busy: Record<string, number> = {};
  jobs: FakeJob[] = [];
  error: { code: string; message: string } | undefined;
  /** What status says of the machine that runs Podman. */
  machine = { describe: 'Podman on Linux', running: true };
  /** Why the Worker's queue could not be read; status then prints no queue. */
  queueError: { code: string; message: string } | undefined;
  /** The Worker's job records; status leaves the list out when it is empty, as the product does. */
  records: FakeRecord[] = [];
  /** Why the Worker could not be read through nibfin-host; status then prints neither hosts nor records. */
  statusError: { code: string; message: string } | undefined;
  /** The jobs the Worker counts as queued and as running. */
  queued = 0;
  running = 0;
  /** Every Job container Podman's event log still knows. */
  containers: FakeContainer[] = [];
  /** Host logs by job id. */
  logs = new Map<string, string>();
  /** Repositories registered with the Worker. */
  repos: string[] = [];
  /** Other hosts the Worker has, beside this one. */
  others: { name: string; online: boolean }[] = [];
  /** What each restart does after loading the settings; by default it connects anew. */
  onRestart: () => void = () => this.connect();
  /** The slots the running process loaded at its last start. */
  loaded: Record<string, number> = {};
  /** The whole settings file as each `systemctl` restart loaded it, in order. */
  readonly restarts: ReturnType<FakeNibfinHost['settings']>[] = [];
  /** What the removal of the last slot does to a running Job: waits for its end, stops it, or neither. */
  lastRemoval: 'wait' | 'stop' | 'ignore' = 'wait';
  /** Which providers are logged in on this machine. */
  logins: Record<string, boolean> = { claude: true, codex: false };
  /** Why a provider's login could not be read; status prints it beside the login. */
  loginErrors: Record<string, { code: string; message: string }> = {};
  /** Whether the Worker revoked this host's key; it then no longer has the host. */
  revoked = false;
  /** Whether removing the last slot revokes the key at the Worker. */
  revokes = true;
  /** The container's network mode, published ports and socket tables, as Podman and the kernel print them. */
  network = 'slirp4netns';
  portBindings: Record<string, unknown> = {};
  sockets: Record<string, string> = { '/proc/net/tcp': `${TCP_HEADER}\n`, '/proc/net/tcp6': `${TCP6_HEADER}\n` };
  /** The slots the process had loaded at each `runner remove`. */
  readonly loadedAtRemove: Record<string, number>[] = [];
  private starts = 0;

  constructor(opts: FakeHostOptions) {
    this.file = join(opts.dataHome, 'nibfin', 'host', String(opts.userId ?? 1), 'settings.json');
    this.unit = `nibfin-host-${opts.userId ?? 1}.service`;
    this.owner = opts.owner ?? 'o';
    this.worker = opts.worker ?? WORKER;
  }

  get installed(): boolean {
    return existsSync(this.file);
  }

  /** The settings file as it is now. */
  settings(): { providers: Record<string, { slots: number; model?: string }>; [k: string]: unknown } {
    return JSON.parse(readFileSync(this.file, 'utf8'));
  }

  private total(): number {
    return Object.values(this.slots()).reduce((n, s) => n + s, 0);
  }

  /** Slots by provider in the settings file. */
  slots(): Record<string, number> {
    return Object.fromEntries(Object.entries(this.settings().providers).map(([p, s]) => [p, s.slots]));
  }

  private save(settings: unknown) {
    mkdirSync(join(this.file, '..'), { recursive: true });
    writeFileSync(this.file, JSON.stringify(settings), { mode: 0o600 });
  }

  connect(): void {
    this.service = 'active';
    this.link = { state: 'connected', since: new Date(Date.UTC(2026, 10, 30, 3, 0, ++this.starts)).toISOString() };
  }

  /** nibfin-host installed, running and connected with these slots. */
  install(slots: Record<string, number>, extra: Record<string, unknown> = {}): this {
    const providers = Object.fromEntries(Object.entries(slots).map(([p, n]) => [p, { slots: n }]));
    this.save({ worker: this.worker, user: 1, name: this.name, image: this.image, providers, ...extra });
    this.start();
    return this;
  }

  private start() {
    this.loaded = this.slots();
    this.connect();
  }

  status(): Record<string, unknown> {
    const running = this.service === 'active';
    const slots = this.installed
      ? Object.entries(this.slots()).map(([provider, total]) => ({ provider, total, busy: running ? (this.busy[provider] ?? 0) : 0 }))
      : [];
    const nibfinHost = {
      installed: this.installed,
      slots,
      jobs: running ? this.jobs : [],
      ...(this.installed ? { service: this.service, image: this.image, worker: this.worker, name: this.name } : {}),
      ...(running && this.link ? { link: this.link } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
    const hosts = this.registered().map((h) => ({ ...h, slots: null, busy: 0 }));
    // Status reads the Worker's hosts with this host's key, which a revocation ends.
    const keyed = this.installed && !this.revoked;
    const worker = {
      url: this.worker,
      owner: this.owner,
      ownerType: 'User',
      ...(this.queueError
        ? { queueError: this.queueError }
        : { queue: { queued: this.queued, running: this.running, hostsOnline: hosts.filter((h) => h.online).length, hostsTotal: hosts.length } }),
      ...(keyed
        ? this.statusError
          ? { statusError: this.statusError }
          : { hosts, ...(this.records.length ? { records: this.records } : {}) }
        : { statusError: { code: 'host_missing', message: 'this machine has no nibfin-host yet' } }),
      repos: this.repos.map((repo) => ({ repo, worker: this.worker })),
    };
    return {
      schemaVersion: 2,
      host: {
        host: this.machine,
        providers: Object.entries(this.logins).map(([provider, loggedIn]) => {
          const error = this.loginErrors[provider];
          return { provider, loggedIn, ...(error ? { error } : {}) };
        }),
        nibfinHost,
      },
      nibfin: {
        path: 'worker',
        source: keyed ? 'host' : 'gist',
        host: this.installed ? 'present' : 'absent',
        workers: [worker],
      },
    };
  }

  /** The hosts the Worker has registered, this one first. */
  private registered(): { name: string; online: boolean }[] {
    const own = this.installed && !this.revoked ? [{ name: this.name, online: this.service === 'active' }] : [];
    return [...own, ...this.others];
  }

  /** The Worker's `GET /live`; any other request is refused. */
  readonly fetch: typeof fetch = async (input) => {
    if (String(input) !== new URL('/live', this.worker).href) throw new Error(`unexpected request ${String(input)}`);
    const hosts = this.registered();
    return Response.json({ build: 'abc', hosts: { online: hosts.filter((h) => h.online).length, total: hosts.length } });
  };

  /** The registration part of the repository view (`status -R`); a test may replace it. */
  repoStatus = (repo: string): Record<string, unknown> => {
    const registered = this.repos.includes(repo);
    return { schemaVersion: 2, repo, registered, ...(registered ? { registration: { repo, worker: this.worker } } : {}) };
  };

  /** Answers `gh nibfin <args>` for status, runner add, runner remove and init. */
  ghNibfin(args: string[]): ExecResult {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (a === 'status' && args.includes('-R')) return ok(JSON.stringify(this.repoStatus(args[args.indexOf('-R') + 1] as string)));
    if (a === 'status') return ok(JSON.stringify(this.status()));
    if (a === 'init') {
      const repo = args.includes('-R') ? (args[args.indexOf('-R') + 1] as string) : this.execution;
      if (!this.repos.includes(repo)) this.repos.push(repo);
      return ok('registered');
    }
    if (a === 'runner' && b === 'add') {
      const n = Number(args[args.indexOf('--count') + 1]);
      if (!this.installed) this.install({ claude: n });
      else {
        const s = this.settings();
        s.providers.claude = { ...s.providers.claude, slots: (s.providers.claude?.slots ?? 0) + n };
        this.save(s);
        this.start();
      }
      this.revoked = false;
      return ok(`slots: ${this.total()}\nworker: ${this.worker}\nname: ${this.name}\nlink: ${this.link?.state}\n`);
    }
    if (a === 'runner' && b === 'remove') {
      this.loadedAtRemove.push({ ...this.loaded });
      const provider = args[2] as string;
      const have = this.installed ? (this.slots()[provider] ?? 0) : 0;
      if (!have) return { code: 1, stdout: '', stderr: `no_runners: no ${provider} Runners` };
      const n = args.includes('--count') ? Number(args[args.indexOf('--count') + 1]) : have;
      const s = this.settings();
      s.providers[provider] = { ...s.providers[provider], slots: Math.max(0, have - n) };
      this.save(s);
      const remaining = `remaining: map[${Object.entries(this.slots()).sort().map(([p, c]) => `${p}:${c}`).join(' ')}]\n`;
      if (this.total() > 0) {
        this.start();
        return ok(remaining);
      }
      if (this.lastRemoval !== 'ignore')
        for (const c of this.containers.filter((x) => x.endedAt === undefined))
          Object.assign(c, { endedAt: Date.now(), exitCode: this.lastRemoval === 'stop' ? 137 : 0 });
      this.jobs = [];
      this.service = 'inactive';
      this.link = undefined;
      this.revoked = this.revokes;
      return ok(`[confirmed] stop nibfin-host: stopped\n[confirmed] revoke host key ${this.name}: revoked\n${remaining}`);
    }

    return ok();
  }

  /** The execution sandbox `init` without `-R` registers. */
  execution = 'o/exec';

  /** Answers `podman events --stream=false`, `podman ps --quiet`, the host log command and the reads of nibfin-host's own container. */
  private podman(argv: string[]): ExecResult | undefined {
    const ok = (lines: string[]) => ({ code: 0, stdout: lines.map((l) => `${l}\n`).join(''), stderr: '' });
    const container = this.unit.replace('.service', '');
    if (argv[1] === 'container' && argv.at(-1) === container) {
      const exists = this.service === 'active';
      if (argv[2] === 'exists') return { code: exists ? 0 : 1, stdout: '', stderr: '' };
      if (exists && argv[2] === 'inspect') return ok([JSON.stringify([this.network, this.portBindings])]);
      return { code: 125, stdout: '', stderr: `Error: no such container ${container}` };
    }
    if (argv[1] === 'exec' && argv[2] === container && argv[3] === 'cat') {
      const table = this.sockets[argv[4] as string];
      return table === undefined
        ? { code: 1, stdout: '', stderr: `cat: ${argv[4]}: No such file or directory` }
        : { code: 0, stdout: table, stderr: '' };
    }
    const mine = this.containers.filter((c) => argv.includes(`label=io.github.taco3064.nibfin.repo=${c.repo}`));
    if (argv[1] === 'events') {
      const since = Date.parse(argv[argv.indexOf('--since') + 1] as string);
      const lines: string[] = [];
      for (const c of mine) {
        if (c.startedAt >= since) lines.push(eventLine('start', c));
        if (c.endedAt !== undefined && c.endedAt >= since) lines.push(eventLine('died', c));
      }
      return ok(lines);
    }
    if (argv[1] === 'ps' && argv.includes('--quiet')) return ok(mine.filter((c) => c.endedAt === undefined).map((c) => c.id));
    const log = `podman exec ${container} nibfin host log `;
    if (!argv.join(' ').startsWith(log)) return undefined;
    const text = this.logs.get(argv.at(-1) as string);
    return text === undefined
      ? { code: 1, stdout: '', stderr: `nibfin host log: no log of job ${argv.at(-1)}` }
      : { code: 0, stdout: text, stderr: '' };
  }

  /** Answers a command of the host: `gh nibfin …`, the Job containers and logs, and the restart of this nibfin-host's service; undefined for others. */
  respond(argv: string[]): ExecResult | undefined {
    if (argv[0] === 'gh' && argv[1] === 'nibfin') return this.ghNibfin(argv.slice(2));
    if (argv[0] === 'podman') return this.podman(argv);
    if (argv.join(' ') !== `systemctl --user restart ${this.unit}`) return undefined;
    this.loaded = this.slots();
    this.restarts.push(this.settings());
    this.onRestart();
    return { code: 0, stdout: '', stderr: '' };
  }
}
