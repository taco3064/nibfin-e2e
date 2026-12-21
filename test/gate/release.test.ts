import { createHash } from 'node:crypto';
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/gate/cli.ts';
import type { GateDeps } from '../../src/gate/cli.ts';
import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { Env } from '../../src/host/exec.ts';
import { map, scenarios } from '../fixtures.ts';
import { zipOf } from './zipfile.ts';

const E2E = 'taco3064/nibfin-e2e';
const GH = 'taco3064/gh-nibfin';
const CORE = 'taco3064/nibfin-core';
const COMMIT = 'a'.repeat(40);
const CORE_COMMIT = 'b'.repeat(40);
const sha = (b: Uint8Array | string) => 'sha256:' + createHash('sha256').update(b).digest('hex');
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

const env: Env = {
  NIBFIN_GITHUB_TOKEN: 'owner-secret',
  RELEASE_GITHUB_TOKEN: 'app-secret',
  RELEASE_GHCR_TOKEN: 'ghcr-secret',
};

interface Setup {
  run?: Record<string, unknown>;
  plan?: unknown;
  /** Per platform: overrides merged into the result's meta, or `null` to drop that leg. */
  legs?: Partial<Record<'windows' | 'linux', Record<string, unknown> | null>>;
  gate?: Record<'windows' | 'linux', unknown>;
  expired?: boolean;
  label?: string | null;
  label2?: string;
  tags?: string[];
  releases?: Record<string, { tag_name: string; name: string }[]>;
  ghcrTags?: string[];
}

/** An in-memory nibfin-e2e, gh-nibfin and nibfin-core, plus a registry, behind the `GitHub` interface and `fetch`. */
class World implements GitHub {
  log: string[] = [];
  writes: string[] = [];
  tokens: string[] = [];
  refs = new Map<string, string>();
  releases = new Map<string, { id: number; tag_name: string; name: string; draft: boolean; assets: { name: string; size: number; state: string }[] }[]>();
  ghcrTags = new Map<string, string>();
  fail = new Set<string>();
  readBackTag: string | undefined;
  digest: string;
  indexBytes: Uint8Array;
  blobs = new Map<string, Uint8Array>();
  manifests = new Map<string, Uint8Array>();
  private artifacts: { id: number; name: string; expired: boolean; bytes: Uint8Array }[] = [];
  private run: Record<string, unknown>;

  constructor(s: Setup = {}) {
    const mk = (revision: string | null) => {
      const cfg = enc({ config: { Labels: revision === null ? {} : { 'org.opencontainers.image.revision': revision } } });
      this.blobs.set(sha(cfg), cfg);
      const image = enc({ schemaVersion: 2, config: { digest: sha(cfg) } });
      this.manifests.set(sha(image), image);
      return sha(image);
    };
    const amd = mk(s.label === undefined ? CORE_COMMIT : s.label);
    const arm = mk(s.label2 ?? (s.label === undefined ? CORE_COMMIT : (s.label ?? CORE_COMMIT)));
    const attestation = enc({ schemaVersion: 2, config: { digest: sha('x') } });
    this.manifests.set(sha(attestation), attestation);
    this.indexBytes = enc({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        { digest: amd, platform: { os: 'linux', architecture: 'amd64' } },
        { digest: arm, platform: { os: 'linux', architecture: 'arm64' } },
        { digest: sha(attestation), platform: { os: 'unknown', architecture: 'unknown' } },
      ],
    });
    this.digest = sha(this.indexBytes);
    this.manifests.set(this.digest, this.indexBytes);
    for (const t of s.ghcrTags ?? []) this.ghcrTags.set(t, this.digest);
    for (const t of s.tags ?? []) this.refs.set(t, COMMIT);
    for (const [repo, list] of Object.entries(s.releases ?? {}))
      this.releases.set(repo, list.map((r, i) => ({ id: 90 + i, ...r, draft: true, assets: [] })));
    this.run = {
      id: 42,
      event: 'workflow_dispatch',
      path: '.github/workflows/e2e.yml',
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
      ...s.run,
    };
    const plan = s.plan ?? { selection: { all: true }, waiting: [], realAi: true };
    this.artifacts.push({ id: 1, name: 'plan', expired: s.expired === true, bytes: zipOf([{ name: 'plan.json', data: JSON.stringify(plan) }]) });
    let id = 2;
    for (const platform of ['windows', 'linux'] as const) {
      const over = s.legs?.[platform];
      if (over === null) continue;
      const result = {
        meta: { platform, runner: null, realAi: true, mode: 'all', selection: { all: true }, ghNibfinCommit: COMMIT, imageDigest: this.digest, ...over },
        provisioning: [],
        scenarios: [],
        teardown: [],
        gate: s.gate?.[platform] ?? { passed: true, reasons: [] },
      };
      this.artifacts.push({ id: id++, name: `result-${platform}`, expired: false, bytes: zipOf([{ name: 'result.json', data: JSON.stringify(result) }]) });
    }
  }

  private notFound = (m: string, p: string) => new GitHubError(m, p, 404, 'Not Found');

  async rest<T>(method: string, path: string, body?: unknown, allow: number[] = []): Promise<{ status: number; data: T }> {
    const key = `${method} ${path}`;
    this.log.push(key);
    if (method !== 'GET') this.writes.push(key);
    for (const f of this.fail) if (key.includes(f)) throw new GitHubError(method, path, 500, 'boom');
    const out = (data: unknown) => ({ status: 200, data: data as T });
    const miss = () => {
      if (allow.includes(404)) return { status: 404, data: undefined as T };
      throw this.notFound(method, path);
    };
    let m = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)$/.exec(path);
    if (m && method === 'GET') return m[2] === '42' ? out(this.run) : miss();
    m = /^\/repos\/([^/]+\/[^/]+)\/git\/ref\/tags\/(.+)$/.exec(path);
    if (m && method === 'GET') {
      const sha = this.refs.get(`${m[1]}#${m[2]}`);
      return sha ? out({ object: { sha: this.readBackTag === m[1] ? 'f'.repeat(40) : sha, type: 'commit' } }) : miss();
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/commits\/([0-9a-f]+)$/.exec(path);
    if (m && method === 'GET') return m[2] === COMMIT || m[2] === CORE_COMMIT ? out({ sha: m[2] }) : miss();
    m = /^\/repos\/([^/]+\/[^/]+)\/git\/refs$/.exec(path);
    if (m && method === 'POST') {
      const b = body as { ref: string; sha: string };
      const k = `${m[1]}#${b.ref.replace('refs/tags/', '')}`;
      if (this.refs.has(k)) throw new GitHubError(method, path, 422, 'Reference already exists');
      this.refs.set(k, b.sha);
      return out({});
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/releases$/.exec(path);
    if (m && method === 'POST') {
      const b = body as { tag_name: string; name: string; draft: boolean };
      const list = this.releases.get(m[1] as string) ?? [];
      const rel = { id: 11 + list.length, tag_name: b.tag_name, name: b.name, draft: b.draft, assets: [] };
      this.releases.set(m[1] as string, [...list, rel]);
      return out({ id: rel.id, html_url: `https://github.com/${m[1]}/releases/${rel.id}`, upload_url: `https://uploads.github.com/repos/${m[1]}/releases/${rel.id}/assets{?name,label}` });
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/releases\/(\d+)$/.exec(path);
    if (m && method === 'PATCH') {
      const rel = (this.releases.get(m[1] as string) ?? []).find((r) => r.id === Number(m?.[2]));
      if (!rel) return miss();
      rel.draft = (body as { draft: boolean }).draft;
      return out({});
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/releases\/tags\/(.+)$/.exec(path);
    if (m && method === 'GET') {
      const rel = (this.releases.get(m[1] as string) ?? []).find((r) => r.tag_name === m?.[2] && !r.draft);
      return rel ? out(rel) : miss();
    }
    throw this.notFound(method, path);
  }

  async list<T>(path: string, key?: string): Promise<T[]> {
    this.log.push(`GET ${path}`);
    let m = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/42\/artifacts$/.exec(path);
    if (m && key === 'artifacts') return this.artifacts.map((a) => ({ id: a.id, name: a.name, expired: a.expired })) as T[];
    m = /^\/repos\/([^/]+\/[^/]+)\/releases$/.exec(path);
    if (m) return (this.releases.get(m[1] as string) ?? []) as T[];
    throw this.notFound('GET', path);
  }

  async listByLink<T>(): Promise<T[]> {
    throw new Error('unused');
  }

  async graphql<T>(): Promise<T> {
    throw new Error('unused');
  }

  async download(): Promise<{ status: number; text: string }> {
    throw new Error('unused');
  }

  async downloadBytes(path: string) {
    const id = Number(/\/artifacts\/(\d+)\/zip$/.exec(path)?.[1]);
    const a = this.artifacts.find((x) => x.id === id);
    if (!a) throw this.notFound('GET', path);
    return { status: 200, bytes: a.bytes };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const key = `${method} ${url.origin}${url.pathname}`;
    this.log.push(key);
    if (method !== 'GET') this.writes.push(key);
    for (const f of this.fail) if (key.includes(f)) return new Response('no', { status: 500 });
    if (url.pathname === '/token') {
      const basic = headers.get('authorization');
      this.tokens.push(basic ?? 'anonymous');
      return Response.json({ token: basic ? 'push-bearer' : 'pull-bearer' });
    }
    const m = /^\/v2\/taco3064\/nibfin\/(manifests|blobs)\/(.+)$/.exec(url.pathname);
    if (m) {
      if (method === 'PUT') {
        if (headers.get('authorization') !== 'Bearer push-bearer') return new Response('', { status: 401 });
        const bytes = new Uint8Array(init?.body as Uint8Array);
        this.ghcrTags.set(m[2] as string, sha(bytes));
        return new Response('', { status: 201, headers: { 'Docker-Content-Digest': sha(bytes) } });
      }
      const ref = m[2] as string;
      const bytes = m[1] === 'blobs' ? this.blobs.get(ref) : this.manifests.get(ref.startsWith('sha256:') ? ref : (this.ghcrTags.get(ref) ?? ''));
      if (!bytes) return new Response('', { status: 404 });
      return new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/vnd.oci.image.index.v1+json' } });
    }
    if (url.origin === 'https://uploads.github.com') {
      const mm = /^\/repos\/([^/]+\/[^/]+)\/releases\/(\d+)\/assets$/.exec(url.pathname);
      const rel = (this.releases.get(mm?.[1] ?? '') ?? []).find((r) => r.id === Number(mm?.[2]));
      if (!rel || headers.get('authorization') !== 'Bearer app-secret') return new Response('', { status: 404 });
      rel.assets.push({ name: url.searchParams.get('name') as string, size: (init?.body as Uint8Array).length, state: 'uploaded' });
      return Response.json({}, { status: 201 });
    }
    return new Response('', { status: 404 });
  };
}

const assetsOf = (files: Record<string, string | null>) => ({
  list: () => Object.entries(files).map(([name, content]) => ({ name, file: content !== null })),
  read: (path: string) => new TextEncoder().encode(files[path.split('/').pop() as string] ?? ''),
});
const goodAssets = {
  'gh-nibfin_v1.2.3_linux-amd64': 'elf',
  'gh-nibfin_v1.2.3_darwin-arm64': 'macho',
  'gh-nibfin_v1.2.3_windows-amd64.exe': 'pe',
};

async function gate(argv: string[], world: World, opts: { env?: Env; assets?: Record<string, string | null> } = {}) {
  let stdout = '';
  let stderr = '';
  const deps: GateDeps = {
    env: opts.env ?? env,
    github: () => world,
    loadMap: () => ({ entries: map, errors: [] }),
    scenarios,
    steps: [],
    readFile: () => '',
    writeFile: () => {},
    readResults: () => [],
    sources: () => [],
    assets: assetsOf(opts.assets ?? goodAssets),
    fetch: world.fetch,
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  };
  const code = await main(argv, deps);
  for (const secret of Object.values(env)) {
    ok(!stdout.includes(secret as string) && !stderr.includes(secret as string), 'a token reached the output');
  }
  return { code, json: JSON.parse(stdout), stderr };
}

const check = (w: World) => gate(['release-check', '--run', '42', '--version', 'v1.2.3'], w);
const release = (w: World, o: { env?: Env; assets?: Record<string, string | null> } = {}) =>
  gate(['release', '--run', '42', '--version', 'v1.2.3', '--assets', 'out'], w, o);

test('release-check on a qualifying run prints the evidence and writes nothing', async () => {
  const w = new World();
  const r = await check(w);
  equal(r.code, 0);
  deepEqual(r.json.evidence, {
    run: '42',
    runUrl: `https://github.com/${E2E}/actions/runs/42`,
    ghNibfinCommit: COMMIT,
    imageDigest: w.digest,
    version: 'v1.2.3',
    nibfinCoreCommit: CORE_COMMIT,
  });
  deepEqual(w.writes, []);
  match(r.json.summary, /Release check/);
});

test('each unmet condition fails release-check before any write and names the reason', async () => {
  const cases: [string, Setup, RegExp][] = [
    ['schedule', { run: { event: 'schedule' } }, /not started by hand/],
    ['dispatch', { run: { event: 'repository_dispatch' } }, /not started by hand/],
    ['other workflow', { run: { path: '.github/workflows/ci.yml' } }, /not a run of e2e\.yml/],
    ['branch', { run: { head_branch: 'nibfin/issue-1' } }, /did not run on main/],
    ['unfinished', { run: { status: 'in_progress', conclusion: null } }, /not successful/],
    ['failed', { run: { conclusion: 'failure' } }, /not successful/],
    ['plan with rules', { plan: { selection: { all: false, rules: ['R5.13'] }, waiting: [] } }, /selected rules or sections/],
    ['plan without real AI', { plan: { selection: { all: true }, waiting: [] } }, /did not use real AI/],
    ['missing leg', { legs: { linux: null } }, /no result for the linux leg/],
    ['not all mode', { legs: { linux: { mode: 'select' } } }, /not a full run/],
    ['result without real AI', { legs: { linux: { realAi: false } } }, /did not use real AI/],
    ['failed gate', { gate: { windows: { passed: false, reasons: ['coverage is 90%'] }, linux: { passed: true } } }, /did not pass the release check \(coverage is 90%\)/],
    ['no commit', { legs: { linux: { ghNibfinCommit: 'abc' } } }, /no 40-hex gh-nibfin commit/],
    ['no digest', { legs: { linux: { imageDigest: null } } }, /no sha256 image digest/],
    ['different commits', { legs: { linux: { ghNibfinCommit: 'c'.repeat(40) } } }, /different gh-nibfin commits/],
    ['different digests', { legs: { linux: { imageDigest: sha('other') } } }, /different images/],
    ['expired', { expired: true }, /has expired; start a new full run/],
    ['tag in gh-nibfin', { tags: [`${GH}#v1.2.3`] }, /taco3064\/gh-nibfin already has the tag v1\.2\.3/],
    ['tag in core', { tags: [`${CORE}#v1.2.3`] }, /taco3064\/nibfin-core already has the tag/],
    ['draft Release in gh-nibfin', { releases: { [GH]: [{ tag_name: 'v9', name: 'v1.2.3' }] } }, /already has a Release v1\.2\.3/],
    ['Release in core', { releases: { [CORE]: [{ tag_name: 'v1.2.3', name: 'x' }] } }, /already has a Release/],
    ['GHCR tag', { ghcrTags: ['v1.2.3'] }, /GHCR already has the tag v1\.2\.3/],
    ['no label', { label: null }, /no org\.opencontainers\.image\.revision label/],
    ['inconsistent labels', { label2: 'c'.repeat(40) }, /different org\.opencontainers\.image\.revision labels/],
  ];
  for (const [name, setup, expected] of cases) {
    const w = new World(setup);
    const r = await check(w);
    equal(r.code, 1, name);
    match(r.json.error.message, expected, name);
    deepEqual(w.writes, [], name);
  }
});

test('an invalid version, a missing commit and a registry digest mismatch fail without a write', async () => {
  for (const version of ['1.2.3', 'v1.2', 'v1.2.3-rc1', 'v01.2.3.4']) {
    const w = new World();
    const r = await gate(['release-check', '--run', '42', '--version', version], w);
    equal(r.code, 1, version);
    match(r.json.error.message, /not a version of the form vX\.Y\.Z/);
    deepEqual(w.log, [], 'no read happens for an invalid version');
  }
  const gone = new World({ legs: { windows: { ghNibfinCommit: 'd'.repeat(40) }, linux: { ghNibfinCommit: 'd'.repeat(40) } } });
  const r = await check(gone);
  equal(r.code, 1);
  match(r.json.error.message, new RegExp(`commit ${'d'.repeat(40)} does not exist`));
  const w = new World();
  const real = w.fetch;
  w.fetch = async (input, init) => {
    const res = await real(input, init);
    return /\/manifests\/sha256:/.test(String(input)) ? new Response(enc({ tampered: true }), { status: 200 }) : res;
  };
  const m = await check(w);
  equal(m.code, 1);
  match(m.json.error.message, /the manifest's sha256/);
});

test('usage errors exit 2 and read nothing', async () => {
  const cases: [string[], Env, RegExp][] = [
    [['release-check', '--version', 'v1.2.3'], env, /--run needs a run id/],
    [['release-check', '--run', 'x', '--version', 'v1.2.3'], env, /--run needs a run id/],
    [['release-check', '--run', '42'], env, /--version needs/],
    [['release', '--run', '42', '--version', 'v1.2.3'], env, /release needs --assets/],
    [['release', '--run', '42', '--version', 'v1.2.3', '--assets', 'd'], { NIBFIN_GITHUB_TOKEN: 'owner-secret' }, /RELEASE_GITHUB_TOKEN/],
    [['release-check', '--run', '42', '--version', 'v1.2.3', '--assets', 'd'], env, /assets/],
    [['release-check', '--run', '42', '--version', 'v1.2.3'], {}, /NIBFIN_GITHUB_TOKEN/],
  ];
  for (const [argv, e, expected] of cases) {
    const w = new World();
    const r = await gate(argv, w, { env: e });
    equal(r.code, 2, argv.join(' '));
    match(r.json.error.messages.join('\n'), expected);
    deepEqual(w.log, []);
  }
});

test('release writes in order, publishes last and reads everything back', async () => {
  const w = new World();
  const r = await release(w);
  equal(r.code, 0, r.stderr);
  deepEqual(w.writes, [
    `POST /repos/${GH}/git/refs`,
    `POST /repos/${GH}/releases`,
    'POST https://uploads.github.com/repos/taco3064/gh-nibfin/releases/11/assets',
    'POST https://uploads.github.com/repos/taco3064/gh-nibfin/releases/11/assets',
    'POST https://uploads.github.com/repos/taco3064/gh-nibfin/releases/11/assets',
    `POST /repos/${CORE}/git/refs`,
    `POST /repos/${CORE}/releases`,
    'PUT https://ghcr.io/v2/taco3064/nibfin/manifests/v1.2.3',
    `PATCH /repos/${GH}/releases/11`,
  ]);
  equal(w.refs.get(`${GH}#v1.2.3`), COMMIT);
  equal(w.refs.get(`${CORE}#v1.2.3`), CORE_COMMIT);
  equal(w.ghcrTags.get('v1.2.3'), w.digest);
  equal(w.releases.get(GH)?.[0]?.draft, false);
  equal(w.releases.get(CORE)?.[0]?.draft, false);
  equal(r.json.written.length, 9);
  ok(w.tokens.some((t) => t.startsWith('Basic ')));
});

test('a failure at each write stops before the next one and lists what was written', async () => {
  const steps: [string, number, RegExp][] = [
    [`POST /repos/${GH}/git/refs`, 0, /W1/],
    [`POST /repos/${GH}/releases`, 1, /W2/],
    ['uploads.github.com', 2, /W3/],
    [`POST /repos/${CORE}/git/refs`, 5, /W4/],
    [`POST /repos/${CORE}/releases`, 6, /W5/],
    ['PUT https://ghcr.io', 7, /W6/],
    [`PATCH /repos/${GH}/releases/11`, 8, /W7/],
  ];
  const reference = new World();
  await release(reference);
  const all = reference.writes;
  for (const [at, index, expected] of steps) {
    const w = new World();
    w.fail.add(at);
    const r = await release(w);
    equal(r.code, 1, at);
    match(r.json.error.message, expected, at);
    const before = all.slice(0, index);
    deepEqual(w.writes.slice(0, before.length), before, at);
    // Every injected failure is a 500 or a plain error, which may follow a write that landed.
    const ambiguous = true;
    equal(r.json.written.length, index + (ambiguous ? 1 : 0), `${at}: ${r.json.written.join('|')}`);
    equal(r.json.written.some((line: string) => line.startsWith('possibly written')), ambiguous, at);
    ok(w.writes.length <= index + 1, `${at} stopped at once`);
    equal(w.releases.get(GH)?.[0]?.draft ?? true, true, 'the gh-nibfin Release is still a draft');
  }
});

test('a read-back mismatch exits 1 and lists what was written', async () => {
  const w = new World();
  w.readBackTag = CORE;
  const r = await release(w);
  equal(r.code, 1);
  match(r.json.error.message, /read-back does not match.*taco3064\/nibfin-core tag v1\.2\.3 does not point at commit/);
  equal(r.json.written.length, 9);
});

test('release checks again and writes nothing when a tag appeared during the wait', async () => {
  const w = new World({ tags: [`${CORE}#v1.2.3`] });
  const r = await release(w);
  equal(r.code, 1);
  deepEqual(w.writes, []);
});

test("release uploads the workflow's attestation bundle with the executables", async () => {
  const w = new World();
  const r = await release(w, { assets: { ...goodAssets, 'gh-nibfin_v1.2.3_provenance.intoto.jsonl': '{"mediaType":"bundle"}' } });
  equal(r.code, 0, r.stderr);
  equal(w.writes.filter((line) => line.startsWith('POST https://uploads.github.com/')).length, 4);
  ok(r.json.written.some((line: string) => line.includes('gh-nibfin_v1.2.3_provenance.intoto.jsonl')));
});

test('release validates the assets before any write', async () => {
  const cases: [Record<string, string | null>, RegExp][] = [
    [{}, /assets directory is empty/],
    [{ 'gh-nibfin_v1.2.3_linux-amd64': null }, /not a regular file/],
    [{ 'gh-nibfin_v1.2.2_linux-amd64': 'x' }, /is not named gh-nibfin_v1\.2\.3_/],
    [{ 'gh-nibfin_v1x2x3_linux-amd64': 'x' }, /is not named/],
    [{ 'other-file': 'x' }, /is not named/],
    [{ 'gh-nibfin_v1.2.3_linux-amd64': '' }, /is empty/],
  ];
  for (const [files, expected] of cases) {
    const w = new World();
    const r = await release(w, { assets: files });
    equal(r.code, 1);
    match(r.json.error.message, expected);
    deepEqual(w.writes, []);
  }
});

test('tokens stay out of the output when a call fails', async () => {
  const w = new World();
  w.fail.add('PUT https://ghcr.io');
  const r = await release(w);
  equal(r.code, 1);
  ok(!JSON.stringify(r.json).includes('ghcr-secret'));
});

test('a GHCR put that lands with another digest fails and still names the tag as possibly written', async () => {
  const w = new World();
  const real = w.fetch;
  w.fetch = async (input, init) => {
    const res = await real(input, init);
    return (init?.method ?? 'GET') === 'PUT' ? new Response('', { status: 201, headers: { 'Docker-Content-Digest': sha('other') } }) : res;
  };
  const r = await release(w);
  equal(r.code, 1);
  match(r.json.error.message, /W6 GHCR tag failed: the registry reports/);
  ok(r.json.written.includes('possibly written, outcome unknown: ghcr.io/taco3064/nibfin:v1.2.3'));
  equal(w.releases.get(GH)?.[0]?.draft, true);
});

test('release-check says it did not look at draft Releases, release does', async () => {
  const c = await check(new World());
  ok(c.json.decisions.some((d: { reason: string }) => /draft Releases are checked only by release/.test(d.reason)));
  const r = await release(new World());
  ok(!r.json.decisions.some((d: { reason: string }) => /checked only by release/.test(d.reason)));
});

test('a refusal below 500 from GitHub names no possibly written step', async () => {
  const w = new World();
  const real = w.rest.bind(w);
  w.rest = (async (method: string, path: string, ...rest: unknown[]) => {
    if (method === 'POST' && path === `/repos/${CORE}/git/refs`) throw new GitHubError(method, path, 422, 'Reference already exists');
    return (real as (...a: unknown[]) => Promise<unknown>)(method, path, ...rest);
  }) as typeof w.rest;
  const r = await release(w);
  equal(r.code, 1);
  match(r.json.error.message, /W4/);
  ok(!r.json.written.some((line: string) => line.startsWith('possibly written')));
});
