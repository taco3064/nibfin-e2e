import type { Check } from './check.ts';
import { isOwnWorkerUrl, secretFindings } from './worker-gist.ts';

/*
 * Reads what the Nibfin Worker itself reports: what its owner endpoint says about the App, with its
 * judgement (Proposal R5.88), and the commit it was built from (R5.93). Only `GET /app/status` and
 * `GET /live` are called, which change nothing. The endpoint that writes the webhook settings is
 * never called, because the App also serves the Owner's other repositories.
 */

const TIMEOUT_MS = 60_000;

/** The call as reasons name it. */
const callTo = (workerUrl: string, path = '/app/status') => `GET ${new URL(path, workerUrl).href}`;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A 200 answer of the Worker: the text as received, and the same text parsed, with every field. */
export interface AppStatusAnswer {
  text: string;
  data: Record<string, unknown>;
}

/** The code, or else the message, of the innermost error in a chain of causes. */
export function lowestCause(error: unknown): string {
  let e = error as { code?: unknown; message?: unknown; cause?: unknown };
  while (isObject(e.cause)) e = e.cause;
  // A timeout's `code` is a legacy number that says nothing; its message does.
  return String(typeof e.code === 'string' ? e.code : (e.message ?? error));
}

/**
 * Sends one `GET` to the owner's own Worker, with the token only when one is given. Any other URL is
 * refused before the call, and redirects are not followed. A failure names the call and the Worker's
 * own code and message, or the network cause; any other body is never quoted.
 */
async function getJson(
  fetchFn: typeof fetch,
  path: string,
  { workerUrl, ownerId, token }: { workerUrl: string; ownerId: number; token?: string },
  signal?: AbortSignal,
): Promise<AppStatusAnswer> {
  if (!isOwnWorkerUrl(workerUrl, ownerId))
    throw new Error(`"${workerUrl}" is not the Worker URL of the owner ${ownerId}; GET ${path} was not sent`);
  const call = callTo(workerUrl, path);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await fetchFn(new URL(path, workerUrl), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'nibfin-e2e',
        ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    status = res.status;
    text = await res.text();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new Error(`${call} got no response: ${lowestCause(error)}`, { cause: error });
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON: reported below without the body.
  }
  if (status !== 200) {
    const { code, message } = isObject(data) ? data : {};
    const own = typeof code === 'string' && typeof message === 'string';
    throw new Error(`${call} returned ${status}${own ? `: ${code} ${message}` : " without the Worker's code and message"}`);
  }
  if (!isObject(data)) throw new Error(`${call} returned 200 without a JSON object (body not shown)`);
  return { text, data };
}

/**
 * Calls the owner endpoint once with the owner's `gh` token, which goes only to the owner's own
 * Worker. There is no retry, because the Worker retries its own GitHub reads.
 */
export const readAppStatus = (
  fetchFn: typeof fetch,
  worker: { workerUrl: string; ownerId: number; token: string },
  signal?: AbortSignal,
): Promise<AppStatusAnswer> => getJson(fetchFn, '/app/status', worker, signal);

/**
 * The nibfin-core commit the Worker says it was built from, read once from `GET /live` without any
 * credential; null when the Worker does not name one.
 */
export async function readLiveBuild(
  fetchFn: typeof fetch,
  { workerUrl, ownerId }: { workerUrl: string; ownerId: number },
  signal?: AbortSignal,
): Promise<string | null> {
  const { build } = (await getJson(fetchFn, '/live', { workerUrl, ownerId }, signal)).data;
  return typeof build === 'string' && build !== '' ? build : null;
}

const KEY_STATES = ['usable', 'missing', 'invalid', 'rejected'];
const SECRET_STATES = ['match', 'mismatch', 'absent', 'hidden'];

/** Whether a value has the form of an App slug, so that it can go into a GitHub path and into a reason. */
export const usableSlug = (slug: unknown): slug is string =>
  typeof slug === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(slug);

/** A URL's origin and path; its user info, query and fragment could hold a secret. */
export function shownUrl(value: unknown): string {
  if (typeof value !== 'string' || !URL.canParse(value)) return 'a value that is not a URL (not shown)';
  const { protocol, host, pathname, href } = new URL(value);
  const shown = `${protocol}//${host}${pathname}`;
  return shown === href ? shown : `${shown} (the rest is not shown)`;
}

/** The App as GitHub reports it; `permissions` and `events` are as received, so they can be missing or malformed. */
export interface DeclaredApp {
  slug: string;
  permissions: unknown;
  events: unknown;
}

/** GitHub's permission levels, lowest first. */
const LEVELS = ['read', 'write', 'admin'];
/** GitHub's page where an account's owner approves the permissions an installed App asks for. */
const APPROVAL_PAGE = 'https://github.com/settings/installations';

const isName = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9_]+$/.test(v);

/** Permission names with their levels, or undefined when the value has another form. */
function permissionLevels(value: unknown): Map<string, string> | undefined {
  if (!isObject(value)) return undefined;
  // Own keys in a Map, so that a name like `constructor` finds nothing inherited.
  const levels = new Map<string, string>();
  for (const [name, level] of Object.entries(value)) {
    if (!isName(name) || typeof level !== 'string' || !LEVELS.includes(level)) return undefined;
    levels.set(name, level);
  }
  return levels;
}

/** Event names without order and repeats, or undefined when the value has another form. */
const eventNames = (value: unknown): Set<string> | undefined =>
  Array.isArray(value) && value.every(isName) ? new Set(value) : undefined;

/**
 * Judges the approved permissions and events of an installed App against those the App declares on
 * GitHub; both sets must be equal (R5.88). GitHub keeps an installation's old permissions until the
 * account's owner approves new ones, so a missing or lower item is reported as waiting for that
 * approval (R5.40). A field that is missing or malformed on either side is named and not compared;
 * the other field is still judged.
 */
export function judgeApproval(c: Check, data: Record<string, unknown>, workerUrl: string, app: DeclaredApp): void {
  const call = callTo(workerUrl);
  const appCall = `GET /apps/${app.slug}`;
  const fail = (problem: string) => c.fail('R5.88', `${call}: ${problem}`);

  /** Both sides of a field as `parse` reads them, or undefined after reporting each side that cannot be compared. */
  const sides = <T>(field: 'permissions' | 'events', parse: (value: unknown) => T | undefined) => {
    const approved = parse(data[field]);
    const declared = parse(app[field]);
    if (data[field] === undefined) fail(`not reachable: the answer has no ${field}`);
    else if (!approved) fail(`${field} is an undocumented value (not shown)`);
    if (!declared) {
      const problem = app[field] === undefined ? `has no ${field}` : `has ${field} of an undocumented form (not shown)`;
      fail(`${field} was not compared, because GitHub's answer to ${appCall} ${problem}`);
    }
    return approved && declared ? { approved, declared } : undefined;
  };

  const waiting: string[] = [];
  const undeclared: string[] = [];
  const permissions = sides('permissions', permissionLevels);
  if (permissions) {
    const { approved, declared } = permissions;
    for (const name of new Set([...declared.keys(), ...approved.keys()])) {
      const a = approved.get(name) ?? 'none';
      const d = declared.get(name) ?? 'none';
      // `none` is not in LEVELS, so its index -1 is below every level.
      const difference = LEVELS.indexOf(a) - LEVELS.indexOf(d);
      if (difference < 0) waiting.push(`${name}: ${d} (approved: ${a})`);
      if (difference > 0) undeclared.push(`${name}: ${a} (declared: ${d})`);
    }
  }
  const events = sides('events', eventNames);
  if (events) {
    const { approved, declared } = events;
    waiting.push(...[...declared].filter((e) => !approved.has(e)).map((e) => `event ${e}`));
    undeclared.push(...[...approved].filter((e) => !declared.has(e)).map((e) => `event ${e}`));
  }
  if (waiting.length)
    fail(
      `the installation has not approved everything the App declares (${appCall}): ${waiting.join(', ')}. ` +
        `It is waiting for the Owner's approval (R5.40) at ${APPROVAL_PAGE}`,
    );
  if (undeclared.length)
    fail(`the answer has approved items that the App does not declare (${appCall}): ${undeclared.join(', ')}`);
}

/**
 * Judges the endpoint's answer: a usable App private key, the App installed on the owner's account,
 * this Worker's webhook URL, the App's slug, the approved permissions and events the App declares, a
 * webhook secret that is not reported as wrong, and no key or secret in the answer. `workerUrl` and
 * `app` (the App as GitHub reports it) must come from another source than the Worker, so that the Worker
 * does not confirm itself. The installation has no such second source, because GitHub shows it only to
 * the App itself, and a suspended installation also counts as installed. Returns how the webhook secret compares when that is acceptable; `hidden` means
 * GitHub does not show it, so a match is not proven.
 */
export function judgeAppStatus(
  c: Check,
  answer: AppStatusAnswer,
  workerUrl: string,
  app: DeclaredApp,
): 'match' | 'hidden' | undefined {
  const call = callTo(workerUrl);
  const { text, data } = answer;
  const fail = (problem: string) => c.fail('R5.88', `${call}: ${problem}`);

  for (const { where, kind } of secretFindings({ answer: text })) {
    // `hook.secret` holds a comparison word, judged below, and the keys of `permissions` are GitHub's
    // permission names, such as `secrets`. Only their names are accepted, not a key block in them.
    if (kind === 'secret-key-name' && (where === 'hook.secret' || /^permissions\.[^.[]+$/.test(where))) continue;
    fail(`the answer has ${kind === 'pem-block' ? 'a key block' : 'a field named like a secret'} at ${where} (value not shown)`);
  }

  /** The field's word; a missing field or a word the endpoint does not document is a problem. */
  const word = (field: string, value: unknown, documented: string[]): string | undefined => {
    if (value === undefined) fail(`not reachable: the answer has no ${field}`);
    else if (typeof value === 'string' && documented.includes(value)) return value;
    else fail(`${field} is an undocumented value (not shown)`);
    return undefined;
  };

  const key = word('key', data.key, KEY_STATES);
  if (key !== 'usable') {
    // The endpoint reports `installed`, `hook` and `app` only with a usable key, so judging them would repeat this cause.
    if (key) fail(`key is "${key}", expected "usable"`);
    return undefined;
  }

  const { installed } = data;
  if (installed === undefined) fail('not reachable: the answer has no installed');
  else if (installed === false)
    fail("installed is false, expected true: the App is not installed on the test owner's account");
  else if (installed !== true) fail('installed is an undocumented value (not shown)');

  const hook = isObject(data.hook) ? data.hook : {};
  const expected = new URL('/webhook', workerUrl).href;
  if (hook.url === undefined) fail('not reachable: the answer has no hook.url');
  else if (hook.url !== expected) fail(`hook.url is ${shownUrl(hook.url)}, expected ${expected}`);

  const read = isObject(data.app) ? data.app.slug : undefined;
  if (read === undefined) fail('not reachable: the answer has no app.slug');
  else if (!usableSlug(read)) fail('app.slug is an undocumented value (not shown)');
  else if (read !== app.slug) fail(`app.slug is "${read}", expected "${app.slug}"`);

  // Only an installed App has these fields, so judging them otherwise would repeat that cause.
  if (installed === true) judgeApproval(c, data, workerUrl, app);

  const secret = word('hook.secret', hook.secret, SECRET_STATES);
  if (secret === 'match' || secret === 'hidden') return secret;
  if (secret) fail(`hook.secret is "${secret}", expected "match", or "hidden" when GitHub does not show it`);
  return undefined;
}
