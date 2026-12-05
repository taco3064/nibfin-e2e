// The installation of the collaborator's App on the Owner's account, changed as the admin who
// approves it or withdraws the approval (Proposal R5.57, R5.61). GitHub changes it for the account
// that administers the repository, so every call uses the Owner's client. The App's own key stays in
// the collaborator's Worker and is never used here.
import { INSTALLATION_VARIABLE } from '../../src/host/config.ts';
import type { Env } from '../../src/host/exec.ts';
import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import { message } from './check.ts';

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

const WHERE = `the number in the URL of the App's Configure page under Settings → Applications of the Owner's account`;

/** The configured installation id, or undefined when the variable is not set; another value than a positive integer throws. */
export function installationId(env: Env): number | undefined {
  const value = env[INSTALLATION_VARIABLE]?.trim();
  if (!value) return undefined;
  const id = /^[0-9]+$/.test(value) ? Number(value) : NaN;
  if (!positive(id))
    throw new Error(`${INSTALLATION_VARIABLE} is ${JSON.stringify(value.slice(0, 40))}, not a positive integer; next step: set it to ${WHERE}`);
  return id;
}

/** What the caller reports when the id is not set. */
export const NO_INSTALLATION_ID = `the variable ${INSTALLATION_VARIABLE} is not set; next step: set it to ${WHERE}`;

/** What a refusal can mean, by GitHub's status; a missing permission is answered with 403 or 404. */
const NEXT_STEP: Record<number, string> = {
  403: 'give E2E_OWNER_TOKEN the scope repo',
  404: `check that ${INSTALLATION_VARIABLE} is the installation of the collaborator's App, and that E2E_OWNER_TOKEN has the scope repo`,
  422: "set the installation of the collaborator's App to 'Only select repositories' with the private sandbox; GitHub refuses to remove an installation's last repository (documented for organizations), so if it is the only one, also select another repository of the Owner's that the scenarios do not use",
};

async function change(gh: GitHub, method: 'PUT' | 'DELETE', id: number, repo: string): Promise<void> {
  const what = method === 'PUT' ? 'adding' : 'removing';
  try {
    const { data } = await gh.rest<{ id?: unknown }>('GET', `/repos/${repo}`);
    if (!positive(data.id)) throw new Error(`GitHub GET /repos/${repo} gave no repository id`);
    // 304: the installation is already as wanted, so sending the call again changes nothing.
    await gh.rest(method, `/user/installations/${id}/repositories/${data.id}`, undefined, [304], { repeatable: true });
  } catch (error) {
    const next = error instanceof GitHubError ? NEXT_STEP[error.status] : undefined;
    throw new Error(
      `${what} ${repo} ${method === 'PUT' ? 'to' : 'from'} the installation of the collaborator's App failed: ${message(error)}${next ? `; next step: ${next}` : ''}`,
      { cause: error },
    );
  }
}

/** Adds the repository to the installation, which approves the collaborator there; an approved one stays as it is. */
export const approveApp = (gh: GitHub, id: number, repo: string): Promise<void> => change(gh, 'PUT', id, repo);

/** Removes the repository from the installation, which withdraws the approval. */
export const withdrawApp = (gh: GitHub, id: number, repo: string): Promise<void> => change(gh, 'DELETE', id, repo);
