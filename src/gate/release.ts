import { E2E_REPO, GHCR_USER, GH_NIBFIN_SLUG, IMAGE_NAME, NIBFIN_CORE_SLUG, VERSION_PATTERN } from '../host/config.ts';
import { GitHubError } from '../host/github.ts';
import type { GitHub } from '../host/github.ts';
import { LEG_PLATFORMS, parsePlan } from '../plan-file.ts';
import type { LegPlatform } from '../plan-file.ts';
import { decisionTable } from './decisions.ts';
import type { Decision } from './decisions.ts';
import type { Ghcr } from './ghcr.ts';
import { readArtifact } from './interrupted.ts';
import { validateResult } from './report.ts';
import type { Registry } from './report.ts';

/**
 * The release flow (Proposal R8.33–R8.37). `checkRelease` reads a full run back from GitHub and
 * checks every condition without writing anything; `publish` then writes, in a fixed order, the
 * gh-nibfin tag and Release, the nibfin-core tag and Release and the GHCR version tag, and reads
 * everything back. Everything read from the run, its artifacts and the registry is untrusted.
 */

/** A check or a step that stops the release; `written` names what was already written. */
export class ReleaseError extends Error {
  readonly decisions: Decision[];
  readonly written: string[];
  constructor(message: string, decisions: Decision[] = [], written: string[] = []) {
    super(message);
    this.decisions = decisions;
    this.written = written;
  }
}

export interface ReleaseEvidence {
  run: string;
  runUrl: string;
  ghNibfinCommit: string;
  imageDigest: string;
}

export interface Checked {
  evidence: ReleaseEvidence & { version: string; nibfinCoreCommit: string };
  decisions: Decision[];
}

const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Artifact {
  id?: number;
  name?: string;
  expired?: boolean;
}

/**
 * What the run itself proves (R8.33): a manual, successful `e2e.yml` run on `main` whose plan
 * selected every rule with real AI and whose every leg passed its gate on one commit and one digest.
 */
export async function readEvidence(gh: GitHub, runId: string, registry: Registry): Promise<{ evidence: ReleaseEvidence; decisions: Decision[] }> {
  const decisions: Decision[] = [];
  const ok = (subject: string, reason: string) => decisions.push({ subject, decision: 'ok', reason });
  const stop = (reason: string): never => {
    decisions.push({ subject: 'evidence', decision: 'failed', reason });
    throw new ReleaseError(reason, decisions);
  };
  const runUrl = `https://github.com/${E2E_REPO}/actions/runs/${runId}`;
  let run: unknown;
  try {
    run = (await gh.rest('GET', `/repos/${E2E_REPO}/actions/runs/${runId}`)).data;
  } catch (error) {
    return stop(`cannot read run ${runId}: ${message(error)}`);
  }
  if (!isObject(run)) return stop(`run ${runId} is not a run object`);
  if (String(run.id) !== runId) stop(`run ${runId}: GitHub returned run ${String(run.id)}`);
  if (run.event !== 'workflow_dispatch') stop(`run ${runId} was not started by hand (event ${JSON.stringify(run.event)})`);
  if (run.path !== '.github/workflows/e2e.yml') stop(`run ${runId} is not a run of e2e.yml (path ${JSON.stringify(run.path)})`);
  if (run.head_branch !== 'main') stop(`run ${runId} did not run on main (branch ${JSON.stringify(run.head_branch)})`);
  if (run.status !== 'completed' || run.conclusion !== 'success')
    stop(`run ${runId} is not successful (status ${JSON.stringify(run.status)}, conclusion ${JSON.stringify(run.conclusion)})`);
  ok('run', `${runUrl} is a successful manual run of e2e.yml on main`);

  let artifacts: Artifact[];
  try {
    artifacts = await gh.list<Artifact>(`/repos/${E2E_REPO}/actions/runs/${runId}/artifacts`, 'artifacts');
  } catch (error) {
    return stop(`cannot list the artifacts of run ${runId}: ${message(error)}`);
  }
  const plans = artifacts.filter((a) => a.name === 'plan');
  const results = artifacts.filter((a) => typeof a.name === 'string' && a.name.startsWith('result-'));
  const expired = [...plans, ...results].find((a) => a.expired === true);
  if (expired) stop(`artifact ${expired.name} of run ${runId} has expired; start a new full run`);
  if (plans.length !== 1) stop(`run ${runId} has ${plans.length} plan artifacts, not exactly one`);

  const read = async (artifact: Artifact, file: string): Promise<string> => {
    try {
      return await readArtifact(gh, artifact, file);
    } catch (error) {
      return stop(message(error));
    }
  };
  let planRaw: unknown;
  try {
    planRaw = JSON.parse(await read(plans[0] as Artifact, 'plan.json'));
  } catch (error) {
    return stop(`the plan of run ${runId} is not JSON: ${message(error)}`);
  }
  const plan = parsePlan(planRaw);
  if ('error' in plan) stop(`the plan of run ${runId} is invalid: ${plan.error}`);
  else if (!plan.selection.all) stop(`run ${runId} selected rules or sections, not every rule`);
  else if (!plan.realAi) stop(`run ${runId} did not use real AI`);
  ok('plan', 'selects every rule, with real AI');

  const legs = new Map<LegPlatform, { commit: string; digest: string }>();
  for (const artifact of results) {
    const name = String(artifact.name);
    const text = await read(artifact, 'result.json');
    const usable = validateResult(name, text, registry);
    if ('error' in usable) return stop(`${name} is invalid: ${usable.error}`);
    const platform = usable.platform as LegPlatform;
    if (!(LEG_PLATFORMS as readonly string[]).includes(platform)) return stop(`${name} is for ${platform}, where no leg runs`);
    if (legs.has(platform)) return stop(`run ${runId} has more than one result for ${platform}`);
    const raw = JSON.parse(text) as Record<string, unknown>;
    const meta = isObject(raw.meta) ? raw.meta : {};
    const selection = isObject(meta.selection) ? meta.selection : {};
    if (meta.mode !== 'all' || selection.all !== true) return stop(`${name} is not a full run (mode ${JSON.stringify(meta.mode)})`);
    if (meta.realAi !== true) return stop(`${name} did not use real AI`);
    if (raw.interrupted !== undefined) return stop(`${name} is an interrupted result`);
    const gate = raw.gate;
    if (!isObject(gate) || gate.passed !== true) {
      const reasons = isObject(gate) && Array.isArray(gate.reasons) ? ` (${gate.reasons.slice(0, 3).join('; ')})` : '';
      return stop(`${name} did not pass the release check${reasons.slice(0, 600)}`);
    }
    if (typeof meta.ghNibfinCommit !== 'string' || !COMMIT.test(meta.ghNibfinCommit))
      return stop(`${name} records no 40-hex gh-nibfin commit`);
    if (typeof meta.imageDigest !== 'string' || !DIGEST.test(meta.imageDigest))
      return stop(`${name} records no sha256 image digest`);
    legs.set(platform, { commit: meta.ghNibfinCommit, digest: meta.imageDigest });
  }
  for (const platform of LEG_PLATFORMS) if (!legs.has(platform)) stop(`run ${runId} has no result for the ${platform} leg`);
  const [first] = [...legs.values()] as [{ commit: string; digest: string }];
  for (const [platform, leg] of legs) {
    if (leg.commit !== first.commit)
      stop(`the legs verified different gh-nibfin commits: ${platform} ${leg.commit} and ${first.commit}`);
    if (leg.digest !== first.digest) stop(`the legs verified different images: ${platform} ${leg.digest} and ${first.digest}`);
  }
  ok('legs', `every leg passed its release check on gh-nibfin ${first.commit} and image ${first.digest}`);
  return { evidence: { run: runId, runUrl, ghNibfinCommit: first.commit, imageDigest: first.digest }, decisions };
}

const absent = async (gh: GitHub, path: string): Promise<boolean> => (await gh.rest('GET', path, undefined, [404])).status === 404;

/** Fails when `repo` already has the version as a tag or as a Release (a draft included when the token can see drafts). */
async function requireNoVersion(gh: GitHub, repo: string, version: string, decisions: Decision[], seesDrafts: boolean): Promise<void> {
  const fail = (reason: string): never => {
    decisions.push({ subject: repo, decision: 'failed', reason });
    throw new ReleaseError(reason, decisions);
  };
  if (!(await absent(gh, `/repos/${repo}/git/ref/tags/${version}`))) fail(`${repo} already has the tag ${version}`);
  const releases = await gh.list<{ tag_name?: unknown; name?: unknown }>(`/repos/${repo}/releases`);
  if (releases.some((r) => r.tag_name === version || r.name === version)) fail(`${repo} already has a Release ${version}`);
  decisions.push({ subject: repo, decision: 'ok', reason: seesDrafts ? `no tag or Release ${version}` : `no tag or published Release ${version}; draft Releases are checked only by release` });
}

async function requireCommit(gh: GitHub, repo: string, sha: string, decisions: Decision[]): Promise<void> {
  if (await absent(gh, `/repos/${repo}/commits/${sha}`)) {
    decisions.push({ subject: repo, decision: 'failed', reason: `commit ${sha} does not exist` });
    throw new ReleaseError(`commit ${sha} does not exist in ${repo}`, decisions);
  }
  decisions.push({ subject: repo, decision: 'ok', reason: `commit ${sha} exists` });
}

export interface CheckInput {
  /** Reads the run in nibfin-e2e. */
  e2e: GitHub;
  /** Reads gh-nibfin and nibfin-core; for `release` it can see draft Releases. */
  repos: GitHub;
  ghcr: Ghcr;
  /** Whether `repos` can list draft Releases (the release App's token can; the read token cannot). */
  seesDrafts: boolean;
  registry: Registry;
  run: string;
  version: string;
}

/** Every R8.33 and R8.37 check, read only. Throws `ReleaseError` naming the first one that fails. */
export async function checkRelease(input: CheckInput): Promise<Checked> {
  const { run, version } = input;
  if (!VERSION_PATTERN.test(version)) throw new ReleaseError(`${JSON.stringify(version)} is not a version of the form vX.Y.Z`);
  const { evidence, decisions } = await readEvidence(input.e2e, run, input.registry);
  decisions.push({ subject: 'version', decision: 'ok', reason: `${version} has the form vX.Y.Z` });
  const guard = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      decisions.push({ subject: what, decision: 'failed', reason: message(error) });
      throw new ReleaseError(`${what}: ${message(error)}`, decisions);
    }
  };
  await guard(GH_NIBFIN_SLUG, () => requireNoVersion(input.repos, GH_NIBFIN_SLUG, version, decisions, input.seesDrafts));
  await guard(NIBFIN_CORE_SLUG, () => requireNoVersion(input.repos, NIBFIN_CORE_SLUG, version, decisions, input.seesDrafts));
  await guard(GH_NIBFIN_SLUG, () => requireCommit(input.repos, GH_NIBFIN_SLUG, evidence.ghNibfinCommit, decisions));
  const pull = await guard('ghcr', () => input.ghcr.token());
  const nibfinCoreCommit = await guard(`image ${evidence.imageDigest}`, () => input.ghcr.imageRevision(evidence.imageDigest, pull));
  decisions.push({ subject: 'image', decision: 'ok', reason: `built from nibfin-core ${nibfinCoreCommit}` });
  await guard(NIBFIN_CORE_SLUG, () => requireCommit(input.repos, NIBFIN_CORE_SLUG, nibfinCoreCommit, decisions));
  await guard('ghcr', async () => {
    if ((await input.ghcr.manifest(version, pull)) !== null) throw new Error(`GHCR already has the tag ${version}`);
    decisions.push({ subject: 'ghcr', decision: 'ok', reason: `no tag ${version}` });
  });
  return { evidence: { ...evidence, version, nibfinCoreCommit }, decisions };
}

export interface AssetFile {
  name: string;
  bytes: Uint8Array;
}

/** The executables to upload: only files whose names are gh-nibfin's release build output for this version. */
export function validateAssets(
  entries: { name: string; file: boolean }[] | string,
  version: string,
  read: (name: string) => Uint8Array,
): AssetFile[] {
  if (typeof entries === 'string') throw new ReleaseError(`cannot read the assets directory: ${entries}`);
  if (!entries.length) throw new ReleaseError('the assets directory is empty');
  const pattern = new RegExp(`^gh-nibfin_${version.replaceAll('.', '\\.')}_[A-Za-z0-9._-]+$`);
  return entries.map((entry) => {
    if (!entry.file) throw new ReleaseError(`asset ${JSON.stringify(entry.name)} is not a regular file`);
    if (!pattern.test(entry.name)) throw new ReleaseError(`asset ${JSON.stringify(entry.name)} is not named gh-nibfin_${version}_<platform>`);
    const bytes = read(entry.name);
    if (!bytes.length) throw new ReleaseError(`asset ${entry.name} is empty`);
    return { name: entry.name, bytes };
  });
}

export interface PublishInput extends CheckInput {
  checked: Checked;
  assets: AssetFile[];
  /** Pushes the GHCR tag: the Owner's classic token. */
  ghcrPassword: string;
  /** The release App's installation token, for the asset upload (`repos` carries it for everything else). */
  releaseToken: string;
  fetch: typeof fetch;
}

const UPLOADS_ORIGIN = 'https://uploads.github.com';

async function upload(fetchFn: typeof fetch, token: string, template: unknown, repo: string, id: number, asset: AssetFile): Promise<void> {
  if (typeof template !== 'string') throw new Error('the draft Release has no upload_url');
  const base = template.replace(/\{[^}]*\}$/, '');
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error('the draft Release has an invalid upload_url');
  }
  if (url.origin !== UPLOADS_ORIGIN || url.pathname !== `/repos/${repo}/releases/${id}/assets`)
    throw new Error('the draft Release has an unexpected upload_url');
  url.search = `?name=${encodeURIComponent(asset.name)}`;
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/octet-stream',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'nibfin-e2e',
      },
      body: asset.bytes,
    });
  } catch {
    throw new Error(`upload of ${asset.name} got no response; its outcome is unknown`);
  }
  await res.body?.cancel().catch(() => {});
  if (res.status !== 201) throw new Error(`upload of ${asset.name} returned ${res.status}`);
}

export interface Published {
  evidence: Checked['evidence'];
  written: string[];
  decisions: Decision[];
}

/** Writes in a fixed order and stops at the first failure, which names everything already written. */
export async function publish(input: PublishInput): Promise<Published> {
  const { checked, repos, version, assets } = input;
  const { evidence } = checked;
  const decisions = [...checked.decisions];
  const written: string[] = [];
  const digestRef = `ghcr.io/${IMAGE_NAME}@${evidence.imageDigest}`;
  const coreUrl = `https://github.com/${NIBFIN_CORE_SLUG}/releases/tag/${version}`;
  const ghUrl = `https://github.com/${GH_NIBFIN_SLUG}/releases/tag/${version}`;
  const step = async <T>(name: string, work: () => Promise<T>, record: (value: T) => string, intent = name): Promise<T> => {
    let value: T;
    try {
      value = await work();
    } catch (error) {
      decisions.push({ subject: name, decision: 'failed', reason: message(error) });
      // A GitHub answer below 500 means the call did nothing; a server error or any other failure may follow a write that landed.
      const maybe = error instanceof GitHubError && error.status < 500 ? [] : [`possibly written, outcome unknown: ${intent}`];
      throw new ReleaseError(`${name} failed: ${message(error)}`, decisions, [...written, ...maybe]);
    }
    written.push(record(value));
    decisions.push({ subject: name, decision: 'written', reason: written[written.length - 1] as string });
    return value;
  };
  const tagRef = (repo: string, sha: string) =>
    repos.rest('POST', `/repos/${repo}/git/refs`, { ref: `refs/tags/${version}`, sha });

  await step(`W1 ${GH_NIBFIN_SLUG} tag`, () => tagRef(GH_NIBFIN_SLUG, evidence.ghNibfinCommit), () => `${GH_NIBFIN_SLUG} tag ${version} on ${evidence.ghNibfinCommit}`);
  const draft = await step(
    `W2 ${GH_NIBFIN_SLUG} draft Release`,
    async () => {
      const body =
        `Release ${version}, verified by the full run ${evidence.runUrl}.\n\n` +
        `- Image: \`${digestRef}\`\n- nibfin-core commit: ${evidence.nibfinCoreCommit}\n- gh-nibfin commit: ${evidence.ghNibfinCommit}\n`;
      const { data } = await repos.rest<{ id?: unknown; html_url?: unknown; upload_url?: unknown }>('POST', `/repos/${GH_NIBFIN_SLUG}/releases`, {
        tag_name: version,
        name: version,
        body,
        draft: true,
        prerelease: false,
      });
      if (!isObject(data) || typeof data.id !== 'number') throw new Error('GitHub returned no Release id');
      return { id: data.id, url: typeof data.html_url === 'string' ? data.html_url : ghUrl, upload: data.upload_url };
    },
    (d) => `${GH_NIBFIN_SLUG} draft Release ${d.id} (${d.url})`,
    `${GH_NIBFIN_SLUG} draft Release ${version}`,
  );
  for (const asset of assets)
    await step(`W3 asset ${asset.name}`, () => upload(input.fetch, input.releaseToken, draft.upload, GH_NIBFIN_SLUG, draft.id, asset), () => `asset ${asset.name} (${asset.bytes.length} bytes) on draft Release ${draft.id}`);
  await step(`W4 ${NIBFIN_CORE_SLUG} tag`, () => tagRef(NIBFIN_CORE_SLUG, evidence.nibfinCoreCommit), () => `${NIBFIN_CORE_SLUG} tag ${version} on ${evidence.nibfinCoreCommit}`);
  await step(
    `W5 ${NIBFIN_CORE_SLUG} Release`,
    () =>
      repos.rest('POST', `/repos/${NIBFIN_CORE_SLUG}/releases`, {
        tag_name: version,
        name: version,
        body: `Release ${version}.\n\n- Image: \`${digestRef}\`\n- gh-nibfin Release: ${ghUrl}\n`,
        draft: false,
        prerelease: false,
      }),
    () => `${NIBFIN_CORE_SLUG} Release ${version} (${coreUrl})`,
  );
  await step(
    `W6 GHCR tag`,
    async () => {
      const token = await input.ghcr.token({ user: GHCR_USER, password: input.ghcrPassword });
      if ((await input.ghcr.manifest(version, token)) !== null) throw new GitHubError('GET', `ghcr ${version}`, 409, `GHCR already has the tag ${version}`);
      const index = await input.ghcr.manifest(evidence.imageDigest, token);
      if (!index) throw new Error(`image ${evidence.imageDigest} no longer exists`);
      const reported = await input.ghcr.putManifest(version, index.bytes, index.contentType, token);
      if (reported !== evidence.imageDigest) throw new Error(`the registry reports ${JSON.stringify(reported)} for the tag, not ${evidence.imageDigest}`);
    },
    () => `ghcr.io/${IMAGE_NAME}:${version} -> ${evidence.imageDigest}`,
    `ghcr.io/${IMAGE_NAME}:${version}`,
  );
  await step(
    `W7 publish the ${GH_NIBFIN_SLUG} Release`,
    () => repos.rest('PATCH', `/repos/${GH_NIBFIN_SLUG}/releases/${draft.id}`, { draft: false }),
    () => `${GH_NIBFIN_SLUG} Release ${version} published (${ghUrl})`,
  );

  const mismatches: string[] = [];
  try {
    for (const [repo, sha] of [
      [GH_NIBFIN_SLUG, evidence.ghNibfinCommit],
      [NIBFIN_CORE_SLUG, evidence.nibfinCoreCommit],
    ] as const) {
      const ref = (await repos.rest<{ object?: { sha?: unknown; type?: unknown } }>('GET', `/repos/${repo}/git/ref/tags/${version}`)).data;
      if (ref?.object?.sha !== sha || ref.object.type !== 'commit') mismatches.push(`${repo} tag ${version} does not point at commit ${sha}`);
      const rel = (await repos.rest<{ draft?: unknown; tag_name?: unknown; assets?: unknown }>('GET', `/repos/${repo}/releases/tags/${version}`)).data;
      if (rel?.draft !== false || rel.tag_name !== version) mismatches.push(`${repo} Release ${version} is not published on that tag`);
      if (repo === GH_NIBFIN_SLUG) {
        const have = (Array.isArray(rel?.assets) ? rel.assets : []).map((a) =>
          isObject(a) && a.state === 'uploaded' ? `${String(a.name)}:${String(a.size)}` : `${String(isObject(a) ? a.name : a)}:not uploaded`,
        );
        const want = assets.map((a) => `${a.name}:${a.bytes.length}`);
        if ([...have].sort().join('\n') !== [...want].sort().join('\n'))
          mismatches.push(`the ${repo} assets are [${have.join(', ')}], not [${want.join(', ')}]`);
      }
    }
    const pull = await input.ghcr.token();
    const tagged = await input.ghcr.manifest(version, pull);
    if (tagged?.digest !== evidence.imageDigest) mismatches.push(`GHCR ${version} resolves to ${tagged?.digest ?? 'nothing'}, not ${evidence.imageDigest}`);
  } catch (error) {
    mismatches.push(`read-back failed: ${message(error)}`);
  }
  if (mismatches.length) {
    for (const m of mismatches) decisions.push({ subject: 'read-back', decision: 'failed', reason: m });
    throw new ReleaseError(`read-back does not match: ${mismatches.join('; ')}`, decisions, written);
  }
  decisions.push({ subject: 'read-back', decision: 'ok', reason: 'both tags, both Releases, the assets and the GHCR tag match' });
  return { evidence, written, decisions };
}

/** A Markdown summary for `$GITHUB_STEP_SUMMARY`. */
export function releaseSummary(title: string, doc: { decisions: Decision[]; written?: string[]; error?: string }): string {
  const lines = [decisionTable(title, doc.decisions)];
  if (doc.error) lines.push(`**Stopped:** ${doc.error}`, '');
  if (doc.written?.length) lines.push('Written:', ...doc.written.map((w) => `- ${w}`), '');
  return lines.join('\n');
}

/** Replaces every secret value in `text`, so no token can reach an output. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('***');
  return out;
}
