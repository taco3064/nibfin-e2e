export class GitHubError extends Error {
  readonly status: number;
  constructor(method: string, path: string, status: number, message: string) {
    super(`GitHub ${method} ${path} returned ${status}: ${message}`);
    this.status = status;
  }
}

/**
 * A request that got no response at all: `fetch` rejected before any status arrived
 * (DNS, a reset connection, a connect timeout, TLS), or no response and body arrived
 * within the client's response timeout. Deliberately not a `GitHubError`,
 * so callers that branch on `instanceof GitHubError` keep treating it as "no status".
 * The message names the call and the lowest-level cause; the original rejection stays
 * attached as `cause`.
 */
export class GitHubNoResponse extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = 'GitHubNoResponse';
  }
}

/** Per-call options of `GitHub.rest`. */
export interface RestOptions {
  /**
   * The caller knows this call is safe to send again (repeating it has no further effect),
   * so a client with `retry` resends it after a server error like a `GET` (see
   * `isRepeatable`). Never set it for a write that moves a ref, dispatches or creates
   * something new on each send.
   */
  repeatable?: boolean;
}

export interface GitHub {
  /** One REST call. Statuses listed in `allow` are returned instead of thrown. */
  rest<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    allow?: number[],
    options?: RestOptions,
  ): Promise<{ status: number; data: T }>;
  /** Every page of a list endpoint; `key` picks the array out of wrapped responses (`runners`, `secrets`). */
  list<T = unknown>(path: string, key?: string): Promise<T[]>;
  /**
   * Every page of a list endpoint that pages with cursors in the `Link` header (for
   * example repository activity), up to `maxPages`. Only API-host links are followed.
   */
  listByLink<T = unknown>(path: string, maxPages?: number): Promise<T[]>;
  graphql<T = unknown>(query: string, variables: Record<string, unknown>): Promise<T>;
  /**
   * A plain-text download such as a Job log. A redirect is followed without the
   * Authorization header, and its URL is never put into an error or a log.
   */
  download(path: string, allow?: number[]): Promise<{ status: number; text: string }>;
  /** A binary download such as an artifact's zip archive, with the redirect rules of `download`. */
  downloadBytes(path: string, allow?: number[]): Promise<{ status: number; bytes: Uint8Array }>;
}

/** Opt-in wait for a rate-limited read: a `GET` that GitHub answers with a rate-limit 403 or 429. */
export interface RateLimitWait {
  /** One line per wait with the method, the path, the status and the seconds; never headers or the token. */
  log: (line: string) => void;
  /** Most a single request (one call, or one page of a list) may wait in total; default 65 minutes. */
  maxWaitMs?: number;
  /** Defaults to a timer; tests inject one that does not really wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Called once for each wait the client actually starts, right before it sleeps, with
   * what was waited for and how long; never headers, a body or the token. Lets a caller
   * account for the time its reads spent waiting without parsing the log line.
   */
  onWait?: (w: RateLimitWaited) => void;
}

/** One rate-limit wait the client started, as `RateLimitWait.onWait` receives it. */
export interface RateLimitWaited {
  method: string;
  /** The request path, as the log line names it. */
  path: string;
  /** The rate-limit status GitHub answered with (403 or 429). */
  status: number;
  /** When the sleep began, in epoch ms. */
  startedAt: number;
  /** How long the client sleeps. */
  ms: number;
  /** When the client resumes, in epoch ms: for a primary limit its reset plus one second. */
  until: number;
}

/**
 * Opt-in retry, independent of the rate-limit wait: a `GET` that gets no response, and a
 * repeat-safe call (`isRepeatable`) that GitHub answers with a server error (500, 502, 503
 * or 504), are sent again up to `tries` times in total, with `delayMs` between tries.
 */
export interface NoResponseRetry {
  /** One line per retry with the method, the path and the cause code or status; never the token or a redirect URL. */
  log: (line: string) => void;
  /** Total tries for a `GET` that gets no response, and for a repeat-safe call that gets a server error; default 3. */
  tries?: number;
  /** Pause between tries; default 3000 ms. */
  delayMs?: number;
  /** Defaults to a timer; tests inject one that does not really wait. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Opt-in time window for a repeat-safe call that gets a server error. When set, such a
   * call is sent again with exponential back-off (`delayMs`, doubled each time, at most
   * `maxDelayMs`) while the next pause still ends inside this window, counted from the
   * request's first server error; `tries` then no longer bounds it. A server error that
   * outlasts the window is thrown with a `run state: ` prefix, since it says nothing about
   * what a scenario checks. No-response retries ignore it.
   */
  serverWindowMs?: number;
  /** Longest pause between server-error tries; default 30 000 ms. */
  maxDelayMs?: number;
  /** Clock for the server-error window; defaults to `Date.now`, tests inject one. */
  now?: () => number;
}

/** The server-error retry window the owner and App-read clients opt into: three minutes. */
export const DEFAULT_SERVER_ERROR_WINDOW_MS = 180_000;

/** The bound on each try of a request: its response headers and its body together. */
export interface ResponseTimeout {
  /** Most one try may take until its body is read; default `DEFAULT_RESPONSE_TIMEOUT_MS`. */
  ms?: number;
  /**
   * Starts a timer that calls `fire` after `ms` and returns its cancel. Defaults to
   * `setTimeout`; tests inject one that fires at once or on demand.
   */
  timer?: (ms: number, fire: () => void) => () => void;
  /** A caller's abort signal: once it aborts, the call ends with its reason and is never retried. */
  signal?: AbortSignal;
}

/** The default bound on one try of a request: one minute for the headers and the body. */
export const DEFAULT_RESPONSE_TIMEOUT_MS = 60_000;

const defaultTimer = (ms: number, fire: () => void) => {
  const id = setTimeout(fire, ms);
  return () => clearTimeout(id);
};

/** Raised inside a try when the client's own response timer fired; `send` turns it into a no-response. */
class ResponseTimedOut extends Error {}

/** A body read that failed after the response arrived: propagated as it is, never a no-response. */
class BodyReadFailed {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

/** The server errors a repeat-safe call is sent again after: GitHub's transient 5xx answers. */
export const RETRYABLE_STATUSES: readonly number[] = [500, 502, 503, 504];

/**
 * POSTs that create Git objects (trees, blobs, commits). Creating one again leaves at most
 * one more unreferenced object and moves no ref, so it is safe to send again. Ref writes,
 * dispatches and every other write are deliberately not listed.
 */
const REPEATABLE_POST = /^\/repos\/[^/]+\/[^/]+\/git\/(trees|blobs|commits)$/;

/**
 * Whether a call may be sent again after a server error: a `GET`, a Git object creation
 * (`POST` of `git/trees`, `git/blobs` or `git/commits`), or a call its caller marked
 * `repeatable`. Everything else, GraphQL, `git/refs` writes and dispatches included, is
 * sent once.
 */
export function isRepeatable(method: string, path: string, optedIn = false): boolean {
  if (optedIn || method === 'GET') return true;
  return method === 'POST' && REPEATABLE_POST.test(path.split('?')[0] ?? '');
}

const DEFAULT_NO_RESPONSE_TRIES = 3;
const DEFAULT_NO_RESPONSE_DELAY_MS = 3000;

/**
 * The lowest-level cause of a rejected `fetch`: the deepest string `code` along the
 * `cause` chain (an `AggregateError` without its own code is followed into its first
 * entry), otherwise the deepest message.
 */
export function rootCause(error: unknown): { code?: string; message?: string } {
  let code: string | undefined;
  let message: string | undefined;
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur instanceof Object; depth++) {
    const e = cur as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    if (typeof e.code === 'string' && e.code) code = e.code;
    if (typeof e.message === 'string' && e.message) message = e.message;
    if (e.cause !== undefined) cur = e.cause;
    else if (typeof e.code !== 'string' && Array.isArray(e.errors) && e.errors.length > 0) cur = e.errors[0];
    else break;
  }
  return { code, message };
}

const isAbort = (error: unknown) =>
  error instanceof Object && ['AbortError', 'TimeoutError'].includes((error as { name?: unknown }).name as string);

/** The most one rate-limit wait may last: one full hourly window plus slack. */
export const DEFAULT_MAX_WAIT_MS = 65 * 60_000;
/** The wait for a secondary limit, or for a reset GitHub did not state: one minute. */
export const MINUTE_MS = 60_000;

/** The wait until a rate limit resets at `resetSeconds` (epoch seconds), plus one second of slack. */
export function resetDelay(resetSeconds: number, now: number): number {
  return Math.max(0, resetSeconds * 1000 - now) + 1000;
}

/**
 * How long GitHub asks a rate-limited response to wait, in GitHub's documented order:
 * `retry-after`, then `x-ratelimit-remaining: 0` with `x-ratelimit-reset` (epoch
 * seconds), then a secondary-limit message with exponential back-off. `undefined` when
 * the response is not a rate limit, such as a permission 403.
 */
function rateLimitDelay(
  status: number,
  headers: Headers,
  data: unknown,
  now: number,
  secondaryTries: number,
): number | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter !== undefined && /^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
  if (headers.get('x-ratelimit-remaining')?.trim() === '0') {
    const reset = headers.get('x-ratelimit-reset')?.trim();
    if (reset === undefined || !/^\d+$/.test(reset)) return MINUTE_MS;
    return resetDelay(Number(reset), now);
  }
  const message = (data as { message?: unknown } | undefined)?.message;
  if (typeof message === 'string' && /secondary rate limit/i.test(message)) return MINUTE_MS * 2 ** secondaryTries;
  return undefined;
}

const seconds = (ms: number) => Math.ceil(ms / 1000);

function parseBody(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return text;
  }
}

/** One attempt of a request: the response, its parsed body, and the error it fails with, if any. */
interface Attempt<R> {
  res: Response;
  data: unknown;
  error: GitHubError | undefined;
  result: R;
}

/**
 * REST and GraphQL on native fetch. The token is read per call (so a missing variable
 * fails the step that needs it) and travels only in the Authorization header.
 * Writes (every non-GET call, GraphQL included) are never repeated, except Git object
 * creations and calls their caller marks `repeatable` (see `isRepeatable`), which with
 * `retry` are resent after a server error; every other caller converges idempotently and
 * the next run redoes it. With `retry`, a repeat-safe call that GitHub answers with 500,
 * 502, 503 or 504 is sent again up to `tries` times in total with `delayMs` between
 * tries, logging one line per retry; when the tries run out, the last `GitHubError` is
 * thrown with "(after <n> tries)". A server error listed in the caller's `allow` is
 * returned, not retried. With `wait`, a read that GitHub
 * rate-limits (403 or 429) waits until the reset or for `retry-after` and is then
 * repeated, up to `maxWaitMs` in total per request; a longer wait is not started and the
 * read fails at once. Without `wait`, every failure is thrown at once.
 * A request that gets no response (`fetch` rejects) always fails with a
 * `GitHubNoResponse` naming the call and its lowest-level cause. With `retry`, a `GET`
 * that gets no response is sent again, up to `tries` times in total with `delayMs`
 * between tries; that bound is separate from the rate-limit wait. Writes, responses of
 * any status and aborts are never retried this way.
 * Every try is bounded by `timeout` (by default `DEFAULT_RESPONSE_TIMEOUT_MS`, for the
 * response headers and the body read together), so a call whose `fetch` or body never
 * settles still ends. A timed-out `GET` is a no-response like any other and, with
 * `retry`, is sent again. A timed-out write is never sent again: it fails naming the
 * timeout and that its outcome on GitHub is unknown, so the caller's read-back decides.
 * An abort of `timeout.signal` ends the call with its reason and is never retried.
 */
export function createGitHub(
  token: () => string,
  fetchFn: typeof fetch = fetch,
  api = 'https://api.github.com',
  wait?: RateLimitWait,
  retry?: NoResponseRetry,
  timeout?: ResponseTimeout,
): GitHub {
  const sleep = wait?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = wait?.now ?? Date.now;
  const maxWaitMs = wait?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const headers = (extra: Record<string, string> = {}) => ({
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token()}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'nibfin-e2e',
    ...extra,
  });
  const retrySleep =
    retry?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retryTries = Math.max(1, retry?.tries ?? DEFAULT_NO_RESPONSE_TRIES);
  const retryDelayMs = retry?.delayMs ?? DEFAULT_NO_RESPONSE_DELAY_MS;
  const timeoutMs = timeout?.ms ?? DEFAULT_RESPONSE_TIMEOUT_MS;
  const timer = timeout?.timer ?? defaultTimer;
  const caller = timeout?.signal;
  /**
   * One try: the `fetchFn` call and `read` of its response, both raced against the
   * response timer and the caller's signal, so the try ends even when `fetchFn` or the
   * body ignores the signal it is given. A body-read failure is wrapped as
   * `BodyReadFailed`, so only a rejection before any response counts as a no-response.
   */
  async function timedTry<R>(url: string, init: RequestInit, read: (res: Response) => Promise<R>) {
    if (caller?.aborted) throw caller.reason;
    const own = new AbortController();
    let stop: (error: unknown) => void = () => {};
    const stopped = new Promise<never>((_, reject) => (stop = reject));
    stopped.catch(() => {});
    const onCaller = () => stop(caller?.reason);
    caller?.addEventListener('abort', onCaller, { once: true });
    const cancel = timer(timeoutMs, () => {
      const e = new ResponseTimedOut(`timed out after ${seconds(timeoutMs)} s`);
      own.abort(e);
      stop(e);
    });
    try {
      const signal = caller ? AbortSignal.any([own.signal, caller]) : own.signal;
      const res = await Promise.race([fetchFn(url, { ...init, signal }), stopped]);
      try {
        return { res, value: await Promise.race([read(res), stopped]) };
      } catch (error) {
        if (error instanceof ResponseTimedOut || caller?.aborted) {
          res.body?.cancel().catch(() => {});
          throw error;
        }
        throw new BodyReadFailed(error);
      }
    } finally {
      cancel();
      caller?.removeEventListener('abort', onCaller);
    }
  }
  /**
   * One request, made of timed tries: a rejection before any response, or the response
   * timer firing, becomes a `GitHubNoResponse`, and with `retry` a `GET` that got no
   * response is sent again. Any response, of any status, is returned at once with what
   * `read` read of it. `init` is built per try, so the token is read per call. For the
   * redirected download step only the cause code or the fixed timeout text is used, so
   * nothing from the signed URL can enter a message or a log line.
   */
  async function send<R>(
    method: string,
    path: string,
    url: string,
    init: () => RequestInit,
    read: (res: Response) => Promise<R>,
    redirected = false,
  ): Promise<{ res: Response; value: R }> {
    const call = redirected ? `GitHub ${method} ${path}: the redirected download` : `GitHub ${method} ${path}`;
    for (let tryNo = 1; ; tryNo++) {
      try {
        return await timedTry(url, init(), read);
      } catch (error) {
        if (error instanceof BodyReadFailed) throw error.error;
        if (caller?.aborted) throw caller.reason;
        const timedOut = error instanceof ResponseTimedOut;
        if (!timedOut && isAbort(error)) throw error;
        const root = rootCause(error);
        const cause = timedOut
          ? error.message
          : redirected
            ? (root.code ?? 'no error code')
            : (root.code ?? root.message ?? 'unknown cause');
        if (timedOut && method !== 'GET') {
          throw new GitHubNoResponse(
            `${call} got no response: ${cause}; its outcome on GitHub is unknown, so read it back before repeating it`,
            { cause: error },
          );
        }
        if (retry && method === 'GET' && tryNo < retryTries) {
          retry.log(
            `${call} got no response (${cause}); trying again in ${seconds(retryDelayMs)} s (try ${tryNo + 1} of ${retryTries})`,
          );
          await retrySleep(retryDelayMs);
          continue;
        }
        const tries = tryNo > 1 ? ` (after ${tryNo} tries)` : '';
        throw new GitHubNoResponse(`${call} got no response: ${cause}${tries}`, { cause: error });
      }
    }
  }
  function append(err: GitHubError, suffix: string) {
    err.message += suffix;
    return err;
  }
  /**
   * Repeats `send` while it is a rate-limited read that the wait covers, or a repeat-safe
   * call that got a server error and has tries left; throws its final error.
   */
  async function attempt<R>(
    method: string,
    path: string,
    send: () => Promise<Attempt<R>>,
    repeatable = isRepeatable(method, path),
  ): Promise<R> {
    let waited = 0;
    let secondaryTries = 0;
    let serverTries = 0;
    let serverStart: number | undefined;
    for (;;) {
      const a = await send();
      if (!a.error) return a.result;
      let err = a.error;
      if (retry?.serverWindowMs !== undefined && repeatable && RETRYABLE_STATUSES.includes(a.res.status)) {
        const windowMs = retry.serverWindowMs;
        const clock = retry.now ?? Date.now;
        serverStart ??= clock();
        serverTries++;
        const elapsed = clock() - serverStart;
        const pause = Math.min(retryDelayMs * 2 ** (serverTries - 1), retry.maxDelayMs ?? 30_000);
        if (elapsed + pause <= windowMs) {
          retry.log(
            `GitHub ${method} ${path} returned ${a.res.status}; trying again in ${seconds(pause)} s (try ${serverTries + 1})`,
          );
          await retrySleep(pause);
          continue;
        }
        err.message = `run state: ${err.message} (after ${serverTries} tries over ${seconds(elapsed)} s); GitHub's servers kept failing this call for longer than the ${seconds(windowMs)} s retry window, so this failure says nothing about the behaviour the scenario checks`;
        throw err;
      }
      if (retry && repeatable && RETRYABLE_STATUSES.includes(a.res.status)) {
        serverTries++;
        if (serverTries < retryTries) {
          retry.log(
            `GitHub ${method} ${path} returned ${a.res.status}; trying again in ${seconds(retryDelayMs)} s (try ${serverTries + 1} of ${retryTries})`,
          );
          await retrySleep(retryDelayMs);
          continue;
        }
        if (serverTries > 1) err = append(err, ` (after ${serverTries} tries)`);
      }
      const delay =
        wait && method === 'GET'
          ? rateLimitDelay(a.res.status, a.res.headers, a.data, now(), secondaryTries)
          : undefined;
      if (wait && delay !== undefined) {
        if (waited + delay <= maxWaitMs) {
          wait.log(`GitHub ${method} ${path} rate-limited (${a.res.status}); waiting ${seconds(delay)} s`);
          const startedAt = now();
          wait.onWait?.({ method, path, status: a.res.status, startedAt, ms: delay, until: startedAt + delay });
          await sleep(delay);
          waited += delay;
          if (!a.res.headers.has('retry-after') && a.res.headers.get('x-ratelimit-remaining')?.trim() !== '0')
            secondaryTries++;
          continue;
        }
        err = append(err, `; rate limit resets in ${seconds(delay)} s, beyond the ${seconds(maxWaitMs)} s wait limit`);
      }
      throw waited > 0 ? append(err, ` (after waiting ${seconds(waited)} s for the rate limit)`) : err;
    }
  }
  async function call(method: string, path: string, body: unknown, allow: number[], optedIn = false) {
    return callUrl(method, api + path, path, body, allow, optedIn);
  }
  async function callUrl(method: string, url: string, path: string, body: unknown, allow: number[], optedIn = false) {
    return attempt(
      method,
      path,
      async () => {
        const { res, value: text } = await send(
          method,
          path,
          url,
          () => ({
            method,
            headers: headers(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
          (r) => r.text(),
        );
        const data = parseBody(text);
        let error: GitHubError | undefined;
        if (!res.ok && !allow.includes(res.status)) {
          const message = (data as { message?: unknown } | undefined)?.message;
          error = new GitHubError(method, path, res.status, typeof message === 'string' ? message : text.slice(0, 500));
        }
        return { res, data, error, result: { status: res.status, data, link: res.headers.get('link') ?? '' } };
      },
      isRepeatable(method, path, optedIn),
    );
  }

  /**
   * A download that GitHub may answer with a redirect to storage. Only the API-host response can
   * be waited out; the redirected one never is. The API-host step reads its body unless it
   * redirects (a redirect's body is dropped); the redirect is followed without the Authorization
   * header, and its URL never enters an error or a log. `text` turns a body into error text.
   */
  async function redirectedGet<R>(
    path: string,
    allow: number[],
    read: (res: Response) => Promise<R>,
    empty: R,
    text: (value: R) => string,
  ): Promise<{ status: number; value: R }> {
    const first = await attempt('GET', path, async () => {
      const { res, value } = await send(
        'GET',
        path,
        api + path,
        () => ({ method: 'GET', headers: headers(), redirect: 'manual' }),
        async (r) => {
          if (r.status >= 300 && r.status < 400) {
            await r.body?.cancel();
            return empty;
          }
          return read(r);
        },
      );
      const result = { res, value };
      if (res.ok || (res.status >= 300 && res.status < 400) || allow.includes(res.status)) {
        return { res, data: undefined, error: undefined, result };
      }
      const body = text(value);
      const error = new GitHubError('GET', path, res.status, body.slice(0, 500));
      return { res, data: parseBody(body), error, result };
    });
    let final = first;
    if (first.res.status >= 300 && first.res.status < 400) {
      const location = first.res.headers.get('location');
      if (!location) throw new GitHubError('GET', path, first.res.status, 'redirect without a Location header');
      final = await send(
        'GET',
        path,
        location,
        () => ({ method: 'GET', headers: { 'User-Agent': 'nibfin-e2e' } }),
        read,
        true,
      );
    }
    const { res: out, value } = final;
    if (!out.ok && !allow.includes(out.status)) {
      throw new GitHubError(
        'GET',
        path,
        out.status,
        final === first ? text(value).slice(0, 500) : 'the redirected download failed',
      );
    }
    return { status: out.status, value };
  }

  const gh: GitHub = {
    async rest<T>(method: string, path: string, body?: unknown, allow: number[] = [], options: RestOptions = {}) {
      const r = await call(method, path, body, allow, options.repeatable === true);
      return { status: r.status, data: r.data as T };
    },
    async list<T>(path: string, key?: string) {
      const out: T[] = [];
      for (let page = 1; ; page++) {
        const sep = path.includes('?') ? '&' : '?';
        const { data } = await call('GET', `${path}${sep}per_page=100&page=${page}`, undefined, []);
        const items = (key ? (data as Record<string, unknown>)[key] : data) as T[] | undefined;
        if (!Array.isArray(items)) throw new Error(`GitHub GET ${path}: expected a list`);
        out.push(...items);
        if (items.length < 100) return out;
      }
    },
    async listByLink<T>(path: string, maxPages = 50) {
      const out: T[] = [];
      const sep = path.includes('?') ? '&' : '?';
      let url = `${api}${path}${sep}per_page=100`;
      for (let page = 0; page < maxPages; page++) {
        const r = await callUrl('GET', url, path, undefined, []);
        if (!Array.isArray(r.data)) throw new Error(`GitHub GET ${path}: expected a list`);
        out.push(...(r.data as T[]));
        const next = /<([^>]+)>;\s*rel="next"/.exec(r.link)?.[1];
        // The token goes only to the API host.
        if (!next || !next.startsWith(api + '/')) return out;
        url = next;
      }
      throw new Error(`GitHub GET ${path}: more than ${maxPages} pages`);
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      const { data } = await call('POST', '/graphql', { query, variables }, []);
      const d = data as { data?: T; errors?: { message: string }[] };
      if (d.errors?.length) throw new Error(`GitHub GraphQL: ${d.errors.map((e) => e.message).join('; ')}`);
      return d.data as T;
    },
    async download(path: string, allow: number[] = []) {
      const { status, value } = await redirectedGet(path, allow, (r) => r.text(), '', (text) => text);
      return { status, text: value };
    },
    async downloadBytes(path: string, allow: number[] = []) {
      const { status, value } = await redirectedGet(
        path,
        allow,
        async (r) => new Uint8Array(await r.arrayBuffer()),
        new Uint8Array(),
        (bytes) => new TextDecoder().decode(bytes.subarray(0, 500)),
      );
      return { status, bytes: value };
    },
  };
  return gh;
}
