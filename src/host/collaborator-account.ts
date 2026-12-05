// The collaborator's account of a manual run of the collaborator scenarios (Proposal R8.32): the gh
// login of the person who starts it. The token is only read, held in memory and never stored.
import { SANDBOX } from './config.ts';
import { createExec } from './exec.ts';
import type { Env, Exec, ExecResult } from './exec.ts';
import { DEFAULT_RESPONSE_TIMEOUT_MS, createGitHub, rootCause } from './github.ts';
import type { CollaboratorAccount, HostServices } from './services.ts';

/** The variables that gh prefers over its stored login (`gh help environment`). */
const TOKEN_VARIABLES: readonly string[] = ['GH_TOKEN', 'GITHUB_TOKEN'];

/** The scopes the collaborator's token needs: `repo` for the private sandbox, `gist` for gh-nibfin's Worker record. */
const SCOPES = ['repo', 'gist'] as const;

/** The test owner, who plays the Owner and so can never be the collaborator (Proposal R8.19, R8.32). */
const TEST_OWNER = SANDBOX.peer.split('/')[0] as string;

const LOGIN = 'next step: run `gh auth login` on this machine as the development account';

/** One `GET /user` as the token, with the whole body; the response headers carry its OAuth scopes. */
async function getUser(fetchImpl: typeof fetch, token: string): Promise<{ response: Response; body: string }> {
  const response = await fetchImpl('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'nibfin-e2e',
    },
    signal: AbortSignal.timeout(DEFAULT_RESPONSE_TIMEOUT_MS),
  });
  return { response, body: await response.text() };
}

/**
 * Reads the gh login for github.com with `gh auth token`, and who it is and its OAuth scopes with
 * one `GET /user`. An inherited `GH_TOKEN` or `GITHUB_TOKEN` is not taken for that login. Writes
 * nothing. Without a usable account it throws, naming the next step; no message holds the token.
 */
export async function readCollaboratorAccount(
  host: Pick<HostServices, 'env' | 'fetch' | 'log'>,
  execFor: (env: Env) => Exec = (env) => createExec(env, host.log),
): Promise<CollaboratorAccount> {
  const env = Object.fromEntries(Object.entries(host.env).filter(([k]) => !TOKEN_VARIABLES.includes(k.toUpperCase())));
  let r: ExecResult;
  try {
    r = await execFor(env)(['gh', 'auth', 'token', '--hostname', 'github.com']);
  } catch (error) {
    throw new Error(`the gh login on this machine cannot be read: ${(error as Error).message}; next step: install gh, then run \`gh auth login\` as the development account`, { cause: error });
  }
  const token = r.stdout.trim();
  // stdout can hold the token, so only stderr is quoted.
  if (r.code !== 0 || !token)
    throw new Error(
      `no gh login on this machine: gh auth token --hostname github.com exited ${r.code}: ${r.stderr.trim().slice(-1000) || 'no error output'}; ${LOGIN}`,
    );
  const hidden = (text: string) => text.replaceAll(token, '[redacted]');

  const answer = await getUser(host.fetch, token).catch((error: unknown) => {
    const root = rootCause(error);
    return hidden([root.code, root.message].filter(Boolean).join(' ') || String(error));
  });
  // Thrown without the rejection as its cause: that of an unusable header value quotes the token.
  if (typeof answer === 'string')
    throw new Error(`GitHub GET /user with the gh login's token got no response: ${answer}; check the network and run again, or ${LOGIN}`);
  const { response, body } = answer;
  let user: { login?: unknown; message?: unknown } = {};
  try {
    user = (JSON.parse(body) ?? {}) as typeof user;
  } catch {
    // A body that is no JSON is reported below, by the status or the missing login.
  }
  if (!response.ok)
    throw new Error(
      `GitHub GET /user with the gh login's token returned ${response.status}: ${hidden(typeof user.message === 'string' ? user.message : body.slice(0, 300) || 'no body')}; ${LOGIN}`,
    );

  const header = response.headers.get('x-oauth-scopes');
  const scopes = (header ?? '').split(',').map((s) => s.trim());
  const missing = SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length)
    throw new Error(
      `the gh login's token lacks the scope ${missing.join(' and ')}${header === null ? ' (GitHub reported no OAuth scopes for it)' : ''}; next step: run \`gh auth refresh -h github.com -s repo,gist\`, or for a token without OAuth scopes \`gh auth login\``,
    );

  const { login } = user;
  if (typeof login !== 'string' || !login) throw new Error(`GitHub GET /user returned no login for the gh login's token; ${LOGIN}`);
  if (login.toLowerCase() === TEST_OWNER.toLowerCase())
    throw new Error(
      `the gh login is ${login}, the test owner; next step: sign gh in as the development account (\`gh auth login\`), which must be a collaborator on ${SANDBOX.peer}, not its owner`,
    );
  return { login, token, github: createGitHub(() => token, host.fetch, undefined, { log: host.log }) };
}
