// The staging App's installation on the Owner's account, changed as the admin who approves the
// collaborator's Repository or withdraws the approval (Proposal R5.57, R5.61). GitHub changes it for
// the account that administers the repository, so every call uses the Owner's client.
import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import { message } from './check.ts';

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** What a refusal can mean, by GitHub's status; a missing permission is answered with 403 or 404. */
const NEXT_STEP: Record<number, string> = {
  403: 'give E2E_OWNER_TOKEN the scope repo',
  404: "check that the installation id read from the Owner's gh nibfin status is the staging App's installation on the test owner's account, and that E2E_OWNER_TOKEN has the scope repo",
  422: "set the staging App's installation on the test owner's account to 'Only select repositories' with the private sandbox; GitHub refuses to remove an installation's last repository (documented for organizations), so if it is the only one, also select another repository of the Owner's that the scenarios do not use",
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
      `${what} ${repo} ${method === 'PUT' ? 'to' : 'from'} the staging App's installation on the test owner's account failed: ${message(error)}${next ? `; next step: ${next}` : ''}`,
      { cause: error },
    );
  }
}

/** Adds the repository to the installation, which approves the collaborator there; an approved one stays as it is. */
export const approveApp = (gh: GitHub, id: number, repo: string): Promise<void> => change(gh, 'PUT', id, repo);

/** Removes the repository from the installation, which withdraws the approval. */
export const withdrawApp = (gh: GitHub, id: number, repo: string): Promise<void> => change(gh, 'DELETE', id, repo);
