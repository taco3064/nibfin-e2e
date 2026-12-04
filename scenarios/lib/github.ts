import type { GitHub } from '../../src/host/github.ts';
import type { HostState, TaskDetail } from '../../src/host/hoststate.ts';
import type { RunContext } from '../../src/types.ts';
import { message } from './check.ts';
import type { NibfinHost } from './host-status.ts';
import type { MainReading } from './image.ts';
import type { ProviderRestart } from './runners.ts';

export interface Registration {
  id: number;
  name: string;
  status: string;
  busy: boolean;
  /** The runner's operating system as GitHub reports it (for example `Linux`). */
  os: string;
  labels: { name: string }[];
}

export interface Issue {
  number: number;
  id: number;
  node_id: string;
  created_at: string;
  labels: { name: string }[];
}

/** A scheduled task as one read saw it: its actions and trigger kinds, or why its detail could not be read. */
export interface TaskSeen {
  name: string;
  actions?: TaskDetail['actions'];
  triggers?: string[];
  error?: string;
}

/**
 * What the `nibfin` step saw on Windows right after `runner add`: the scheduled tasks new
 * against the host before it, the one among them that runs `podman machine start`
 * (Proposal R5.13), or why the task list could not be read.
 */
export interface StartTaskRecord {
  tasks: TaskSeen[];
  task?: TaskSeen;
  error?: string;
}

export interface NibfinFacts {
  commands: { args: string[]; code: number; stdout: string; stderr: string }[];
  /** The digest of the image nibfin-host runs, which `runner add` chose. */
  imageDigest: string;
  /**
   * GHCR `:main` read right before and right after `runner add`, which chooses the image, each as
   * its digest or the read's error; `after` is absent when runner add itself failed. Never required.
   */
  mainAtInit?: { before: MainReading; after?: MainReading };
  hostBefore: HostState;
  /** How many Runner slots the step added (`runner add claude --count <n>`). */
  runnerCount: number;
  /** The directory `runner add` ran in, which is in no Repository. */
  runnerAddDir?: string;
  /** Windows only; absent on Linux, and never required. */
  startTask?: StartTaskRecord;
  /** The settled switch of every slot to `scripted` before init; never required. */
  providerRestart?: ProviderRestart;
  /** nibfin-host as `status` reported it once the step was done; never required. */
  nibfinHost?: Pick<NibfinHost, 'name' | 'worker' | 'image' | 'service' | 'slots'>;
  /** The sandboxes nibfin-host's Worker lists as registered; never required. */
  registered?: string[];
}

/**
 * The number of Runner slots the `nibfin` step added, for callers that hold only the
 * facts reader (a kit). A missing or malformed count fails naming that cause, so no scenario
 * falls back to a guessed number.
 */
export function runnerCount(facts: RunContext['facts']): number {
  const n = facts('nibfin')?.runnerCount;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1)
    throw new Error('the nibfin provisioning step recorded no Runner count');
  return n;
}

/** The facts of the `nibfin` provisioning step; it passed, so they are complete. */
export function nibfinFacts(ctx: RunContext): NibfinFacts {
  const f = ctx.facts('nibfin') as Partial<NibfinFacts> | undefined;
  if (
    !f ||
    !Array.isArray(f.commands) ||
    typeof f.imageDigest !== 'string' ||
    !f.hostBefore
  ) {
    throw new Error('the nibfin provisioning step left no complete facts');
  }
  runnerCount(ctx.facts);
  return f as NibfinFacts;
}

const path = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export async function whoami(gh: GitHub): Promise<{ login: string; id: number }> {
  const { data } = await gh.rest<{ login: string; id: number }>('GET', '/user');
  return { login: data.login, id: data.id };
}

export const registrations = (gh: GitHub, repo: string) =>
  gh.list<Registration>(`/repos/${repo}/actions/runners`, 'runners');

export async function labelsOf(gh: GitHub, repo: string, n: number): Promise<string[]> {
  return (await gh.list<{ name: string }>(`/repos/${repo}/issues/${n}/labels`)).map((l) => l.name).sort();
}

export async function createIssue(
  gh: GitHub,
  repo: string,
  body: { title: string; body?: string; labels?: string[]; assignees?: string[] },
): Promise<Issue> {
  const { data } = await gh.rest<Issue>('POST', `/repos/${repo}/issues`, { body: 'nibfin-e2e fixture', ...body });
  return data;
}

export async function readFile(
  gh: GitHub,
  repo: string,
  file: string,
  ref = 'main',
): Promise<{ sha: string; text: string } | undefined> {
  const r = await gh.rest<{ sha: string; content: string }>(
    'GET',
    `/repos/${repo}/contents/${path(file)}?ref=${encodeURIComponent(ref)}`,
    undefined,
    [404],
  );
  if (r.status === 404) return undefined;
  return { sha: r.data.sha, text: Buffer.from(r.data.content, 'base64').toString('utf8') };
}

/** Creates or replaces a file on main with the Contents API. */
export async function putFile(gh: GitHub, repo: string, file: string, text: string, message: string): Promise<void> {
  const existing = await readFile(gh, repo, file);
  await gh.rest('PUT', `/repos/${repo}/contents/${path(file)}`, {
    message,
    content: Buffer.from(text, 'utf8').toString('base64'),
    branch: 'main',
    ...(existing ? { sha: existing.sha } : {}),
  });
}

/** Deletes a file from main; a missing file is already the result. */
export async function deleteFile(gh: GitHub, repo: string, file: string, message: string): Promise<void> {
  const existing = await readFile(gh, repo, file);
  if (!existing) return;
  await gh.rest('DELETE', `/repos/${repo}/contents/${path(file)}`, { message, sha: existing.sha, branch: 'main' });
}

export const openPulls = (gh: GitHub, repo: string) =>
  gh.list<{ number: number; merged_at: string | null; head: { sha: string; ref: string } }>(
    `/repos/${repo}/pulls?state=open`,
  );

/** The open pull requests and the branches of a repository at one moment. */
export interface RepoRefs {
  pulls: number[];
  branches: string[];
}

export async function repoRefs(gh: GitHub, repo: string): Promise<RepoRefs> {
  return {
    pulls: (await openPulls(gh, repo)).map((p) => p.number),
    branches: (await gh.list<{ name: string }>(`/repos/${repo}/branches`)).map((b) => b.name),
  };
}

/** The open pull requests and branches `now` has and `before` had not. */
export const addedRefs = (before: RepoRefs, now: RepoRefs): RepoRefs => ({
  pulls: now.pulls.filter((n) => !before.pulls.includes(n)),
  branches: now.branches.filter((b) => !before.branches.includes(b)),
});

/** Closing a pull request or deleting a branch again has no further effect, so a client with retry may resend it. */
const REPEATABLE = { repeatable: true } as const;

/**
 * Closes the open pull requests and deletes the branches (never `main`) that appeared since
 * `before`. It reads the repository itself, because whatever added them may have failed before a
 * check could see them. A failed close or delete does not stop the others, and no error status
 * counts as done: only the read afterwards decides. Returns each addition still there, with the
 * error of its close or delete.
 */
export async function removeAdded(gh: GitHub, repo: string, before: RepoRefs): Promise<string[]> {
  const errors = new Map<string, string>();
  const attempt = async (what: string, method: string, path: string, body?: unknown) => {
    try {
      await gh.rest(method, `/repos/${repo}/${path}`, body, [], REPEATABLE);
    } catch (error) {
      errors.set(what, message(error));
    }
  };
  const pull = (n: number) => `pull request #${n} is still open`;
  const branch = (b: string) => `branch ${b} still exists`;
  const added = async () => {
    const { pulls, branches } = addedRefs(before, await repoRefs(gh, repo));
    return { pulls, branches: branches.filter((b) => b !== 'main') };
  };
  const found = await added();
  for (const n of found.pulls) await attempt(pull(n), 'PATCH', `pulls/${n}`, { state: 'closed' });
  for (const b of found.branches) await attempt(branch(b), 'DELETE', `git/refs/heads/${path(b)}`);
  const left = await added();
  return [...left.pulls.map(pull), ...left.branches.map(branch)].map((what) => {
    const error = errors.get(what);
    return `${repo}: ${what}${error === undefined ? '' : ` (${error})`}`;
  });
}

export async function addLabels(gh: GitHub, repo: string, n: number, labels: string[]): Promise<void> {
  await gh.rest('POST', `/repos/${repo}/issues/${n}/labels`, { labels });
}

export async function removeLabel(gh: GitHub, repo: string, n: number, label: string): Promise<void> {
  await gh.rest('DELETE', `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(label)}`, undefined, [404]);
}

/** Parses a command's JSON stdout or throws with its start. */
export function json<T>(stdout: string, what: string): T {
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new Error(`${what} did not print JSON: ${stdout.trim().slice(0, 200)}`);
  }
}
