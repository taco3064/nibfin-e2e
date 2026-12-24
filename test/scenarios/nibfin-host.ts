import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takesSlot } from '../../scenarios/lib/host-status.ts';
import { profileSuffix } from '../../scenarios/lib/runners.ts';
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
  /** The test profile whose set it is, the test owner's when absent; every name ends in `-<profile>`. */
  profile?: string;
  /** Where `nibfin/host/<id>/settings.json` lies. */
  dataHome: string;
  /** Where `containers/systemd/nibfin-host-<id>.container` lies; without it there is no unit file. */
  configHome?: string;
  /** The test's clock, for the start time of the container. */
  now?: () => number;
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
  reason?: string;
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
  /** The image it was created from; `IMAGE` unless given. */
  image?: string;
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
    Image: c.image ?? IMAGE,
    Name: `nibfin-job-${c.job}`,
    Status: kind,
    Time: new Date((kind === 'start' ? c.startedAt : c.endedAt) ?? 0).toISOString(),
    Type: 'container',
    Attributes: attributes,
    ...extra,
  });
}

/** What `podman container inspect` prints without a format, cut to the fields the harness reads of these containers. */
const inspection = (c: { image: string; startedAt: string }) => JSON.stringify([{ ImageName: c.image, State: { StartedAt: c.startedAt } }]);

/**
 * A nibfin-host and its Worker as `gh nibfin` and `systemctl` show them: the settings file is a real
 * file, status reads its slot totals from it, and each restart loads it and connects again. The
 * fields can be changed by a test at any time.
 */
export class FakeNibfinHost {
  readonly file: string;
  readonly unit: string;
  /** The quadlet unit file, when the fake has one. */
  readonly quadlet: string | undefined;
  /** The running nibfin-host container; each restart replaces it with one on the unit's image. */
  container: { image: string; startedAt: string } | undefined;
  /** The `Image=` the last `daemon-reload` or start read from the quadlet, which is what a restart runs. */
  private reloaded: string | undefined;
  private readonly now: () => number;
  owner: string;
  /** The id of the App installation status prints for the Worker; none when unset. */
  installation: number | undefined;
  worker: string;
  name = 'desk-1a2b3c4d';
  image = IMAGE;
  service = 'inactive';
  link: { state: string; since?: string } | undefined;
  /** The busy slots of each provider that no listed job explains; the listed jobs add their own. */
  busy: Record<string, number> = {};
  jobs: FakeJob[] = [];
  error: { code: string; message: string } | undefined;
  /** What status prints as the host that runs Podman; the VM state on Windows is `machine`. */
  podmanHost = { describe: 'Podman on Linux', running: true };
  /** Why the Worker's queue could not be read; status then prints no queue. */
  queueError: { code: string; message: string } | undefined;
  /** The Worker's job records; status leaves the list out when it is empty, as the product does. */
  records: FakeRecord[] = [];
  /** Why the Worker could not be read through nibfin-host; status then prints neither hosts nor records. */
  statusError: { code: string; message: string } | undefined;
  /** The Worker's list of queued and running jobs; without it status prints only the counts. */
  workerJobs: (() => Record<string, unknown>[]) | undefined;
  /** What `status` prints without `--json`; without it, the JSON. */
  text: (() => string) | undefined;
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
  /** The whole settings file as each restart of the service loaded it, in order. */
  readonly restarts: ReturnType<FakeNibfinHost['settings']>[] = [];
  /** What the removal of the last slot does to a running Job: waits for its end, stops it, or neither. */
  lastRemoval: 'wait' | 'stop' | 'ignore' = 'wait';
  /** When set, the next read of the Podman event log ends every running Job container with this exit code, as a Job that finishes while it is awaited. */
  endJobsOnEvents?: number;
  /** Which providers are logged in on this machine. */
  logins: Record<string, boolean> = { claude: true, other: false };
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
  /**
   * Set to have `station add` install nibfin-host without starting it, as gh-nibfin does while no
   * repository is registered yet; the next `init` starts it.
   */
  noRegistrationYet = false;
  private awaitingInit = false;
  /** Whether the job count is computed (`--jobs auto`). */
  jobsAuto = false;
  /** The `host.memory` status prints (totalKB, availableKB, budget {kind, limitKB, slice}); absent when the host's memory was not read, and the automatic job count is then 2. */
  memory: Record<string, unknown> | undefined;
  /** The verification positions status reports and `station add` prints; absent: neither does, and the automatic count takes 1. */
  verification?: { total: number; busy: number };
  /** Replaces the automatic job count. */
  autoCount?: number;
  /** The slots the process had loaded at each `runner remove` or `station remove`. */
  readonly loadedAtRemove: Record<string, number>[] = [];
  private starts = 0;
  /** How often the service was started; each start makes a new container. */
  private containersMade = 0;
  /** The user its service runs as, with the home and config directories of that user. */
  uid = 1001;
  home = '/h';
  config = '/h/.config';
  readonly data: string;
  /** Replaced properties of the service; an undefined one is not printed. */
  unitProps: Record<string, string | undefined> = {};
  /** Replaced fields of the container's inspect answer. */
  inspected: Partial<{ id: string; image: string; running: boolean; pid: number; path: string; args: string[]; mounts: unknown[] }> = {};
  /** The container process's `/proc/<pid>/cgroup` text; below the service's cgroup unless given. */
  cgroup: string | undefined;
  /** The state of the podman machine; its VM answers only while it is `running`. */
  machine = 'running';

  constructor(opts: FakeHostOptions) {
    const set = `${opts.userId ?? 1}${profileSuffix(opts.profile)}`;
    this.file = join(opts.dataHome, 'nibfin', 'host', set, 'settings.json');
    this.unit = `nibfin-host-${set}.service`;
    this.data = opts.dataHome;
    this.quadlet =
      opts.configHome && join(opts.configHome, 'containers', 'systemd', `nibfin-host-${set}.container`);
    this.now = opts.now ?? (() => 0);
    this.owner = opts.owner ?? 'o';
    this.worker = opts.worker ?? WORKER;
  }

  get installed(): boolean {
    return existsSync(this.file);
  }

  /** The settings file as it is now. */
  settings(): { slots?: number; providers: Record<string, { slots?: number; model?: string }>; [k: string]: unknown } {
    return JSON.parse(readFileSync(this.file, 'utf8'));
  }

  /** The station's concurrent jobs: the shared count, or the sum of the providers' own in the earlier form. */
  private total(): number {
    const { slots, providers } = this.settings();
    const entries = Object.values(providers);
    if (!entries.length) return 0;
    return slots ?? entries.reduce((n, s) => n + (s.slots ?? 0), 0);
  }

  /** Slots by provider in the settings file; an entry without its own count has the station's. */
  slots(): Record<string, number> {
    const { slots, providers } = this.settings();
    return Object.fromEntries(Object.entries(providers).map(([p, s]) => [p, s.slots ?? slots ?? 0]));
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
    this.writeQuadlet(this.quadletText(this.image));
    this.reload();
    this.start();
    return this;
  }

  /** Podman's id of the container the last start made. */
  get containerId(): string {
    return `c${this.containersMade}`.padEnd(64, '0');
  }

  private start() {
    this.loaded = this.slots();
    this.startContainer();
    this.connect();
  }

  /** The unit as gh-nibfin would write it for this image. */
  quadletText = (image: string): string => `[Unit]\nDescription=nibfin-host\n\n[Container]\nImage=${image}\nContainerName=nibfin-host\n`;

  writeQuadlet(text: string): void {
    if (!this.quadlet) return;
    mkdirSync(join(this.quadlet, '..'), { recursive: true });
    writeFileSync(this.quadlet, text);
  }

  reload(): void {
    if (this.quadlet && existsSync(this.quadlet)) this.reloaded = /^Image=(.*)$/m.exec(readFileSync(this.quadlet, 'utf8'))?.[1];
  }

  private startContainer() {
    this.containersMade++;
    this.container = { image: this.reloaded ?? this.image, startedAt: new Date(this.now()).toISOString() };
  }

  /** The service restarts: the settings are loaded and the container is replaced. */
  restart(): void {
    this.loaded = this.slots();
    this.restarts.push(this.settings());
    this.startContainer();
    this.onRestart();
  }

  /** The service stops: its container and its link are gone, and the settings file stays. */
  stopService(): void {
    this.service = 'inactive';
    this.link = undefined;
    this.container = undefined;
  }

  /** A stopped service starts, loading the settings; a running one stays as it is. */
  startService(): void {
    if (this.service !== 'active') this.start();
  }

  /** The busy slots of `provider`: the unexplained ones and one for each listed job that takes one, not capped at the total. */
  busyOf(provider: string): number {
    return (this.busy[provider] ?? 0) + this.jobs.filter((j) => takesSlot(j, provider)).length;
  }

  status(): Record<string, unknown> {
    const running = this.service === 'active';
    const slots = this.installed
      ? Object.entries(this.slots()).map(([provider, total]) => ({ provider, total, busy: running ? this.busyOf(provider) : 0 }))
      : [];
    const nibfinHost = {
      installed: this.installed,
      slots,
      jobs: running ? this.jobs : [],
      ...(this.installed
        ? {
            service: this.service,
            image: this.image,
            worker: this.worker,
            name: this.name,
            shared: { total: this.total(), busy: running ? slots.reduce((n, s) => n + s.busy, 0) : 0 },
            jobsAuto: this.jobsAuto,
            ...(this.verification ? { verification: this.verification } : {}),
          }
        : {}),
      ...(running && this.link ? { link: this.link } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
    const hosts = this.registered().map((h) => ({ ...h, slots: null, busy: 0 }));
    // Status reads the Worker's hosts with this host's key, which a revocation ends.
    const keyed = this.installed && !this.revoked;
    const worker = {
      url: this.worker,
      owner: this.owner,
      ...(this.installation === undefined ? {} : { installation: this.installation }),
      ownerType: 'User',
      ...(this.queueError
        ? { queueError: this.queueError }
        : { queue: { queued: this.queued, running: this.running, hostsOnline: hosts.filter((h) => h.online).length, hostsTotal: hosts.length } }),
      ...(keyed
        ? this.statusError
          ? { statusError: this.statusError }
          : { hosts, ...(this.records.length ? { records: this.records } : {}), ...(this.workerJobs ? { jobs: this.workerJobs() } : {}) }
        : { statusError: { code: 'host_missing', message: 'this machine has no nibfin-host yet' } }),
      repos: this.repos.map((repo) => ({ repo, worker: this.worker })),
    };
    return {
      schemaVersion: 2,
      host: {
        host: this.podmanHost,
        providers: Object.entries(this.logins).map(([provider, loggedIn]) => {
          const error = this.loginErrors[provider];
          return { provider, loggedIn, ...(error ? { error } : {}) };
        }),
        ...(this.memory ? { memory: this.memory } : {}),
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

  /** The count `--jobs auto` computes: floor(limit / 2 GiB) less the verification positions, from 1 to 64; 2 without a memory budget. */
  automaticJobs(): number {
    if (this.autoCount !== undefined) return this.autoCount;
    if (!this.memory) return 2;
    return Math.min(64, Math.max(1, Math.floor(((((this.memory.budget as { limitKB?: number } | undefined)?.limitKB) ?? 0) * 1024) / 2 ** 31) - (this.verification?.total ?? 1)));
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

  /** What `nibfin host status` prints: nibfin-host's own `status.json`. */
  feed(): Record<string, unknown> {
    return {
      name: this.name,
      user: 1,
      worker: this.link,
      slots: Object.fromEntries(Object.entries(this.loaded).map(([p, total]) => [p, { total, busy: this.busyOf(p) }])),
      jobs: this.jobs,
    };
  }

  /** The `jobs` status gives an Issue: this host's running and held ones, then its records, newest first. */
  issueJobs(repo: string, issue: number): Record<string, unknown>[] {
    const mine = <T extends { repo: string; issue?: number }>(xs: T[]) => xs.filter((x) => x.repo === repo && x.issue === issue);
    return [
      ...mine(this.jobs).map(({ id, stage, state, code, startedAt }) => ({ id, stage, state, startedAt, host: this.name, ...(code ? { code } : {}) })),
      ...mine(this.records).map(({ stage, host, startedAt, endedAt, result }) => ({ stage, state: 'done', host, startedAt, endedAt, result })).reverse(),
    ];
  }

  /** The `lastJob` of the repository view: the repository's record that ended last. */
  lastJob(repo: string): FakeRecord | undefined {
    return this.records.filter((r) => r.repo === repo).sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))[0];
  }

  /** The registration part of the repository view (`status -R`), whose own `repo` has the host in front; a test may replace it. */
  repoStatus = (repo: string): Record<string, unknown> => {
    const registered = this.repos.includes(repo);
    return { schemaVersion: 2, repo: `github.com/${repo}`, registered, ...(registered ? { registration: { repo, worker: this.worker } } : {}) };
  };

  /** Answers `gh nibfin <args>` for status, station add, list and remove, runner add and remove, and init. */
  ghNibfin(args: string[]): ExecResult {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (a === 'status' && args.includes('-R')) return ok(JSON.stringify(this.repoStatus(args[args.indexOf('-R') + 1] as string)));
    if (a === 'status' && args.length === 1 && this.text) return ok(this.text());
    if (a === 'status') return ok(JSON.stringify(this.status()));
    if (a === 'init') {
      const repo = args.includes('-R') ? (args[args.indexOf('-R') + 1] as string) : this.execution;
      if (!this.repos.includes(repo)) this.repos.push(repo);
      this.noRegistrationYet = false;
      if (this.awaitingInit) {
        this.awaitingInit = false;
        this.start();
      }
      return ok('registered');
    }
    if (a === 'station' && b === 'add') {
      const provider = args[2] as string;
      const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
      const jobs = flag('--jobs');
      if (jobs !== undefined && jobs !== 'auto' && !(/^\d+$/.test(jobs) && Number(jobs) >= 1 && Number(jobs) <= 64))
        return { code: 1, stdout: '', stderr: `invalid_argument: --jobs must be 1 to 64 or auto, got "${jobs}"` };
      if (args.includes('--memory') && args.includes('--dedicated'))
        return { code: 1, stdout: '', stderr: 'invalid_argument: --memory and --dedicated cannot be used together' };
      // Options not given keep their last value; a first add computes the count.
      const keep = jobs === undefined && this.installed;
      const n = jobs === 'auto' || (jobs === undefined && !keep) ? this.automaticJobs() : jobs === undefined ? this.total() : Number(jobs);
      this.jobsAuto = jobs === undefined ? (keep ? this.jobsAuto : true) : jobs === 'auto';
      const old = this.installed ? this.settings() : { worker: this.worker, user: 1, name: this.name, image: this.image, providers: {} };
      const providers = Object.fromEntries(
        Object.entries(old.providers).filter(([, s]) => s.slots !== 0).map(([name, s]) => [name, { ...s, slots: undefined }]),
      );
      this.save({ ...old, slots: n, providers: { ...providers, [provider]: providers[provider] ?? {} } });
      this.revoked = false;
      if (!this.noRegistrationYet) this.start();
      else {
        this.awaitingInit = true;
        this.writeQuadlet(this.quadletText(this.image));
        this.reload();
      }
      return ok(`jobs: ${n}\njobsAuto: ${this.jobsAuto}\nworker: ${this.worker}\nname: ${this.name}\n${this.verification ? `verificationSlots: ${this.verification.total}\n` : ''}`);
    }
    if (a === 'station' && b === 'list') {
      const own = this.installed && !this.revoked ? [{ userId: 1, name: this.name, online: this.service === 'active' }] : [];
      const hosts = [...own, ...this.others.map((h, i) => ({ userId: 2 + i, name: h.name, online: h.online }))];
      return ok(JSON.stringify({ worker: this.worker, hosts, items: [], notes: [] }));
    }
    if (a === 'station' && b === 'remove') {
      this.loadedAtRemove.push({ ...this.loaded });
      const provider = args[2] as string;
      if (!(this.installed && this.slots()[provider])) return { code: 1, stdout: '', stderr: `no_stations: no ${provider} on this station` };
      const s = this.settings();
      s.providers = Object.fromEntries(Object.entries(s.providers).filter(([p]) => p !== provider));
      this.save(s);
      if (this.total() > 0) {
        this.start();
        return ok('removed\n');
      }
      this.endHost();
      return ok(`[confirmed] stop nibfin-host: stopped\n[confirmed] revoke host key ${this.name}: revoked\nremaining: map[]\n`);
    }
    if (a === 'runner' && b === 'add') {
      const n = Number(args[args.indexOf('--count') + 1]);
      if (!this.installed) this.install({ claude: n });
      else {
        const s = this.settings();
        if (s.slots === undefined) s.providers.claude = { ...s.providers.claude, slots: (s.providers.claude?.slots ?? 0) + n };
        else {
          s.slots = this.total() + n;
          s.providers.claude ??= {};
        }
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
      if (s.slots === undefined) s.providers[provider] = { ...s.providers[provider], slots: Math.max(0, have - n) };
      else if (n < have) s.slots = have - n;
      else s.providers = Object.fromEntries(Object.entries(s.providers).filter(([p]) => p !== provider));
      this.save(s);
      // A station's providers share one count, so it is listed once, under the removed provider.
      const left = this.settings().slots === undefined ? this.slots() : Object.fromEntries(Object.keys({ ...this.slots(), [provider]: 0 }).map((x) => [x, x === provider ? this.total() : 0]));
      const remaining = `remaining: map[${Object.entries(left).sort().map(([p, c]) => `${p}:${c}`).join(' ')}]\n`;
      if (this.total() > 0) {
        this.start();
        return ok(remaining);
      }
      this.endHost();
      return ok(`[confirmed] stop nibfin-host: stopped\n[confirmed] revoke host key ${this.name}: revoked\n${remaining}`);
    }

    return ok();
  }

  /** What the removal of the station's last job place does: the Jobs end, the service stops and the key is revoked. */
  private endHost(): void {
    if (this.lastRemoval !== 'ignore')
      for (const c of this.containers.filter((x) => x.endedAt === undefined))
        Object.assign(c, { endedAt: Date.now(), exitCode: this.lastRemoval === 'stop' ? 137 : 0 });
    this.jobs = [];
    this.service = 'inactive';
    this.link = undefined;
    this.revoked = this.revokes;
  }

  /** The execution sandbox `init` without `-R` registers. */
  execution = 'o/exec';

  /** The properties systemd gives the service its quadlet generates, those `argv` asks for with `-p`. */
  private show(argv: string[]): ExecResult {
    const name = this.unit.replace('.service', '');
    const active = this.service === 'active';
    const props: Record<string, string | undefined> = {
      ActiveState: this.service,
      SubState: active ? 'running' : 'dead',
      UnitFileState: 'generated',
      ControlGroup: active ? this.controlGroup : '',
      MainPID: active ? '500' : '0',
      FragmentPath: `/run/user/${this.uid}/systemd/generator/${this.unit}`,
      SourcePath: `${this.config}/containers/systemd/${name}.container`,
      ...this.unitProps,
    };
    const wanted = argv.filter((_, i) => argv[i - 1] === '-p');
    const lines = wanted.filter((p) => props[p] !== undefined).map((p) => `${p}=${props[p]}\n`);
    return { code: 0, stdout: lines.join(''), stderr: '' };
  }

  get controlGroup(): string {
    return `/user.slice/user-${this.uid}.slice/user@${this.uid}.service/app.slice/${this.unit}`;
  }

  /** The inspect answer of its container, in the order `readHostContainer` selects the fields. */
  private inspect(): ExecResult {
    const dir = join(this.file, '..');
    const c = {
      id: this.containerId,
      image: this.image,
      running: true,
      pid: 600,
      path: 'nibfin',
      args: ['host', 'run'],
      mounts: [{ Type: 'bind', Source: dir, Destination: dir }],
      ...this.inspected,
    };
    return { code: 0, stdout: `${JSON.stringify([c.id, c.image, c.running, c.pid, c.path, c.args, c.mounts])}\n`, stderr: '' };
  }

  /** Answers the reads of the service and its processes, on the host or inside the VM. */
  private machineRead(argv: string[]): ExecResult | undefined {
    if (argv[0] === 'systemctl' && argv[2] === 'show' && argv.at(-1) === this.unit) return this.show(argv);
    const pid = argv.length === 2 && argv[0] === 'cat' ? /^\/proc\/(\d+)\/cgroup$/.exec(argv[1] as string)?.[1] : undefined;
    if (pid === '500') return { code: 0, stdout: `0::${this.controlGroup}/supervisor\n`, stderr: '' };
    if (pid === '600')
      return { code: 0, stdout: this.cgroup ?? `0::${this.controlGroup}/libpod-payload-${this.containerId}\n`, stderr: '' };
    return undefined;
  }

  /** Answers a script run by `podman machine ssh`. */
  private vm(script: string): ExecResult | undefined {
    if (this.machine !== 'running') return { code: 125, stdout: '', stderr: 'Error: vm "podman-machine-default" is not running' };
    if (script.includes('nibfin-e2e uid')) {
      const lines = [`uid ${this.uid}`, `home ${this.home}`, `config ${this.config}`, `data ${this.data}`];
      return { code: 0, stdout: ['Connecting to vm.', ...lines.map((l) => `nibfin-e2e ${l}`), ''].join('\r\n'), stderr: '' };
    }
    const command = script.split('; ').at(-1) as string;
    return this.machineRead(command.split(' ').map((w) => w.replace(/^'(.*)'$/, '$1')));
  }

  /**
   * Answers `podman events --stream=false`, `podman ps`, the host status and log commands, the podman
   * machine commands, the reads of nibfin-host's own container and the inspection of a Job container.
   */
  private podman(argv: string[]): ExecResult | undefined {
    const ok = (lines: string[]) => ({ code: 0, stdout: lines.map((l) => `${l}\n`).join(''), stderr: '' });
    const container = this.unit.replace('.service', '');
    if (argv[1] === 'container' && argv.at(-1) === container) {
      const exists = this.service === 'active';
      if (argv[2] === 'exists') return { code: exists ? 0 : 1, stdout: '', stderr: '' };
      if (!exists || argv[2] !== 'inspect') return { code: 125, stdout: '', stderr: `Error: no such container ${container}` };
      // Three reads inspect it: the whole inspection, its ports, and its id, image, state, command and mounts.
      if (!argv.includes('--format')) return this.container && ok([inspection(this.container)]);
      return argv[4]?.includes('.HostConfig.') ? ok([JSON.stringify([this.network, this.portBindings])]) : this.inspect();
    }
    if (argv[1] === 'exec' && argv[2] === container && argv[3] === 'cat') {
      const table = this.sockets[argv[4] as string];
      return table === undefined
        ? { code: 1, stdout: '', stderr: `cat: ${argv[4]}: No such file or directory` }
        : { code: 0, stdout: table, stderr: '' };
    }
    const a = argv.join(' ');
    if (a === 'podman machine inspect') return ok([JSON.stringify([{ Name: 'podman-machine-default', State: this.machine }])]);
    if (a.startsWith('podman machine ssh podman-machine-default ')) return this.vm(argv[4] as string);
    if (a === 'podman machine list --format json') return ok(['[]']);
    const mine = this.containers.filter((c) => argv.includes(`label=io.github.taco3064.nibfin.repo=${c.repo}`));
    if (argv[1] === 'events') {
      const since = Date.parse(argv[argv.indexOf('--since') + 1] as string);
      const lines: string[] = [];
      if (this.endJobsOnEvents !== undefined)
        for (const c of mine.filter((x) => x.endedAt === undefined)) Object.assign(c, { endedAt: Date.now(), exitCode: this.endJobsOnEvents });
      for (const c of mine) {
        if (c.startedAt >= since) lines.push(eventLine('start', c));
        if (c.endedAt !== undefined && c.endedAt >= since) lines.push(eventLine('died', c));
      }
      return ok(lines);
    }
    if (argv[1] === 'ps' && argv.includes('--quiet')) return ok(mine.filter((c) => c.endedAt === undefined).map((c) => c.id));
    if (argv.join(' ') === `podman exec ${container} nibfin host status`) return ok([JSON.stringify(this.feed())]);
    if (argv[1] === 'ps' && argv.includes('{{.ID}} {{.Image}}'))
      return ok(this.containers.filter((c) => c.endedAt === undefined && argv.includes(`id=${c.id}`)).map((c) => `${c.id} ${c.image ?? IMAGE}`));
    if (argv[1] === 'container' && argv[2] === 'inspect') {
      const job = this.containers.find((c) => c.id === argv[3] && c.endedAt === undefined);
      return job && ok([inspection({ image: job.image ?? IMAGE, startedAt: new Date(job.startedAt).toISOString() })]);
    }
    const log = `podman exec ${container} nibfin host log `;
    if (!argv.join(' ').startsWith(log)) return undefined;
    const text = this.logs.get(argv.at(-1) as string);
    return text === undefined
      ? { code: 1, stdout: '', stderr: `nibfin host log: no log of job ${argv.at(-1)}` }
      : { code: 0, stdout: text, stderr: '' };
  }

  /** Answers a command of the host: `gh nibfin …`, the Job containers and logs, the reads of its own service and container, and the state, stop, start and restart of the service; undefined for others. */
  respond(argv: string[]): ExecResult | undefined {
    if (argv[0] === 'gh' && argv[1] === 'nibfin') return this.ghNibfin(argv.slice(2));
    if (argv[0] === 'podman') return this.podman(argv);
    const read = this.machineRead(argv);
    if (read) return read;
    if (argv.join(' ') === `systemctl --user is-active ${this.unit}`)
      return { code: this.service === 'active' ? 0 : 3, stdout: `${this.service}\n`, stderr: '' };
    if (argv.join(' ') === 'systemctl --user daemon-reload') this.reload();
    for (const [verb, act] of [['stop', () => this.stopService()], ['start', () => this.startService()]] as const) {
      if (argv.join(' ') !== `systemctl --user ${verb} ${this.unit}`) continue;
      act();
      return { code: 0, stdout: '', stderr: '' };
    }
    if (argv.join(' ') !== `systemctl --user restart ${this.unit}`) return undefined;
    this.restart();
    return { code: 0, stdout: '', stderr: '' };
  }
}
