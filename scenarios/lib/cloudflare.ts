/*
 * Reads the Nibfin Worker of one Cloudflare account, the way an independent reader sees what
 * `gh nibfin setup` left there (Proposal R5.83–R5.85). Only `GET` calls are made, and only to
 * api.cloudflare.com. Cloudflare returns no secret value, and nothing but a secret's name is kept.
 */

const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 60_000;

/** The Worker's plain-text variables that say whose Worker it is and which App it serves. */
export const WORKER_VARS = [
  'NIBFIN_OWNER',
  'NIBFIN_OWNER_ID',
  'NIBFIN_OWNER_TYPE',
  'NIBFIN_APP_CLIENT_ID',
  'NIBFIN_APP_SLUG',
] as const;
export type WorkerVar = (typeof WORKER_VARS)[number];

export interface CloudflareCredentials {
  token: string;
  accountId: string;
}

/** What Cloudflare reports about the account's `workers.dev` subdomain and one Worker at one moment. */
export interface WorkerAccount {
  subdomain: string;
  /** Whether the Worker exists; when it does not, the fields below are empty. */
  exists: boolean;
  vars: Partial<Record<WorkerVar, string>>;
  /** Sorted names; never a value. */
  secretNames: string[];
  /**
   * The latest deployment. A code or variable deploy and a secret write each create a new one, so
   * an unchanged id shows that none of them happened.
   */
  deployment?: { id: string; createdOn: string };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const objects = (v: unknown): Record<string, unknown>[] | undefined => (Array.isArray(v) ? v.filter(isObject) : undefined);

/** Cloudflare's own `errors` as "<code> <message>", or a note that there were none. */
function errorsOf(body: unknown): string {
  const errors = (isObject(body) && objects(body.errors)) || [];
  return errors.map((e) => `${String(e.code)} ${String(e.message)}`).join('; ') || 'no Cloudflare error in the answer';
}

/**
 * Reads the account's subdomain and the Worker's variables, secret names and latest deployment.
 * Only a 404 for the Worker itself is an answer (`exists: false`); every other failure throws with
 * the call, the status and Cloudflare's own codes, and never with the account id or the token.
 */
export async function readWorkerAccount(
  fetchFn: typeof fetch,
  { token, accountId }: CloudflareCredentials,
  workerName: string,
  signal?: AbortSignal,
): Promise<WorkerAccount> {
  // Both go into a request path.
  if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('E2E_CLOUDFLARE_ACCOUNT_ID is not 32 hexadecimal characters');
  if (!/^nibfin-[1-9]\d*$/.test(workerName)) throw new Error(`"${workerName}" is not a Nibfin Worker name`);
  const hideAccount = (text: string) => text.replaceAll(new RegExp(accountId, 'gi'), '<account>');

  async function get(path: string, allow404 = false): Promise<{ call: string; result: unknown } | undefined> {
    const call = `Cloudflare GET /accounts/<account>${path}`;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let status: number;
    let text: string;
    try {
      const res = await fetchFn(`${API}/accounts/${accountId}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': 'nibfin-e2e' },
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = res.status;
      text = await res.text();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const e = error as { message?: unknown; cause?: { code?: unknown; message?: unknown } };
      const cause = e.cause?.code ?? e.cause?.message ?? e.message;
      throw new Error(hideAccount(`${call} got no response: ${String(cause)}`), { cause: error });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: the status below says what is known.
    }
    if (status === 404 && allow404) return undefined;
    if (status !== 200 || !isObject(body) || body.success !== true)
      throw new Error(hideAccount(`${call} returned ${status}: ${errorsOf(body)}`));
    return { call, result: body.result };
  }
  async function must(path: string) {
    return (await get(path)) as { call: string; result: unknown };
  }
  const unexpected = (call: string, what: string) => new Error(`${call} returned 200 without ${what}`);

  const sub = await must('/workers/subdomain');
  const subdomain = isObject(sub.result) ? sub.result.subdomain : undefined;
  if (typeof subdomain !== 'string' || subdomain === '') throw unexpected(sub.call, 'a workers.dev subdomain');

  const script = `/workers/scripts/${workerName}`;
  const settings = await get(`${script}/settings`, true);
  if (!settings) return { subdomain, exists: false, vars: {}, secretNames: [] };
  const bindings = isObject(settings.result) ? objects(settings.result.bindings) : undefined;
  if (!bindings) throw unexpected(settings.call, 'a list of bindings');
  const vars: WorkerAccount['vars'] = {};
  for (const name of WORKER_VARS) {
    const value = bindings.find((b) => b.type === 'plain_text' && b.name === name)?.text;
    if (typeof value === 'string') vars[name] = value;
  }

  const secrets = await must(`${script}/secrets`);
  const secretNames = objects(secrets.result)?.map((s) => s.name);
  if (!secretNames?.every((n) => typeof n === 'string')) throw unexpected(secrets.call, 'a list of secret names');

  const deployments = await must(`${script}/deployments`);
  const latest = isObject(deployments.result) ? objects(deployments.result.deployments)?.[0] : undefined;
  if (typeof latest?.id !== 'string' || typeof latest.created_on !== 'string')
    throw unexpected(deployments.call, 'a latest deployment');

  return {
    subdomain,
    exists: true,
    vars,
    secretNames: secretNames.sort(),
    deployment: { id: latest.id, createdOn: latest.created_on },
  };
}
