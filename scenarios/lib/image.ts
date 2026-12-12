import type { GitHub } from '../../src/host/github.ts';
import type { Outcome } from '../../src/types.ts';
import { message, precondition } from './check.ts';

const REPO = 'taco3064/nibfin';
/** The repository whose main commits the images are built from and tagged with. */
const SOURCE = 'taco3064/nibfin-core';
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The digest a tag of `ghcr.io/taco3064/nibfin` points at, read anonymously: GHCR's own
 * pull token, never a GitHub token. A missing tag (404) gives undefined.
 */
export async function tagDigest(tag: string, fetchFn: typeof fetch = fetch): Promise<string | undefined> {
  const t = await fetchFn(`https://ghcr.io/token?scope=repository:${REPO}:pull`);
  if (!t.ok) throw new Error(`GHCR token request returned ${t.status}`);
  const { token } = (await t.json()) as { token?: string };
  if (!token) throw new Error('GHCR returned no anonymous pull token');
  const res = await fetchFn(`https://ghcr.io/v2/${REPO}/manifests/${encodeURIComponent(tag)}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept:
        'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json',
    },
  });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GHCR HEAD ${REPO}:${tag} returned ${res.status}`);
  const digest = res.headers.get('docker-content-digest') ?? '';
  if (!DIGEST.test(digest)) throw new Error(`GHCR returned no valid digest for ${REPO}:${tag}`);
  return digest;
}

/**
 * The digest of `ghcr.io/taco3064/nibfin:main`. nibfin-core moves `main` only after
 * attesting the image, so it is the newest signed main image, which a source-built `gh nibfin`
 * without a pinned digest takes (Proposal R8.7, R5.6).
 */
export async function mainDigest(fetchFn: typeof fetch = fetch): Promise<string> {
  const digest = await tagDigest('main', fetchFn);
  if (digest === undefined) throw new Error(`GHCR HEAD ${REPO}:main returned 404`);
  return digest;
}

/**
 * Undefined when GHCR `:main` is still the digest `runner add` took; otherwise a
 * "precondition not reached" failure naming both: with a newer image a change by `upgrade` is correct.
 */
export async function requireCurrentImage(
  imageDigest: string,
  fetchFn: typeof fetch = fetch,
): Promise<Outcome | undefined> {
  const current = await mainDigest(fetchFn);
  if (current === imageDigest) return undefined;
  return precondition(`GHCR :main is ${current}, runner add took ${imageDigest}; a newer main image appeared after it`);
}

/** One read of GHCR `:main`: its digest, or why the read failed. */
export type MainReading = { digest: string } | { error: string };

/** GHCR `:main` read with `mainDigest`; a failed read becomes its error and never rejects. */
export async function readMain(fetchFn: typeof fetch = fetch): Promise<MainReading> {
  try {
    return { digest: await mainDigest(fetchFn) };
  } catch (error) {
    return { error: message(error) };
  }
}

export type CommandImage = { holds: true } | { mismatch: string } | { precondition: Outcome };

/** A recorded reading, or undefined when the value is not one. */
function asReading(r: unknown): MainReading | undefined {
  if (typeof r !== 'object' || r === null) return undefined;
  const { digest, error } = r as { digest?: unknown; error?: unknown };
  if (typeof digest === 'string') return { digest };
  if (typeof error === 'string') return { error };
  return undefined;
}

/**
 * Judges the digest a command took (`setup`, `runner add` or `upgrade`) against GHCR `:main` read
 * right before and right after it ran: a source-built `gh nibfin` (as the gate installs) must take the
 * newest signed main image as of that moment (Proposal R8.7), and `:main` moves after each
 * nibfin-core merge that affects the image (R8.1). `around` can come from untyped facts, so it is
 * checked here. Equal readings decide the result. Readings that differ (`:main` moved while the
 * command ran) or a missing or failed reading leave nothing to compare with, so they are a
 * "precondition not reached" rather than a product result.
 */
export function judgeCommandImage(command: string, taken: string, around: unknown): CommandImage {
  const { before: b, after: a } = (typeof around === 'object' && around !== null ? around : {}) as {
    before?: unknown;
    after?: unknown;
  };
  const before = asReading(b);
  const after = asReading(a);
  const unread = (what: string, next: string) => ({ precondition: precondition(`${what}; ${command} took ${taken}; ${next}`) });
  if (!before || !after)
    return unread(
      `no GHCR :main reading was recorded ${before ? 'right after' : 'right before'} ${command}`,
      `rerun the gate so GHCR :main is read around ${command}`,
    );
  if ('error' in before || 'error' in after) {
    const [when, error] = 'error' in before ? ['right before', before.error] : ['right after', (after as { error: string }).error];
    return unread(`reading GHCR :main ${when} ${command} failed: ${error}`, 'rerun the gate once GHCR answers');
  }
  if (before.digest !== after.digest)
    return unread(
      `GHCR :main moved while ${command} ran: ${before.digest} right before, ${after.digest} right after`,
      'rerun the gate when nibfin-core is not publishing a main image',
    );
  if (taken !== before.digest)
    return { mismatch: `${command} took ${taken}, but GHCR :main was ${before.digest} right before and right after it` };
  return { holds: true };
}

export interface CommitImage {
  /** A nibfin-core main commit. */
  sha: string;
  /** The digest of the image tagged with that commit; undefined when none was built (Proposal R8.1). */
  digest?: string;
}

export type OldCandidates = { current: CommitImage; older: { sha: string; digest: string }[] } | { reason: string };

/**
 * Earlier images to run before an upgrade (Proposal R5.38, R5.55). `chain` is nibfin-core's main
 * commits, newest first, each with its commit-tag digest. Finds the first commit whose
 * image is `dNew` and returns it with up to `max` older commits whose image differs from
 * `dNew` (each digest once), nearest first; otherwise a reason.
 */
export function oldCandidates(chain: CommitImage[], dNew: string, max = 3): OldCandidates {
  const at = chain.findIndex((c) => c.digest === dNew);
  if (at < 0) return { reason: `no nibfin-core main commit tag among the ${chain.length} read points at ${dNew}` };
  const current = chain[at] as CommitImage;
  const older: { sha: string; digest: string }[] = [];
  for (const c of chain.slice(at + 1)) {
    if (older.length >= max) break;
    if (c.digest === undefined || c.digest === dNew || older.some((o) => o.digest === c.digest)) continue;
    older.push({ sha: c.sha, digest: c.digest });
  }
  if (!older.length)
    return { reason: `no nibfin-core main commit older than ${current.sha} has an image other than ${dNew}` };
  return { current, older };
}

/** Where the commit a Worker reports stands against the commit of the latest image. */
export type CommitPlace =
  | { at: 'current' }
  | { at: 'behind' }
  /** `outside` is set when the commit, or the image's, is not in the listed window, so ancestry may still place it. */
  | { at: 'unmatched'; reason: string; outside?: true };

/**
 * Places `commit`, what the Worker's `/live` names, against `newSha`, the commit of the latest image.
 * `commits` is nibfin-core's main commits, newest first. Only a full SHA from that list that comes
 * after `newSha` is behind; anything else that is not `newSha` is unmatched, with the reason, and
 * never guessed. A commit outside the list is unmatched with `outside`: `placeAgainstImage` then asks
 * nibfin-core's ancestry.
 */
export function placeCommit(commit: string | null, newSha: string, commits: string[]): CommitPlace {
  if (commit === newSha) return { at: 'current' };
  const unmatched = (reason: string): CommitPlace => ({ at: 'unmatched', reason });
  const outside = (reason: string): CommitPlace => ({ at: 'unmatched', reason, outside: true });
  if (commit === null) return unmatched('it names no commit');
  if (!/^[0-9a-f]{40}$/.test(commit)) return unmatched(`"${commit}" is not a full commit SHA`);
  const at = commits.indexOf(commit);
  if (at < 0) return outside(`${commit} is not among the latest ${commits.length} nibfin-core main commits`);
  const latest = commits.indexOf(newSha);
  if (latest < 0) return outside(`${newSha}, the commit of the latest image, is not among the latest ${commits.length} nibfin-core main commits`);
  return at > latest ? { at: 'behind' } : unmatched(`${commit} is newer than ${newSha}, the commit of the latest image`);
}

/**
 * Places `workerSha` against `imageSha` by nibfin-core's ancestry, with the public compare
 * `{workerSha}...{imageSha}`: its `status` describes the image relative to the Worker. The image ahead
 * is behind for the Worker; identical is current; the Worker ahead, diverged or a compare that cannot
 * be read is unmatched, naming the status or error. Only an abort of the run is thrown.
 */
export async function compareCommits(
  github: Pick<GitHub, 'rest'>,
  workerSha: string,
  imageSha: string,
  signal?: AbortSignal,
): Promise<CommitPlace> {
  const call = `GET /repos/${SOURCE}/compare/${workerSha}...${imageSha}`;
  const unmatched = (reason: string): CommitPlace => ({ at: 'unmatched', reason });
  try {
    const { data, status } = await github.rest<{ status?: string; ahead_by?: number; behind_by?: number }>(
      'GET',
      `/repos/${SOURCE}/compare/${workerSha}...${imageSha}?per_page=1`,
      undefined,
      [404],
    );
    if (status !== 200) return unmatched(`${call} returned ${status}, so the ancestry of ${workerSha} is unknown`);
    switch (data.status) {
      case 'ahead':
        return { at: 'behind' };
      case 'identical':
        return { at: 'current' };
      case 'behind':
        return unmatched(`${workerSha} is ahead of ${imageSha}, the commit of the latest image (compare: behind)`);
      case 'diverged':
        return unmatched(
          `${workerSha} and ${imageSha}, the commit of the latest image, have diverged (compare: diverged, ahead_by ${data.ahead_by}, behind_by ${data.behind_by})`,
        );
      default:
        return unmatched(`${call} returned the status ${JSON.stringify(data.status)}`);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return unmatched(`${call} failed: ${message(error)}`);
  }
}

/**
 * Places a Worker's build against the latest image's commit: the listed window first, then the
 * ancestry compare for a commit outside it. Undefined when the build or the image could not be read.
 */
export async function placeAgainstImage(
  github: Pick<GitHub, 'rest'>,
  build: BuildFact,
  image: ImageFact,
  signal?: AbortSignal,
): Promise<CommitPlace | undefined> {
  if ('error' in build || 'error' in image) return undefined;
  const place = placeCommit(build.commit, image.newSha, image.commits);
  if (place.at !== 'unmatched' || !place.outside || build.commit === null) return place;
  return compareCommits(github, build.commit, image.newSha, signal);
}

/** The commit a Worker's `/live` names, or null when it names none; a failed read is its error. */
export type BuildFact = { commit: string | null } | { error: string };

/** The latest image, the nibfin-core commit tagged with it and the main commits read to find it. */
export type ImageFact = { digest: string; newSha: string; commits: string[] } | { digest?: string; error: string };

/**
 * Places a Worker's build against the latest image's commit, and names the facts. Only a Worker shown
 * to be behind is `behind`; a current one, one that cannot be placed or a failed read is not.
 */
export function placeBuild({
  build,
  image,
  place = 'error' in build || 'error' in image ? undefined : placeCommit(build.commit, image.newSha, image.commits),
}: {
  build: BuildFact;
  image: ImageFact;
  /** The placement from `placeAgainstImage`; the listed window alone when not given. */
  place?: CommitPlace;
}): { behind: boolean; text: string } {
  const worker =
    'error' in build
      ? `the Worker's commit could not be read: ${build.error}`
      : `the Worker's /live names ${build.commit === null ? 'no commit' : `the commit ${build.commit}`}`;
  const latest =
    'error' in image
      ? `the commit of the latest image${image.digest ? ` ${image.digest}` : ''} could not be found: ${image.error}`
      : `the latest image ${image.digest} is of the commit ${image.newSha}`;
  let stands = 'unmatched: the two commits could not both be read';
  if (place) stands = place.at === 'unmatched' ? `unmatched: ${place.reason}` : place.at;
  return { behind: place?.at === 'behind', text: `${worker}; ${latest}; the Worker's place: ${stands}` };
}

/**
 * The nibfin-core main commit whose image tag points at `digest`, the latest image, with the main
 * commits that were listed, newest first. Tags are read newest first until one points at it; when
 * none of those commits does, this throws with the number read.
 */
export async function latestImageCommit(
  github: Pick<GitHub, 'rest'>,
  digest: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ newSha: string; commits: string[] }> {
  const { data } = await github.rest<{ sha: string }[]>('GET', `/repos/${SOURCE}/commits?sha=main&per_page=100`);
  const commits = data.map((c) => c.sha);
  for (const sha of commits) if ((await tagDigest(sha, fetchFn)) === digest) return { newSha: sha, commits };
  throw new Error(`no nibfin-core main commit tag among the ${commits.length} read points at ${digest}`);
}
