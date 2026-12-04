import { lowestCause } from './app-status.ts';
import { isOwnWorkerUrl } from './worker-gist.ts';

/*
 * Reads how many hosts the Nibfin Worker has registered from its public `GET /live`. It needs no
 * credential, so it still answers after `runner remove` revoked this host's key, when
 * `gh nibfin status` can no longer read the Worker's hosts.
 */

const TIMEOUT_MS = 60_000;

/** The Worker's hosts: `online` now, and `total` registered, without the revoked ones. */
export interface LiveHosts {
  online: number;
  total: number;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * Calls `GET /live` once, without any credential, and returns its host counts. Any URL but the
 * owner's own Worker is refused before the call, and redirects are not followed. Every failure
 * names the URL and what came back.
 */
export async function readWorkerLive(
  fetchFn: typeof fetch,
  { workerUrl, ownerId }: { workerUrl: string; ownerId: number },
  signal?: AbortSignal,
): Promise<LiveHosts> {
  if (!isOwnWorkerUrl(workerUrl, ownerId))
    throw new Error(`"${workerUrl}" is not the Worker URL of the owner ${ownerId}; GET /live was not sent`);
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
  if (status !== 200) throw new Error(`${call} returned ${status}: ${body}`);
  let data: { hosts?: { online?: unknown; total?: unknown } | null } | null;
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    throw new Error(`${call} returned 200 without valid JSON: ${body}`);
  }
  const { online, total } = data?.hosts ?? {};
  if (!isCount(online) || !isCount(total)) throw new Error(`${call} returned 200 without the counts hosts.online and hosts.total: ${body}`);
  return { online, total };
}
