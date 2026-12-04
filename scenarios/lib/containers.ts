import { abortError } from '../../src/abort.ts';
import type { Exec } from '../../src/host/exec.ts';
import { tail } from './check.ts';
import type { Kit } from './kit.ts';

/** The Podman labels on every Job container (Proposal R9.23). */
export const LABEL_REPO = 'io.github.taco3064.nibfin.repo';
export const LABEL_ISSUE = 'io.github.taco3064.nibfin.issue';
/** The Nibfin job's id and stage; the provider is set only on agent stages, not on `route` and `finish`. */
export const LABEL_JOB = 'io.github.taco3064.nibfin.job';
export const LABEL_STAGE = 'io.github.taco3064.nibfin.stage';
export const LABEL_PROVIDER = 'io.github.taco3064.nibfin.provider';

/** What a Job container's labels name; the provider is set only on agent stages. */
export interface JobLabels {
  repo?: string;
  issue?: number;
  job?: string;
  stage?: string;
  provider?: string;
}

export interface ContainerEvent {
  kind: 'start' | 'died';
  id: string;
  labels: JobLabels;
  /** The image reference the container was created from, when the line names one. */
  image?: string;
  /** When Podman recorded it, in epoch milliseconds; absent when the line names no readable time. */
  at?: number;
  /** Only on `died`. */
  exitCode?: number;
}

/** The stages that run no agent: nibfin-host runs them as containers of the Issue like any other stage (Proposal R5.70). */
export const LIGHT_STAGES: readonly string[] = ['route', 'finish'];

/**
 * What the harness keeps of `podman container inspect`: an allowlisted projection only.
 * The raw JSON holds the Nibfin token in the container environment, so it is dropped.
 */
export interface Projection {
  imageName: string;
  memory: number;
  nanoCpus: number;
  cpuQuota: number;
  pidsLimit: number;
  /** `name` and `type` are Podman's `Name` (empty for bind mounts) and `Type` (volume or bind), when shown. */
  mounts: { source: string; destination: string; name?: string; type?: string }[];
  /** Names (never values) of the model credential variables set in the container environment. */
  credentialEnv: string[];
  /** The Issue number the container's `LABEL_ISSUE` label names, when the label is set. */
  issue?: string;
  /** The Nibfin job id, stage and provider the container's labels name, when set. */
  job?: string;
  stage?: string;
  provider?: string;
  /** Podman's `State.StartedAt`, when shown. */
  startedAt?: string;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The Nibfin labels of a container; an Issue label that is not a whole number names no Issue. */
function jobLabels(raw: unknown): JobLabels {
  const l = record(raw);
  const issue = text(l[LABEL_ISSUE]);
  const out: JobLabels = {
    repo: text(l[LABEL_REPO]),
    issue: issue !== undefined && /^\d+$/.test(issue) ? Number(issue) : undefined,
    job: text(l[LABEL_JOB]),
    stage: text(l[LABEL_STAGE]),
    provider: text(l[LABEL_PROVIDER]),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** The time of an event line: `timeNano`, `time` in seconds, or an ISO `Time`, whichever this Podman prints. */
function eventTime(e: Record<string, unknown>): number | undefined {
  const nano = e.timeNano ?? e.TimeNano;
  const at =
    typeof nano === 'number'
      ? Math.floor(nano / 1e6)
      : typeof e.time === 'number'
        ? e.time * 1000
        : Date.parse(String(e.Time ?? e.time ?? ''));
  return Number.isFinite(at) ? at : undefined;
}

/**
 * Parses one `podman events --format json` line; other event kinds give undefined. Podman 4.9
 * leaves `ContainerExitCode` out of a `died` event exactly when it is 0, and later versions print
 * the 0, so an absent key is 0; a value that is not an integer throws.
 */
export function parseEvent(line: string): ContainerEvent | undefined {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const status = String(e.Status ?? e.status ?? '');
  const id = String(e.ID ?? e.id ?? '');
  if (!id || (status !== 'start' && status !== 'died')) return undefined;
  const at = eventTime(e);
  const image = text(e.Image ?? e.image);
  const out: ContainerEvent = {
    kind: status,
    id,
    labels: jobLabels(e.Attributes ?? e.attributes),
    ...(image === undefined ? {} : { image }),
    ...(at === undefined ? {} : { at }),
  };
  if (status === 'died') {
    const code = 'ContainerExitCode' in e ? e.ContainerExitCode : 0;
    if (typeof code !== 'number' || !Number.isInteger(code))
      throw new Error(`the died event of container ${id} has the exit code ${JSON.stringify(code)}, which is not an integer`);
    out.exitCode = code;
  }
  return out;
}

/** Model credential variables whose presence in a Job environment would hand the CLI a login outside the login volume. */
export const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Projects one inspect document; every environment value is dropped
 * (credential variables keep their name only), and of the labels only the Issue, job, stage and provider are kept.
 */
export function project(raw: unknown): Projection | undefined {
  const c = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
  if (!c || typeof c !== 'object') return undefined;
  const host = (c.HostConfig ?? {}) as Record<string, unknown>;
  const config = (c.Config ?? {}) as { Env?: unknown; Labels?: unknown };
  const labels = (config.Labels && typeof config.Labels === 'object' ? config.Labels : {}) as Record<string, unknown>;
  const issue = text(labels[LABEL_ISSUE]);
  const job = text(labels[LABEL_JOB]);
  const stage = text(labels[LABEL_STAGE]);
  const provider = text(labels[LABEL_PROVIDER]);
  const startedAt = text(((c.State ?? {}) as Record<string, unknown>).StartedAt);
  const credentialEnv = new Set<string>();
  for (const kv of Array.isArray(config.Env) ? config.Env : []) {
    const s = String(kv);
    const i = s.indexOf('=');
    const k = i < 0 ? s : s.slice(0, i);
    if (CREDENTIAL_ENV.includes(k)) credentialEnv.add(k);
  }
  const mounts = (Array.isArray(c.Mounts) ? c.Mounts : []) as Record<string, unknown>[];
  return {
    imageName: String(c.ImageName ?? ''),
    memory: num(host.Memory),
    nanoCpus: num(host.NanoCpus),
    cpuQuota: num(host.CpuQuota),
    pidsLimit: num(host.PidsLimit),
    mounts: mounts.map((m) => {
      const name = text(m.Name);
      const type = text(m.Type);
      return {
        source: String(m.Source ?? m.Name ?? ''),
        destination: String(m.Destination ?? ''),
        ...(name ? { name } : {}),
        ...(type ? { type } : {}),
      };
    }),
    credentialEnv: [...credentialEnv].sort(),
    ...(issue ? { issue } : {}),
    ...(job ? { job } : {}),
    ...(stage ? { stage } : {}),
    ...(provider ? { provider } : {}),
    ...(startedAt ? { startedAt } : {}),
  };
}

/** Inspects a container; one already gone gives undefined. Its output never reaches a log or an error. */
export async function inspect(exec: Exec, id: string): Promise<Projection | undefined> {
  const r = await exec(['podman', 'container', 'inspect', id]);
  if (r.code !== 0) return undefined;
  try {
    return project(JSON.parse(r.stdout));
  } catch {
    return undefined;
  }
}

export interface Watch {
  readonly events: ContainerEvent[];
  /** The projection taken on each `start`, by container id (undefined when the container was already gone). */
  readonly projections: Map<string, Projection | undefined>;
  /** Waits until `n` `start` events were seen, or fails at the deadline naming `what` (or at once when `kit.signal` aborts). */
  started(n: number, deadlineMs: number, what: string): Promise<ContainerEvent>;
  /** Waits until `n` `died` events were seen, or fails at the deadline naming `what`. */
  died(n: number, deadlineMs: number, what: string): Promise<ContainerEvent>;
  /** Waits until each id has a `died` event. */
  diedAll(ids: string[], deadlineMs: number, what: string): Promise<void>;
  /**
   * Waits until each id has a `died` event or the deadline passes, and resolves with the ids
   * still lacking one (empty when all ended). It still fails when the stream ends or `kit.signal` aborts.
   */
  diedBy(ids: string[], deadlineMs: number, what: string): Promise<string[]>;
  /** Resolves when the projection of the container is taken. */
  projection(id: string): Promise<Projection | undefined>;
  stop(): void;
}

/**
 * Watches the Job containers of a repository on a `podman events` stream; nothing polls. With an
 * Issue it counts only that Issue's agent stages, so its first container is the first agent Job and
 * not `route`; without one it counts every Job container. Podman ORs repeated label filters, so it
 * filters by repository only and each event's own labels decide here. Each `start` is inspected at once and only the projection is kept.
 * `onStart` runs for each start before waiters see it.
 */
export function watchJobContainers(
  kit: Kit,
  repo: string,
  issue?: number,
  onStart?: (e: ContainerEvent, index: number) => Promise<void> | void,
): Watch {
  const events: ContainerEvent[] = [];
  const projections = new Map<string, Projection | undefined>();
  const pending = new Map<string, Promise<Projection | undefined>>();
  const waiters = new Set<() => void>();
  let ended: string | undefined;
  const filters = ['--filter', 'type=container', '--filter', `label=${LABEL_REPO}=${repo}`];
  const counts = ({ labels: l }: ContainerEvent) =>
    l.repo === repo && (issue === undefined || (l.issue === issue && !LIGHT_STAGES.includes(l.stage ?? '')));
  let chain = Promise.resolve();
  // `--since` replays the last seconds, so an event between starting the stream and a later
  // `podman ps` is not missed; the stream then follows new events.
  const stream = kit.stream(['podman', 'events', '--format', 'json', '--since', '10s', ...filters], (line) => {
    chain = chain
      .then(async () => {
        const e = parseEvent(line);
        if (!e || !counts(e)) return;
        if (e.kind === 'start') {
          const p = inspect(kit.exec, e.id).then((x) => (projections.set(e.id, x), x));
          pending.set(e.id, p);
          await p;
          await onStart?.(e, events.filter((x) => x.kind === 'start').length);
        }
        events.push(e);
        for (const w of [...waiters]) w();
      })
      .catch((error: unknown) => {
        ended = `handling a container event failed: ${error instanceof Error ? error.message : String(error)}`;
        for (const w of [...waiters]) w();
      });
  });
  stream.closed.then((code) => {
    ended ??= `podman events exited ${code}`;
    for (const w of [...waiters]) w();
  });

  // At the deadline `onTimeout` gives the result, or the wait fails with a timeout naming `what`.
  const until = <T>(test: () => T | undefined, deadlineMs: number, what: string, onTimeout?: () => T) =>
    new Promise<T>((resolve, reject) => {
      const check = () => {
        const got = test();
        if (got !== undefined) return done(() => resolve(got));
        if (ended) return done(() => reject(new Error(`${ended} while waiting for ${what}`)));
      };
      const timer = setTimeout(
        () =>
          done(() =>
            onTimeout
              ? resolve(onTimeout())
              : reject(new Error(`timed out after ${Math.round(deadlineMs / 1000)} s waiting for ${what}`)),
          ),
        deadlineMs,
      );
      const onAbort = () => done(() => reject(abortError(kit.signal)));
      const done = (f: () => void) => {
        clearTimeout(timer);
        kit.signal.removeEventListener('abort', onAbort);
        waiters.delete(check);
        f();
      };
      if (kit.signal.aborted) return onAbort();
      kit.signal.addEventListener('abort', onAbort, { once: true });
      waiters.add(check);
      check();
    });
  const alive = (ids: string[]) =>
    ids.filter((id) => !events.some((e) => e.kind === 'died' && (e.id.startsWith(id) || id.startsWith(e.id))));
  const nth = (kind: ContainerEvent['kind'], n: number) => () => events.filter((e) => e.kind === kind)[n - 1];

  return {
    events,
    projections,
    started: (n, ms, what) => until(nth('start', n), ms, what),
    died: (n, ms, what) => until(nth('died', n), ms, what),
    diedAll: async (ids, ms, what) => {
      await until(() => (alive(ids).length ? undefined : true), ms, `${what} (${ids.length} container(s))`);
    },
    diedBy: (ids, ms, what) =>
      until(
        () => (alive(ids).length ? undefined : []),
        ms,
        `${what} (${ids.length} container(s))`,
        () => alive(ids),
      ),
    projection: (id) => pending.get(id) ?? Promise.resolve(projections.get(id)),
    stop: () => {
      ended ??= 'the watch was stopped';
      stream.stop();
    },
  };
}

/** One Job container as Podman's event log shows it; a container without a `died` event has no end and no exit code. */
export interface JobContainer extends JobLabels {
  container: string;
  /** The image reference the container was created from, when an event named it. */
  image?: string;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number;
}

/**
 * Every Job container of a repository that started or ended since `since` (epoch milliseconds),
 * from one read of Podman's event log. Finished Job containers are removed, so only their events
 * still name their job id, image, times and exit code.
 */
export async function containerHistory(exec: Exec, repo: string, since: number): Promise<JobContainer[]> {
  const argv = [
    'podman', 'events', '--format', 'json', '--stream=false',
    '--since', new Date(since).toISOString(),
    '--filter', 'type=container', '--filter', `label=${LABEL_REPO}=${repo}`,
  ];
  const r = await exec(argv);
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail({ stdout: '', stderr: r.stderr })}`);
  const out = new Map<string, JobContainer>();
  for (const line of r.stdout.split('\n')) {
    const e = parseEvent(line);
    if (!e || e.labels.repo !== repo) continue;
    const c: JobContainer = out.get(e.id) ?? { container: e.id, ...e.labels };
    if (e.image !== undefined) c.image ??= e.image;
    if (e.kind === 'start') c.startedAt ??= e.at;
    else {
      c.endedAt = e.at;
      c.exitCode = e.exitCode;
    }
    out.set(e.id, c);
  }
  return [...out.values()];
}

/** Ids of the running Job containers of a repository. */
export async function runningJobContainers(exec: Exec, repo: string): Promise<string[]> {
  const r = await exec(['podman', 'ps', '--quiet', '--no-trunc', '--filter', `label=${LABEL_REPO}=${repo}`]);
  if (r.code !== 0) throw new Error(`podman ps exited ${r.code}: ${r.stderr.trim().slice(-2000)}`);
  return r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** A running container's full id and image name, from `podman ps --format '{{.ID}} {{.Image}}'`. */
export interface ContainerRead {
  id: string;
  image: string;
}

/**
 * Parses `podman ps --no-trunc --format '{{.ID}} {{.Image}}'` output for one container:
 * the line whose id is `id` (the filter matches id prefixes), or `'gone'` when there is none.
 */
export function parseContainerLine(stdout: string, id: string): ContainerRead | 'gone' {
  for (const line of stdout.split('\n')) {
    const [cid, image, ...rest] = line.trim().split(/\s+/);
    if (cid === id && image && !rest.length) return { id: cid, image };
  }
  return 'gone';
}

/**
 * Reads a running container's id and image (Proposal R5.55); `'gone'` once it ended (Job
 * containers run with `--rm`). The command prints no environment, so no secret can appear.
 * A failing `podman ps` throws with the command and the end of its output.
 */
export async function readContainer(exec: Exec, id: string): Promise<ContainerRead | 'gone'> {
  const argv = ['podman', 'ps', '--no-trunc', '--filter', `id=${id}`, '--format', '{{.ID}} {{.Image}}'];
  const r = await exec(argv);
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r)}`);
  return parseContainerLine(r.stdout, id);
}
