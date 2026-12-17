// Telling the first-login container apart from Podman's public view (Proposal R6.11):
// an interactive, non-Job container from the Jobs' image running the CLI's own login.
import type { RunContext } from '../../src/types.ts';
import { tail } from '../lib/check.ts';
import { LABEL_REPO } from '../lib/containers.ts';
import { mainDigest } from '../lib/image.ts';
import { IMAGE } from '../lib/observed-facts.ts';

/**
 * What the scenario keeps of one `podman container inspect` document: an allowlisted
 * projection only. `Config.Env` and everything else are dropped.
 */
export interface LoginContainer {
  id: string;
  imageName: string;
  imageId: string;
  imageDigest: string;
  /** `Config.Entrypoint` followed by `Config.Cmd`. */
  argv: string[];
  tty: boolean;
  openStdin: boolean;
  running: boolean;
  /** Carries the Job repository label (Proposal R9.23). */
  job: boolean;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strings = (v: unknown): string[] =>
  typeof v === 'string' ? (v ? [v] : []) : Array.isArray(v) ? v.map((s) => String(s)) : [];

export function projectLogin(raw: unknown): LoginContainer | undefined {
  const c = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
  if (!c || typeof c !== 'object') return undefined;
  const config = (c.Config && typeof c.Config === 'object' ? c.Config : {}) as Record<string, unknown>;
  const state = (c.State && typeof c.State === 'object' ? c.State : {}) as Record<string, unknown>;
  const labels = (config.Labels && typeof config.Labels === 'object' ? config.Labels : {}) as Record<string, unknown>;
  return {
    id: str(c.Id),
    imageName: str(c.ImageName),
    imageId: str(c.Image),
    imageDigest: str(c.ImageDigest),
    argv: [...strings(config.Entrypoint), ...strings(config.Cmd)],
    tty: config.Tty === true,
    openStdin: config.OpenStdin === true,
    running: state.Running === true,
    job: Object.prototype.hasOwnProperty.call(labels, LABEL_REPO),
  };
}

/** Flags `claude auth login` documents; `--email` takes a value. */
const LOGIN_FLAGS = new Set(['--sso', '--console']);

/** The Claude CLI's own login: `claude auth login`, with only its documented flags (`--email <value>`, `--sso`, `--console`). */
export function isCliLogin(argv: string[]): boolean {
  for (let i = 0; i + 2 < argv.length; i++) {
    const bin = argv[i] ?? '';
    if ((bin === 'claude' || bin.endsWith('/claude')) && argv[i + 1] === 'auth' && argv[i + 2] === 'login') {
      const rest = argv.slice(i + 3);
      for (let j = 0; j < rest.length; j++) {
        const arg = rest[j] ?? '';
        if (arg === '--email') {
          if (j + 1 >= rest.length) return false;
          j++;
        } else if (!LOGIN_FLAGS.has(arg)) return false;
      }
      return true;
    }
  }
  return false;
}

/** IDs from `podman ps --format {{.ID}}` output. */
export function parseIds(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A container or image id without the `sha256:` prefix, lower case. */
export const bareImageId = (id: string): string => id.replace(/^sha256:/, '').toLowerCase();
/** The 12-character short form of an id. */
export const shortId = (id: string): string => bareImageId(id).slice(0, 12) || '(none)';

/** One container in `Check` style: id, image, command and the TTY / stdin fields. */
export function describeLogin(c: LoginContainer): string {
  return `container ${shortId(c.id)} image ${c.imageName || '(none)'} (${c.imageDigest || 'no digest'}, id ${shortId(c.imageId)}) command "${c.argv.join(' ')}" Tty=${c.tty} OpenStdin=${c.openStdin}`;
}

function shapeMisses(c: LoginContainer): string[] {
  const misses: string[] = [];
  if (c.job) misses.push(`carries the Job label ${LABEL_REPO}`);
  if (!c.running) misses.push('not running');
  if (!c.openStdin && !c.tty) misses.push('not interactive');
  if (!isCliLogin(c.argv)) misses.push("not the CLI's own login (claude auth login)");
  return misses;
}

/**
 * Why `c` is not shaped like the login container (Job label, running, interactive, the
 * CLI's own login), whatever its image; undefined when it is.
 */
export function shapeMiss(c: LoginContainer): string | undefined {
  const misses = shapeMisses(c);
  return misses.length ? misses.join(', ') : undefined;
}

/** Why `c` is not the login container, or undefined when it is. */
export function loginMiss(c: LoginContainer, jobImageId: string): string | undefined {
  const misses = shapeMisses(c);
  if (!c.imageId || bareImageId(c.imageId) !== bareImageId(jobImageId))
    misses.push(`image id differs from the Jobs' image id ${shortId(jobImageId)}`);
  return misses.length ? misses.join(', ') : undefined;
}

/** Login-shaped, but from an image id other than the Jobs' (a candidate for a newer `:main`). */
export function otherImageLogin(c: LoginContainer, jobImageId: string): boolean {
  return shapeMiss(c) === undefined && bareImageId(c.imageId) !== bareImageId(jobImageId);
}

/** The first container that is the login container, and why each other one is not. */
export function pickLogin(list: LoginContainer[], jobImageId: string): { match?: LoginContainer; problems: string[] } {
  const problems: string[] = [];
  for (const c of list) {
    const miss = loginMiss(c, jobImageId);
    if (miss === undefined) return { match: c, problems };
    problems.push(`${describeLogin(c)}: ${miss}`);
  }
  return { problems };
}

/** The GHCR `:main` image read after the sample: its digest and, when present locally, its image id; or the read error. */
export type CurrentMain = { digest: string; imageId?: string } | { error: string };

export interface LoginVerdictInput {
  seen: LoginContainer[];
  /** The Jobs' `IMAGE@digest`. */
  ref: string;
  jobImageId: string;
  /** The digest of the image nibfin-host runs, which its Jobs and the login use. */
  hostDigest: string;
  /** Undefined when GHCR was not read. */
  current?: CurrentMain;
  volume: string;
  /** How the sample ended, as text (for example "within 60 s"). */
  waitText: string;
}

/**
 * The R6.11 failure when no sampled container is the login container (Proposal R6.11,
 * R1.14). No outcome is run state: the login must run in the Jobs' image pulled by digest
 * (Proposal R5.7, R8.2), so a login-shaped candidate from any other image fails R6.11,
 * even one proven to be from the current GHCR `:main` (its digest, or its image id equal
 * to the local id of the current digest). The GHCR read only adds context that names the
 * cause; the observation stays in every reason.
 */
export function loginVerdict(input: LoginVerdictInput): { failure: string } {
  const { seen, ref, jobImageId, hostDigest, current, volume, waitText } = input;
  const problems = pickLogin(seen, jobImageId).problems;
  const observed = problems.length ? problems.join('; ') : `no running container mounting ${volume}`;
  const r611 = `R6.11: expected an interactive container from the Jobs' image ${ref} running the CLI's own login (claude auth login) while the guide was shown; observed: ${observed} ${waitText}`;
  if (!current) return { failure: r611 };
  if ('error' in current)
    return { failure: `${r611} (GHCR :main could not be read to rule out a newer image: ${current.error})` };
  if (current.digest === hostDigest) return { failure: r611 };
  const fromCurrent = (c: LoginContainer) =>
    (!!c.imageDigest && c.imageDigest === current.digest) ||
    (!!current.imageId && !!c.imageId && bareImageId(c.imageId) === bareImageId(current.imageId));
  const proven = seen.find((c) => otherImageLogin(c, jobImageId) && fromCurrent(c));
  if (!proven)
    return {
      failure: `${r611} (GHCR :main is ${current.digest}, nibfin-host runs ${hostDigest}; no login candidate is from it)`,
    };
  return {
    failure: `${r611} (GHCR :main is ${current.digest}, nibfin-host runs ${hostDigest}; login candidate ${describeLogin(proven)} is from the current :main, not from the Jobs' image ${ref})`,
  };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How long the login container is sampled for once the guide is shown. */
const LOGIN_CONTAINER_MS = 60_000;
const SAMPLE_MS = 1_000;

/** Full IDs of the running containers that mount the login volume (for sampling). */
async function runningVolumeContainers(ctx: RunContext, volume: string): Promise<string[]> {
  const argv = ['podman', 'ps', '--no-trunc', '--filter', `volume=${volume}`, '--format', '{{.ID}}'];
  const r = await ctx.exec(argv);
  if (r.code !== 0) throw new Error(`${argv.slice(0, 5).join(' ')} exited ${r.code}: ${tail(r, 300)}`);
  return parseIds(r.stdout);
}

/** The local image id of the Jobs' pinned image `${IMAGE}@${digest}`. */
export async function jobImageId(ctx: RunContext, digest: string): Promise<string> {
  const ref = `${IMAGE}@${digest}`;
  const r = await ctx.exec(['podman', 'image', 'inspect', '--format', '{{.Id}}', ref]);
  const id = r.stdout.trim();
  if (r.code !== 0 || !id)
    throw new Error(
      `run state: the Jobs' image ${ref} is not present locally (podman image inspect exited ${r.code}: ${tail(r, 300)})`,
    );
  return id;
}

type Child = ReturnType<RunContext['startGhNibfin']>;
type SampleEnd = 'found' | 'timeout' | 'exited' | 'aborted';

/**
 * Samples the running containers on the login volume every second until a container that
 * is not in `known` is the login container, the deadline passes, the child exits or the
 * run aborts. Only the allowlisted projection of each inspect document is kept (raw output
 * never reaches a log or reason); a container gone between the listing and the inspect is
 * skipped.
 */
async function sampleLogin(
  ctx: RunContext,
  child: Child,
  volume: string,
  known: Set<string>,
  jobId: string,
  ms: number,
): Promise<{ end: SampleEnd; match?: LoginContainer; seen: LoginContainer[] }> {
  const deadline = Date.now() + ms;
  let exited = false;
  // As in waitForOutput: a pattern that never matches rejects only when the child exits.
  child.waitFor(/(?!)/, ms + 60_000).catch(() => {
    if (Date.now() < deadline) exited = true;
  });
  const seen = new Map<string, LoginContainer>();
  const all = () => [...seen.values()];
  for (;;) {
    const list: LoginContainer[] = [];
    for (const id of await runningVolumeContainers(ctx, volume)) {
      // `known` holds short IDs (podman ps without --no-trunc); `id` is the full ID.
      if ([...known].some((k) => id.startsWith(k) || k.startsWith(id))) continue;
      const r = await ctx.exec(['podman', 'container', 'inspect', id]);
      if (r.code !== 0) continue;
      let c: LoginContainer | undefined;
      try {
        c = projectLogin(JSON.parse(r.stdout));
      } catch {
        c = undefined;
      }
      if (!c) continue;
      list.push(c);
      seen.set(describeLogin(c), c);
    }
    const { match } = pickLogin(list, jobId);
    if (match) return { end: 'found', match, seen: all() };
    if (exited) return { end: 'exited', seen: all() };
    if (ctx.signal?.aborted) return { end: 'aborted', seen: all() };
    if (Date.now() >= deadline) return { end: 'timeout', seen: all() };
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(SAMPLE_MS, deadline - Date.now()))));
  }
}

/** The R6.11 outcome, held as a value so the other checks and the cleanup still run. */
export type LoginCheck = { pass: string } | { failure: string };

/**
 * Samples the login container on `volume` while the guide is shown and judges it against
 * the Jobs' image (Proposal R6.11). Containers in `known` existed before the attempt.
 */
export async function checkLoginContainer(
  ctx: RunContext,
  child: Child,
  volume: string,
  known: Set<string>,
  image: { digest: string; id: string },
): Promise<LoginCheck> {
  const ref = `${IMAGE}@${image.digest}`;
  let sample: Awaited<ReturnType<typeof sampleLogin>>;
  try {
    sample = await sampleLogin(ctx, child, volume, known, image.id, LOGIN_CONTAINER_MS);
  } catch (e) {
    return { failure: `R6.11: sampling the login container failed: ${errorText(e)}` };
  }
  const { match } = sample;
  if (match) {
    return {
      pass: `R6.11: login container ${shortId(match.id)} from ${ref} (image ${match.imageName || '(none)'}) ran "${match.argv.join(' ')}" with OpenStdin=${match.openStdin} Tty=${match.tty}`,
    };
  }
  // A login-shaped candidate from another image is read against GHCR :main only to name
  // the cause; loginVerdict reports it as an R6.11 failure even when it is from the
  // current :main, because the login must run in the Jobs' image.
  let current: CurrentMain | undefined;
  if (sample.seen.some((c) => otherImageLogin(c, image.id))) {
    try {
      current = { digest: await mainDigest() };
    } catch (e) {
      current = { error: errorText(e) };
    }
    if ('digest' in current && current.digest !== image.digest) {
      // The current image may not be present locally; then only a digest match can prove it.
      const r = await ctx
        .exec(['podman', 'image', 'inspect', '--format', '{{.Id}}', `${IMAGE}@${current.digest}`])
        .catch(() => undefined);
      const id = r?.stdout.trim();
      if (r?.code === 0 && id) current = { digest: current.digest, imageId: id };
    }
  }
  const when = {
    exited: 'before the command exited',
    aborted: 'before the run budget ended the wait',
    timeout: `within ${LOGIN_CONTAINER_MS / 1000} s`,
    found: '',
  }[sample.end];
  return loginVerdict({
    seen: sample.seen,
    ref,
    jobImageId: image.id,
    hostDigest: image.digest,
    current,
    volume,
    waitText: when,
  });
}
