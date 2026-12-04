import type { Check } from './check.ts';
import { isOwnWorkerUrl, secretFindings } from './worker-gist.ts';

/*
 * Reads and judges what the Nibfin Worker's owner endpoint reports about the App (Proposal R5.88).
 * Only `GET /app/status` is called, which changes nothing. The endpoint that writes the webhook
 * settings is never called, because the App also serves the Owner's other repositories.
 */

const TIMEOUT_MS = 60_000;

/** The call as reasons name it. */
const callTo = (workerUrl: string) => `GET ${new URL('/app/status', workerUrl).href}`;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The endpoint's 200 answer: the text as received, and the same text parsed, with every field. */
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
 * Calls the owner endpoint once with the owner's `gh` token. The token is sent only to the owner's
 * own Worker: any other URL is refused before the call, and redirects are not followed. There is no
 * retry, because the Worker retries its own GitHub reads. A failure names the call and the Worker's
 * own code and message, or the network cause; any other body is never quoted.
 */
export async function readAppStatus(
  fetchFn: typeof fetch,
  { workerUrl, ownerId, token }: { workerUrl: string; ownerId: number; token: string },
  signal?: AbortSignal,
): Promise<AppStatusAnswer> {
  if (!isOwnWorkerUrl(workerUrl, ownerId))
    throw new Error(`"${workerUrl}" is not the Worker URL of the owner ${ownerId}; GET /app/status was not sent`);
  const call = callTo(workerUrl);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await fetchFn(new URL('/app/status', workerUrl), {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': 'nibfin-e2e' },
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

/**
 * Judges the endpoint's answer: a usable App private key, the App installed on the owner's account,
 * this Worker's webhook URL, the App's slug, a webhook secret that is not reported as wrong, and no key
 * or secret in the answer. `workerUrl` and `slug` (the App's slug as GitHub reports it) must come from
 * another source than the Worker, so that the Worker does not confirm itself. The installation has no
 * such second source, because GitHub shows it only to the App itself, and a suspended installation also
 * counts as installed. Returns how the webhook secret compares when that is acceptable; `hidden` means
 * GitHub does not show it, so a match is not proven.
 */
export function judgeAppStatus(
  c: Check,
  answer: AppStatusAnswer,
  workerUrl: string,
  slug: string,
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
  else if (read !== slug) fail(`app.slug is "${read}", expected "${slug}"`);

  const secret = word('hook.secret', hook.secret, SECRET_STATES);
  if (secret === 'match' || secret === 'hidden') return secret;
  if (secret) fail(`hook.secret is "${secret}", expected "match", or "hidden" when GitHub does not show it`);
  return undefined;
}
