import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GhNibfinOptions, HostContext } from '../../src/types.ts';
import { whoami } from './github.ts';
import { profileSuffix } from './runners.ts';

/*
 * The Nibfin Worker record that `gh nibfin setup` keeps in the caller's own secret gist
 * (Proposal R5.89), and a way to run `gh nibfin` with no Cloudflare credential so a check can
 * tell whether a command tried to sign in to Cloudflare (Proposal R5.36, R5.89, R5.90, R5.92).
 * Everything here only reads: no gist is created, edited or deleted.
 */

/**
 * The description gh-nibfin gives the record gist, mirrored from its `internal/setup/record.go`.
 * If gh-nibfin renames it, `readWorkerGist`'s failure lists the descriptions it saw, so the
 * drift shows instead of passing silently.
 */
export const RECORD_DESCRIPTION = 'Nibfin Worker record (gh nibfin setup; no secrets)';

/** The record's file for one owner (account or organization) id, as gh-nibfin names it. */
export const recordFileName = (ownerId: number) => `nibfin-worker-${ownerId}.json`;

const RECORD_FILE = /^nibfin-worker-\d+\.json$/;

/** The record's keys gh-nibfin documents; any other key is reported as extra. */
const KNOWN_KEYS = new Set([
  'version',
  'owner',
  'owner.login',
  'owner.id',
  'owner.type',
  'workerUrl',
  'app',
  'app.slug',
  'app.id',
  'app.clientId',
]);

export interface WorkerRecord {
  version?: unknown;
  owner?: { login?: string; id?: number; type?: string };
  workerUrl?: string;
  app?: { slug?: string; id?: number; clientId?: string };
  /** Dotted paths of every key outside the documented record, at any depth. */
  extraKeys: string[];
  /** What is wrong with the record, never quoting its values. */
  problems: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Dotted paths of every key in `value` at any depth, with array items as `[i]`. */
function keyPaths(value: unknown, prefix = ''): string[] {
  const out: string[] = [];
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((v, i) => [`[${i}]`, v])
    : isObject(value)
      ? Object.entries(value)
      : [];
  for (const [k, v] of entries) {
    const path = k.startsWith('[') ? `${prefix}${k}` : prefix ? `${prefix}.${k}` : k;
    out.push(path, ...keyPaths(v, path));
  }
  return out;
}

/**
 * Whether `url` is the owner's own Worker as gh-nibfin deploys it:
 * `https://nibfin-<owner id>.<subdomain>.workers.dev`, with no userinfo, port, path, query or fragment.
 * With a test profile, only the Worker of that profile's set, `nibfin-<owner id>-<profile>`
 * (Proposal R8.30).
 */
export function isOwnWorkerUrl(url: string, ownerId: number, profile?: string): boolean {
  const host = /^https:\/\/([^/?#@:\\]+)\/?$/.exec(url)?.[1];
  const name = `nibfin-${ownerId}${profileSuffix(profile)}`;
  return host !== undefined && new RegExp(`^${name}\\.[a-z0-9-]+\\.workers\\.dev$`).test(host);
}

/**
 * Parses one record file against the owner the caller expects. Never throws: every defect is
 * a problem the caller judges. Problems name the field, never its value, and extra keys are
 * listed by path so a caller can judge that nothing else is stored.
 */
export function parseWorkerRecord(
  fileName: string,
  content: string,
  expect: { ownerId: number; ownerType?: string },
): WorkerRecord {
  const problems: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    return { extraKeys: [], problems: [`${fileName} is not valid JSON`] };
  }
  if (!isObject(data)) return { extraKeys: [], problems: [`${fileName} is not a JSON object`] };

  const extraKeys = keyPaths(data).filter((p) => !KNOWN_KEYS.has(p));
  const owner = isObject(data.owner) ? data.owner : undefined;
  const app = isObject(data.app) ? data.app : undefined;

  if (data.version !== 1) problems.push(`${fileName}: version is not 1`);
  if (!owner) problems.push(`${fileName}: owner is missing or not an object`);
  else {
    if (!nonEmpty(owner.login)) problems.push(`${fileName}: owner.login is missing or empty`);
    if (typeof owner.id !== 'number') problems.push(`${fileName}: owner.id is missing or not a number`);
    else if (owner.id !== expect.ownerId) problems.push(`${fileName}: owner.id is not the expected owner ${expect.ownerId}`);
    if (!nonEmpty(owner.type)) problems.push(`${fileName}: owner.type is missing or empty`);
    else if (expect.ownerType !== undefined && owner.type !== expect.ownerType)
      problems.push(`${fileName}: owner.type is not the expected ${expect.ownerType}`);
  }
  if (!nonEmpty(data.workerUrl)) problems.push(`${fileName}: workerUrl is missing or empty`);
  else if (!isOwnWorkerUrl(data.workerUrl, expect.ownerId))
    problems.push(`${fileName}: workerUrl is not https://nibfin-${expect.ownerId}.<subdomain>.workers.dev`);
  if (!app) problems.push(`${fileName}: app is missing or not an object`);
  else {
    if (!nonEmpty(app.clientId)) problems.push(`${fileName}: app.clientId is missing or empty`);
    if (app.slug !== undefined && !nonEmpty(app.slug)) problems.push(`${fileName}: app.slug is empty or not a string`);
    if (app.id !== undefined && typeof app.id !== 'number') problems.push(`${fileName}: app.id is not a number`);
  }
  if (fileName !== recordFileName(expect.ownerId))
    problems.push(`the record file is ${fileName}, not ${recordFileName(expect.ownerId)}`);

  return {
    version: data.version,
    owner: owner && {
      login: typeof owner.login === 'string' ? owner.login : undefined,
      id: typeof owner.id === 'number' ? owner.id : undefined,
      type: typeof owner.type === 'string' ? owner.type : undefined,
    },
    workerUrl: typeof data.workerUrl === 'string' ? data.workerUrl : undefined,
    app: app && {
      ...(typeof app.slug === 'string' ? { slug: app.slug } : {}),
      ...(typeof app.id === 'number' ? { id: app.id } : {}),
      clientId: typeof app.clientId === 'string' ? app.clientId : undefined,
    },
    extraKeys,
    problems,
  };
}

export interface SecretFinding {
  file: string;
  /** A key path or `line <n>`; never the value. */
  where: string;
  kind: 'pem-block' | 'secret-key-name';
}

const PEM = /-----BEGIN [A-Z ]*KEY-----/;
const SECRET_NAME = /private_?key|secret|token|password|pem/i;

/**
 * Content in the gist's files that looks like a private key or secret (Proposal R1.17,
 * R5.89): a PEM key block anywhere, or a JSON key named like one at any depth. A finding
 * says where, never what; files that are not JSON are scanned line by line for PEM blocks.
 */
export function secretFindings(files: Record<string, string>): SecretFinding[] {
  const out: SecretFinding[] = [];
  for (const [file, text] of Object.entries(files)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (data !== null && typeof data === 'object') {
      const walk = (v: unknown, path: string) => {
        if (typeof v === 'string' && PEM.test(v)) out.push({ file, where: path || '(root)', kind: 'pem-block' });
        const entries: [string, unknown][] = Array.isArray(v)
          ? v.map((x, i) => [`[${i}]`, x])
          : isObject(v)
            ? Object.entries(v)
            : [];
        for (const [k, x] of entries) {
          const p = k.startsWith('[') ? `${path}${k}` : path ? `${path}.${k}` : k;
          if (!k.startsWith('[') && SECRET_NAME.test(k)) out.push({ file, where: p, kind: 'secret-key-name' });
          walk(x, p);
        }
      };
      walk(data, '');
      continue;
    }
    text.split(/\r?\n/).forEach((line, i) => {
      if (PEM.test(line)) out.push({ file, where: `line ${i + 1}`, kind: 'pem-block' });
    });
  }
  return out;
}

export interface GistSummary {
  id: string;
  visibility: 'secret' | 'public';
  owner: { login?: string; id?: number };
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkerGist extends GistSummary {
  /** How many gists `GET /gists` listed for the caller. */
  listed: number;
  /** Every listed gist with the record's description, the chosen one included. */
  matching: GistSummary[];
  /** Every file name in the chosen gist. */
  files: string[];
  /** Files that are not a `nibfin-worker-<id>.json` record. */
  extraFiles: string[];
  /** Record files of owners other than the requested one. */
  otherRecords: string[];
  /** Files GitHub returned truncated, so their full content was not judged. */
  truncatedFiles: string[];
  /** The requested owner's record. */
  record: WorkerRecord;
  /** Secret-looking content in any file of the gist. */
  secrets: SecretFinding[];
}

interface GistItem {
  id: string;
  description?: string | null;
  public?: boolean;
  owner?: { login?: string; id?: number } | null;
  created_at?: string;
  updated_at?: string;
}

interface GistDetail extends GistItem {
  files?: Record<string, { filename?: string; content?: string; truncated?: boolean } | null>;
}

const summary = (g: GistItem): GistSummary => ({
  id: g.id,
  visibility: g.public ? 'public' : 'secret',
  owner: { login: g.owner?.login, id: g.owner?.id },
  createdAt: g.created_at,
  updatedAt: g.updated_at,
});

const describe = (g: GistSummary) => `${g.id} (${g.visibility}, owner ${g.owner.login ?? '?'})`;

const SCOPE_HINT =
  'E2E_OWNER_TOKEN may lack the scope gist; giving the token that scope is an Owner maintenance step';

/** Rethrows a refused or failed read naming the call, its status and the next step. */
function refused(call: string, err: unknown): Error {
  if (err instanceof GitHubError && (err.status === 401 || err.status === 403 || err.status === 404))
    return new Error(`worker gist: ${call} returned ${err.status}; ${SCOPE_HINT}`, { cause: err });
  const why = err instanceof Error ? err.message : String(err);
  return new Error(`worker gist: ${call} failed: ${why}`, { cause: err });
}

/**
 * Finds and reads the Nibfin Worker record gist the way gh-nibfin does: the oldest secret gist
 * owned by the caller with the record's description, read through `GET /gists/{id}`. The
 * owner whose record file is read defaults to the caller (type `User`); pass an organization's
 * id and type for `setup --org`. Fails naming what was listed and read (Proposal R1.14);
 * no message carries file content or the token.
 */
export async function readWorkerGist(
  github: GitHub,
  options: { ownerId?: number; ownerType?: string } = {},
): Promise<WorkerGist> {
  const caller = await whoami(github);
  const ownerId = options.ownerId ?? caller.id;
  const ownerType = options.ownerType ?? (options.ownerId === undefined ? 'User' : undefined);

  let items: GistItem[];
  try {
    items = await github.list<GistItem>('/gists');
  } catch (err) {
    throw refused('GET /gists', err);
  }
  const matching = items.filter((g) => g.description === RECORD_DESCRIPTION);
  const candidates = matching
    .filter((g) => g.public === false && g.owner?.id === caller.id)
    .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id));
  const chosen = candidates[0];
  if (!chosen) {
    const descriptions = items
      .slice(0, 20)
      .map((g) => JSON.stringify((g.description ?? '').slice(0, 100)))
      .join(', ');
    const seen = matching.length
      ? `gists with that description: ${matching.map((g) => describe(summary(g))).join(', ')}, none secret and owned by ${caller.login}`
      : `descriptions seen: ${descriptions || 'none'}`;
    throw new Error(
      `worker gist: GET /gists listed ${items.length} gist(s) for ${caller.login} and none is a secret gist ` +
        `owned by ${caller.login} with the description ${JSON.stringify(RECORD_DESCRIPTION)}; ${seen}. ` +
        `Next step: run gh nibfin setup with this account; if it has run, ${SCOPE_HINT}`,
    );
  }

  const call = `GET /gists/${chosen.id}`;
  let detail: GistDetail;
  try {
    detail = (await github.rest<GistDetail>('GET', `/gists/${encodeURIComponent(chosen.id)}`)).data;
  } catch (err) {
    throw refused(call, err);
  }
  const fileEntries = Object.entries(detail.files ?? {});
  const files = fileEntries.map(([name]) => name);
  const wanted = recordFileName(ownerId);
  const recordEntry = detail.files?.[wanted];
  if (!recordEntry) {
    throw new Error(
      `worker gist: ${call} has no ${wanted}; its files are ${files.length ? files.join(', ') : 'none'}. ` +
        `Next step: run gh nibfin setup for owner ${ownerId}`,
    );
  }
  const truncatedFiles = fileEntries.filter(([, f]) => f?.truncated).map(([name]) => name);
  const record = parseWorkerRecord(wanted, recordEntry.content ?? '', { ownerId, ownerType });
  if (recordEntry.truncated) record.problems.unshift(`${wanted} is truncated in ${call}`);

  const base = summary(chosen);
  return {
    ...base,
    visibility: detail.public === undefined ? base.visibility : detail.public ? 'public' : 'secret',
    updatedAt: detail.updated_at ?? base.updatedAt,
    listed: items.length,
    matching: matching.map(summary),
    files,
    extraFiles: files.filter((f) => !RECORD_FILE.test(f)),
    otherRecords: files.filter((f) => RECORD_FILE.test(f) && f !== wanted),
    truncatedFiles,
    record,
    secrets: secretFindings(Object.fromEntries(fileEntries.map(([name, f]) => [name, f?.content ?? '']))),
  };
}

/**
 * The Cloudflare variables blanked for a command that must not use a Cloudflare credential.
 * Blanking a name no tool reads is harmless; a later Issue extends the list when gh-nibfin
 * reads an API token variable of another name.
 */
export const CLOUDFLARE_ENV_BLANK: readonly string[] = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_API_KEY',
  'CLOUDFLARE_EMAIL',
  'CLOUDFLARE_ACCOUNT_ID',
  'CF_API_TOKEN',
  'CF_ACCOUNT_ID',
];

const LOGIN_LINE: RegExp[] = [
  /wrangler login/i,
  /dash\.cloudflare\.com\/oauth2/i,
  /cloudflare sign-in/i,
  /approve the cloudflare/i,
  /login:cloudflare/i,
  /cloudflare_login_failed/i,
];
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/;

/**
 * The first line of a command's output that shows a Cloudflare sign-in: wrangler's device
 * login, its OAuth URL, gh-nibfin's own sign-in steps, read-back item and error code, or a
 * Cloudflare line with a device code. The quoted line is a URL or prompt, cut to 200 chars.
 */
export function detectCloudflareLogin(text: string): { line: string } | undefined {
  for (const raw of text.split(/\r?\n/)) {
    // eslint-disable-next-line no-control-regex
    const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
    if (LOGIN_LINE.some((re) => re.test(line)) || (/cloudflare/i.test(line) && DEVICE_CODE.test(line)))
      return { line: line.slice(0, 200) };
  }
  return undefined;
}

/**
 * Runs `gh nibfin …` with every Cloudflare variable in `CLOUDFLARE_ENV_BLANK` set empty, over
 * whatever the host or the caller set, so the command cannot use a Cloudflare credential; the
 * harness `gh` login stays. Only an explicit `cloudflareToken` is added back, as
 * `CLOUDFLARE_API_TOKEN`, for a command that must use the token instead of a device login
 * (Proposal R5.92); a token in `options.env` is still dropped. No host directory is created:
 * gh-nibfin runs wrangler only inside its setup container, which has no host volume, so no
 * stored wrangler login reaches the command either.
 */
export async function ghNibfinWithoutCloudflare(
  ctx: Pick<HostContext, 'ghNibfin'>,
  args: string[],
  { cloudflareToken, ...options }: GhNibfinOptions & { cloudflareToken?: string } = {},
): Promise<{ result: ExecResult; cloudflareLogin: { line: string } | undefined }> {
  const blanks = Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, '']));
  // A caller's own spelling of a blanked name (any case) is dropped so the blank wins on every platform.
  const env = Object.fromEntries(
    Object.entries(options.env ?? {}).filter(([k]) => !CLOUDFLARE_ENV_BLANK.includes(k.toUpperCase())),
  );
  const token: Record<string, string> = cloudflareToken === undefined ? {} : { CLOUDFLARE_API_TOKEN: cloudflareToken };
  const result = await ctx.ghNibfin(args, { ...options, env: { ...env, ...blanks, ...token } });
  return { result, cloudflareLogin: detectCloudflareLogin(`${result.stdout}\n${result.stderr}`) };
}
