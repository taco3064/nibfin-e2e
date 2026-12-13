/*
 * Reads the Nibfin Worker's public `GET /live`: how many hosts it has registered, the commit it
 * was built from, and the station summary it adds when it names an Owner installation. It needs no credential, so it still answers after `runner remove` revoked this
 * host's key, when `gh nibfin status` can no longer read the Worker's hosts.
 */

const TIMEOUT_MS = 60_000;

/** The Worker's hosts: `online` now, and `total` registered, without the revoked ones. */
export interface LiveHosts {
  online: number;
  total: number;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

interface LiveWorker {
  workerUrl: string;
}

interface LiveAnswer {
  /** The call and the start of the answer, as failures name them. */
  call: string;
  body: string;
  data: { build?: unknown; hosts?: { online?: unknown; total?: unknown } | null } | null;
}

/** A `GET /live` answer other than 200, with its HTTP status. */
export class WorkerLiveError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkerLiveError';
    this.status = status;
  }
}

/** The code, or else the message, of the innermost error in a chain of causes. */
export function lowestCause(error: unknown): string {
  let e = error as { code?: unknown; message?: unknown; cause?: unknown };
  while (e.cause !== null && typeof e.cause === 'object') e = e.cause;
  // A timeout's `code` is a legacy number that says nothing; its message does.
  return String(typeof e.code === 'string' ? e.code : (e.message ?? error));
}

/** Whether a URL is the bare origin of a `workers.dev` Worker, with at most a trailing slash. */
export function isWorkersDevOrigin(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return u.protocol === 'https:' && u.port === '' && u.hostname.endsWith('.workers.dev') && u.origin === url.replace(/\/$/, '');
}

/**
 * Calls `GET /live` once, without any credential. Any URL but a bare `workers.dev` origin is refused
 * before the call, and redirects are not followed. Every failure names the URL and what came back.
 */
async function getLive(fetchFn: typeof fetch, { workerUrl }: LiveWorker, signal?: AbortSignal): Promise<LiveAnswer> {
  if (!isWorkersDevOrigin(workerUrl))
    throw new Error(`"${workerUrl}" is not the bare URL of a workers.dev Worker; GET /live was not sent`);
  const url = new URL('/live', workerUrl);
  const call = `GET ${url.href}`;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'nibfin-e2e' },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    status = res.status;
    text = await res.text();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new Error(`${call} got no response: ${lowestCause(error)}`, { cause: error });
  }
  const body = text.trim().slice(0, 200) || 'an empty body';
  if (status !== 200) throw new WorkerLiveError(`${call} returned ${status}: ${body}`, status);
  try {
    return { call, body, data: JSON.parse(text) as LiveAnswer['data'] };
  } catch {
    throw new Error(`${call} returned 200 without valid JSON: ${body}`);
  }
}

/** The Worker's host counts, from one `GET /live`; an answer without both counts fails. */
export async function readWorkerLive(fetchFn: typeof fetch, worker: LiveWorker, signal?: AbortSignal): Promise<LiveHosts> {
  const { call, body, data } = await getLive(fetchFn, worker, signal);
  const { online, total } = data?.hosts ?? {};
  if (!isCount(online) || !isCount(total)) throw new Error(`${call} returned 200 without the counts hosts.online and hosts.total: ${body}`);
  return { online, total };
}

/** The nibfin-core commit the Worker says it was built from, from one `GET /live`; null when it names none. */
export async function readLiveBuild(fetchFn: typeof fetch, worker: LiveWorker, signal?: AbortSignal): Promise<string | null> {
  const build = (await getLive(fetchFn, worker, signal)).data?.build;
  return typeof build === 'string' && build !== '' ? build : null;
}

/** What one `GET /live` answered: the call, the start of the body, the build and the whole JSON object. */
export interface LiveSummaryRead {
  call: string;
  body: string;
  build: string | null;
  /** The parsed JSON object, or an empty object when the answer is JSON but no object. */
  data: Record<string, unknown>;
}

/**
 * The whole `GET /live` answer, from one call: the Worker's build and, when it names an Owner
 * installation, the read-only station summary beside it. The call is the same credential-free one.
 */
export async function readLiveSummary(fetchFn: typeof fetch, worker: LiveWorker, signal?: AbortSignal): Promise<LiveSummaryRead> {
  const { call, body, data } = await getLive(fetchFn, worker, signal);
  const object = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const { build } = object;
  return { call, body, build: typeof build === 'string' && build !== '' ? build : null, data: object };
}
