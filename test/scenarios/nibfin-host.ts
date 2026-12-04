import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';

export const WORKER = 'https://nibfin-1.test.workers.dev';
export const IMAGE = `ghcr.io/taco3064/nibfin@sha256:${'d'.repeat(64)}`;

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
    const own = this.installed ? [{ name: this.name, online: running }] : [];
    const hosts = [...own, ...this.others].map((h) => ({ ...h, slots: null, busy: 0 }));
    const worker = {
      url: this.worker,
      owner: this.owner,
      ownerType: 'User',
      queue: { queued: this.queued, running: this.running, hostsOnline: hosts.filter((h) => h.online).length, hostsTotal: hosts.length },
      ...(this.installed
        ? this.statusError
          ? { statusError: this.statusError }
          : { hosts, ...(this.records.length ? { records: this.records } : {}) }
        : { statusError: { code: 'host_missing', message: 'this machine has no nibfin-host yet' } }),
      repos: this.repos.map((repo) => ({ repo, worker: this.worker })),
    };
    return {
      schemaVersion: 2,
      host: { host: { running: true }, nibfinHost },
      nibfin: {
        path: 'worker',
        source: this.installed ? 'host' : 'gist',
        host: this.installed ? 'present' : 'absent',
        workers: [worker],
      },
    };
  }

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
      return ok();
    }
    if (a === 'runner' && b === 'remove') {
      this.loadedAtRemove.push({ ...this.loaded });
      if (!this.installed || !this.slots().claude) return { code: 1, stdout: '', stderr: 'no_runners: no claude Runners' };
      const s = this.settings();
      s.providers.claude = { ...s.providers.claude, slots: 0 };
      this.save(s);
      if (Object.values(this.slots()).every((n) => n === 0)) {
        this.service = 'inactive';
        this.link = undefined;
      } else this.start();
      return ok();
    }
    return ok();
  }

  /** The execution sandbox `init` without `-R` registers. */
  execution = 'o/exec';

  /** Answers `podman events --stream=false`, `podman ps --quiet` and the host log command. */
  private podman(argv: string[]): ExecResult | undefined {
    const ok = (lines: string[]) => ({ code: 0, stdout: lines.map((l) => `${l}\n`).join(''), stderr: '' });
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
    const log = `podman exec ${this.unit.replace('.service', '')} nibfin host log `;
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
