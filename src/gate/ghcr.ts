import { createHash } from 'node:crypto';
import { GHCR_HOST, IMAGE_NAME } from '../host/config.ts';

/**
 * A minimal OCI registry client for the Nibfin image on GHCR: read a manifest or a config blob,
 * and put a manifest under a tag. Everything the registry answers is untrusted: bodies are
 * size-capped, parsed defensively and checked against the sha256 they were fetched by. Errors name
 * the method, the path and the status; no header, token or credential ever enters a message.
 */

export class GhcrError extends Error {}

const MAX_BYTES = 4 * 1024 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
export const REVISION_LABEL = 'org.opencontainers.image.revision';

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export interface Manifest {
  bytes: Uint8Array;
  contentType: string;
  /** The sha256 of `bytes`, computed here. */
  digest: string;
}

export interface Ghcr {
  /** A bearer token: anonymous pull, or pull and push when Basic credentials are given. */
  token(basic?: { user: string; password: string }): Promise<string>;
  /** The manifest at a digest or tag, or null when it does not exist. */
  manifest(ref: string, token: string): Promise<Manifest | null>;
  /** Puts exactly these bytes under `tag`; returns the digest the registry reports. */
  putManifest(tag: string, bytes: Uint8Array, contentType: string, token: string): Promise<string>;
  /** The nibfin-core commit the image at `digest` was built from, equal across its platforms. */
  imageRevision(digest: string, token: string): Promise<string>;
}

const sha256 = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readCapped(res: Response, what: string): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) throw new GhcrError(`${what}: the response is larger than ${MAX_BYTES} bytes`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new GhcrError(`${what}: the response is larger than ${MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function parseJson(bytes: Uint8Array, what: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new GhcrError(`${what} is not JSON`);
  }
  if (!isObject(doc)) throw new GhcrError(`${what} is not a JSON object`);
  return doc;
}

export function createGhcr(fetchFn: typeof fetch = fetch, host: string = GHCR_HOST, name: string = IMAGE_NAME): Ghcr {
  async function call(
    method: string,
    path: string,
    init: { headers: Record<string, string>; body?: Uint8Array },
    allow: number[] = [],
  ): Promise<{ status: number; bytes: Uint8Array; headers: Headers }> {
    const what = `GHCR ${method} ${path}`;
    let res: Response;
    try {
      res = await fetchFn(host + path, { method, headers: { 'User-Agent': 'nibfin-e2e', ...init.headers }, body: init.body });
    } catch (error) {
      const cause = (error as { cause?: { code?: unknown } }).cause?.code;
      throw new GhcrError(`${what} got no response${typeof cause === 'string' ? ` (${cause})` : ''}`);
    }
    if (!res.ok && !allow.includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw new GhcrError(`${what} returned ${res.status}`);
    }
    return { status: res.status, bytes: await readCapped(res, what), headers: res.headers };
  }

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function manifest(ref: string, token: string): Promise<Manifest | null> {
    const path = `/v2/${name}/manifests/${ref}`;
    const r = await call('GET', path, { headers: { ...bearer(token), Accept: ACCEPT } }, [404]);
    if (r.status === 404) return null;
    const digest = sha256(r.bytes);
    if (DIGEST.test(ref) && digest !== ref) throw new GhcrError(`GHCR GET ${path}: the manifest's sha256 is ${digest}, not the digest it was fetched by`);
    const reported = r.headers.get('docker-content-digest');
    if (reported !== null && reported !== digest)
      throw new GhcrError(`GHCR GET ${path}: Docker-Content-Digest ${reported} differs from the manifest's sha256 ${digest}`);
    let contentType = (r.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
    if (!contentType) {
      const mediaType = parseJson(r.bytes, `manifest ${ref}`).mediaType;
      contentType = typeof mediaType === 'string' ? mediaType : '';
    }
    return { bytes: r.bytes, contentType, digest };
  }

  async function blob(digest: string, token: string): Promise<Uint8Array> {
    if (!DIGEST.test(digest)) throw new GhcrError('a config blob digest is not sha256:<64 hex>');
    const path = `/v2/${name}/blobs/${digest}`;
    const r = await call('GET', path, { headers: bearer(token) });
    if (sha256(r.bytes) !== digest) throw new GhcrError(`GHCR GET ${path}: the blob's sha256 differs from its digest`);
    return r.bytes;
  }

  async function configLabel(imageDigest: string, token: string): Promise<string> {
    const m = await manifest(imageDigest, token);
    if (!m) throw new GhcrError(`image manifest ${imageDigest} does not exist`);
    const doc = parseJson(m.bytes, `image manifest ${imageDigest}`);
    const config = doc.config;
    if (!isObject(config) || typeof config.digest !== 'string') throw new GhcrError(`image manifest ${imageDigest} has no config`);
    const cfg = parseJson(await blob(config.digest, token), `the config of ${imageDigest}`);
    const labels = isObject(cfg.config) ? cfg.config.Labels : undefined;
    const value = isObject(labels) ? labels[REVISION_LABEL] : undefined;
    if (typeof value !== 'string' || !REVISION.test(value))
      throw new GhcrError(`the config of ${imageDigest} has no ${REVISION_LABEL} label of 40 lowercase hex characters`);
    return value;
  }

  return {
    async token(basic) {
      const scope = `repository:${name}:${basic ? 'pull,push' : 'pull'}`;
      const path = `/token?service=ghcr.io&scope=${encodeURIComponent(scope)}`;
      const headers: Record<string, string> = basic
        ? { Authorization: `Basic ${Buffer.from(`${basic.user}:${basic.password}`).toString('base64')}` }
        : {};
      const r = await call('GET', path, { headers });
      const doc = parseJson(r.bytes, 'the GHCR token response');
      const token = typeof doc.token === 'string' && doc.token ? doc.token : doc.access_token;
      if (typeof token !== 'string' || !token) throw new GhcrError('the GHCR token response holds no token');
      return token;
    },
    manifest,
    async putManifest(tag, bytes, contentType, token) {
      const path = `/v2/${name}/manifests/${tag}`;
      const r = await call('PUT', path, { headers: { ...bearer(token), 'Content-Type': contentType }, body: bytes }, [201]);
      if (r.status !== 201) throw new GhcrError(`GHCR PUT ${path} returned ${r.status}`);
      return r.headers.get('docker-content-digest') ?? '';
    },
    async imageRevision(digest, token) {
      const top = await manifest(digest, token);
      if (!top) throw new GhcrError(`image ${digest} does not exist on GHCR`);
      const doc = parseJson(top.bytes, `image ${digest}`);
      let images: string[];
      if (Array.isArray(doc.manifests)) {
        images = [];
        for (const entry of doc.manifests) {
          if (!isObject(entry)) throw new GhcrError(`index ${digest} has a malformed entry`);
          const platform = entry.platform;
          if (isObject(platform) && platform.os === 'unknown') continue; // attestation manifests
          if (typeof entry.digest !== 'string' || !DIGEST.test(entry.digest))
            throw new GhcrError(`index ${digest} has an entry without a sha256 digest`);
          images.push(entry.digest);
        }
        if (!images.length) throw new GhcrError(`index ${digest} lists no platform image`);
      } else if (isObject(doc.config)) images = [];
      else throw new GhcrError(`${digest} is neither an index nor an image manifest`);
      const revisions = new Set<string>();
      if (!images.length) {
        const config = (doc.config as Record<string, unknown>).digest;
        if (typeof config !== 'string') throw new GhcrError(`image manifest ${digest} has no config`);
        const cfg = parseJson(await blob(config, token), `the config of ${digest}`);
        const labels = isObject(cfg.config) ? cfg.config.Labels : undefined;
        const value = isObject(labels) ? labels[REVISION_LABEL] : undefined;
        if (typeof value !== 'string' || !REVISION.test(value))
          throw new GhcrError(`the config of ${digest} has no ${REVISION_LABEL} label of 40 lowercase hex characters`);
        revisions.add(value);
      } else for (const image of images) revisions.add(await configLabel(image, token));
      if (revisions.size !== 1)
        throw new GhcrError(`the platform images of ${digest} carry different ${REVISION_LABEL} labels: ${[...revisions].join(', ')}`);
      return [...revisions][0] as string;
    },
  };
}
