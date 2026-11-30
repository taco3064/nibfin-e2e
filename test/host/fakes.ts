import { createHash } from 'node:crypto';
import { treeSha } from '../../src/host/sandbox.ts';
import type { Exec, ExecOptions, ExecResult, Running, Start, StartOptions } from '../../src/host/exec.ts';
import type { HostContext } from '../../src/types.ts';

export interface FakeRepo {
  settings: Record<string, unknown>;
  branches: Map<string, string>;
  commits: Map<string, { tree: string; parents: string[] }>;
  pulls: {
    number: number;
    state: string;
    head: { sha: string; ref?: string };
    merged?: boolean;
    files?: { filename: string; status: string; content: string }[];
  }[];
  issues: {
    number: number;
    node_id: string;
    state?: string;
    state_reason?: string;
    title?: string;
    labels?: string[];
    comments?: string[];
  }[];
  labels: string[];
  secrets: string[];
  variables: string[];
  /** Values of `variables` by name (missing means ''). */
  variableValues: Map<string, string>;
  keys: { id: number; title: string }[];
  runners: { id: number; name: string; status: string; busy?: boolean; os?: string }[];
  /** `'upgrade'` answers the rules API with GitHub's 403 for free private repositories. */
  rulesets: FakeRuleset[] | 'upgrade';
  tags: string[];
  /** Classic branch protection on main; unset means not protected, `'upgrade'` answers with GitHub's 403 for free private repositories. */
  protection?: Record<string, unknown> | 'upgrade';
  /** Paths present on main (for the init read-back). */
  mainFiles: Set<string>;
  /** Workflow runs; `completed` runs answer a cancel with 409. */
  runs: FakeRun[];
  /** Check runs by commit sha, oldest first; a test may change them between polls. */
  checkRuns?: Map<string, FakeCheckRun[]>;
  /** Commit statuses by commit sha, the latest per context. */
  statuses?: Map<string, { context: string; state: string }[]>;
}

export interface FakeCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app_id?: number;
}

/** Whether the ruleset entry is enforced: `active`, or no `enforcement` (as before enforcement was modelled). */
export const enforcing = (r: FakeRuleset) => r.enforcement === undefined || r.enforcement === 'active';

export interface FakeRun {
  id: number;
  name: string;
  status: string;
  jobs?: { name: string; status: string; runner_name: string | null; html_url: string }[];
}

/**
 * A ruleset; an entry without `enforcement` behaves as it did before enforcement was modelled
 * (it is enforced). Every entry covers main.
 */
export interface FakeRuleset {
  id: number;
  name: string;
  rules?: { type: string; parameters?: Record<string, unknown> }[];
  enforcement?: string;
  target?: string;
  conditions?: unknown;
  bypass_actors?: unknown[];
}

/** GitHub's refusal of a direct write to main under an active ruleset that requires the `test` check. */
export const RULE_VIOLATION = 'Repository rule violations found. Required status check "test" is expected.';

export function cleanRepo(visibility: string, tree: string): FakeRepo {
  return {
    settings: {
      visibility,
      default_branch: 'main',
      allow_merge_commit: true,
      allow_squash_merge: true,
      allow_rebase_merge: true,
      delete_branch_on_merge: false,
      pull_request_creation_policy: 'collaborators_only',
    },
    branches: new Map([['main', 'c0']]),
    commits: new Map([['c0', { tree, parents: [] }]]),
    pulls: [],
    issues: [],
    labels: [],
    secrets: [],
    variables: [],
    variableValues: new Map(),
    keys: [],
    runners: [],
    rulesets: [],
    tags: [],
    mainFiles: new Set(),
    runs: [],
  };
}

/** A rejection shaped like Node's on a dropped connection: `TypeError('fetch failed')` with the socket error in `cause`. */
const lostResponse = () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
  });

/** A GitHub REST/GraphQL fake behind `fetch`. Records every write as "METHOD path". */
export class FakeGitHub {
  repos = new Map<string, FakeRepo>();
  writes: string[] = [];
  auth: string[] = [];
  urls: string[] = [];
  /** "METHOD path" answered with this status and no effect (a 2xx status fakes a write that does not stick). */
  failures = new Map<string, number>();
  /** How many calls the "METHOD path" in `failures` answers with its status; after that it is removed. Unset means every call. */
  failureTimes = new Map<string, number>();
  /**
   * Repository full name → how many reads of `GET /repos/{repo}` after a PATCH that changes the
   * visibility still report the previous visibility, as while GitHub is applying the change
   * (`undefined`: every read). The PATCH itself applies at once.
   */
  visibilityLag = new Map<string, number | undefined>();
  private lagging = new Map<string, { previous: unknown; reads?: number }>();
  /**
   * Repository full name → how many list reads of `GET /repos/{repo}/issues` after a
   * deleteIssue still list the deleted Issue, as while GitHub's listing lags behind the
   * delete (`undefined`: every read). The delete itself applies at once, so a node read
   * already finds it gone.
   */
  issueListLag = new Map<string, number | undefined>();
  private deletedListed = new Map<string, { issue: { number: number; node_id: string }; reads?: number }[]>();
  /**
   * "METHOD path" that loses its response: fetch rejects like Node does on a dropped
   * socket (`UND_ERR_SOCKET`). With `applied` the write takes effect on the fake first.
   * `times` limits how many calls lose their response (unset means every call).
   */
  lost = new Map<string, { applied: boolean; times?: number }>();
  /** Trees by sha: path → mode and content. Trees built with `base_tree` start from one of these. */
  trees = new Map<string, Map<string, { mode: string; content: string }>>();
  /** Every GET path, decoded, and "POST /graphql" for each GraphQL query (not a mutation). */
  reads: string[] = [];
  /** Called on each accepted cancel or force-cancel, for example to finish the run and free its runner. */
  onCancel?: (repo: FakeRepo, runId: number, force: boolean) => void;
  /**
   * When it returns true, DELETE of the runner answers GitHub's "currently running a job" 422
   * even though the runner is listed idle, as GitHub does while it still counts a job on it.
   */
  refuseRunnerDelete?: (repo: FakeRepo, runner: FakeRepo['runners'][number]) => boolean;
  private n = 0;

  /** The required checks of enforced rulesets that have not passed on `sha`. */
  private unpassedChecks(repo: FakeRepo, sha: string): string[] {
    if (!Array.isArray(repo.rulesets)) return [];
    const contexts = repo.rulesets
      .filter(enforcing)
      .flatMap((r) => r.rules ?? [])
      .filter((rule) => rule.type === 'required_status_checks')
      .flatMap((rule) => (rule.parameters?.required_status_checks as { context: string }[] | undefined) ?? [])
      .map((c) => c.context);
    return contexts.filter((c) => !checkPassed(repo, sha, c));
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    this.urls.push(url.toString());
    this.auth.push(new Headers(init?.headers).get('authorization') ?? '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = decodeURIComponent(url.pathname);
    const graphqlQuery = path === '/graphql' && !/^\s*mutation\b/.test(String(body?.query ?? ''));
    if (graphqlQuery) this.reads.push(`${method} ${path}`);
    else if (method !== 'GET') this.writes.push(`${method} ${path}`);
    else this.reads.push(path);
    const lose = this.lost.get(`${method} ${path}`);
    if (lose && (lose.times === undefined || lose.times > 0)) {
      if (lose.times !== undefined) lose.times--;
      if (lose.applied) this.route(method, path, url.searchParams, body);
      throw lostResponse();
    }
    const key = `${method} ${path}`;
    const fail = this.failures.get(key);
    if (fail) {
      const times = this.failureTimes.get(key);
      if (times !== undefined && times <= 1) {
        this.failures.delete(key);
        this.failureTimes.delete(key);
      } else if (times !== undefined) this.failureTimes.set(key, times - 1);
      return json(fail, fail < 300 ? {} : { message: 'refused by fake' });
    }
    const name = /^\/repos\/([^/]+\/[^/]+)$/.exec(path)?.[1];
    const lag = name !== undefined && this.visibilityLag.has(name);
    const before = lag ? this.repos.get(name)?.settings.visibility : undefined;
    const out = this.route(method, path, url.searchParams, body);
    if (lag && method === 'PATCH' && body?.visibility !== undefined && body.visibility !== before)
      this.lagging.set(name, { previous: before, reads: this.visibilityLag.get(name) });
    const pending = lag && method === 'GET' ? this.lagging.get(name) : undefined;
    if (pending && (pending.reads === undefined || pending.reads > 0)) {
      if (pending.reads !== undefined) pending.reads--;
      return json(out.status, { ...(out.data as object), visibility: pending.previous });
    }
    if (Array.isArray(out.data) || (out.key && out.data)) {
      const page = Number(url.searchParams.get('page') ?? '1');
      const per = Number(url.searchParams.get('per_page') ?? '30');
      const items = (out.key ? (out.data as Record<string, unknown[]>)[out.key] : out.data) as unknown[];
      const slice = items.slice((page - 1) * per, page * per);
      return json(out.status, out.key ? { total_count: items.length, [out.key]: slice } : slice);
    }
    return json(out.status, out.data);
  };

  private route(
    method: string,
    path: string,
    q: URLSearchParams,
    body: Record<string, unknown> | undefined,
  ): { status: number; data: unknown; key?: string } {
    if (path === '/graphql') {
      const id = (body?.variables as { id: string }).id;
      if (/^\s*mutation\b/.test(String(body?.query ?? ''))) {
        for (const [name, repo] of this.repos) {
          const issue = repo.issues.find((i) => i.node_id === id);
          if (!issue) continue;
          repo.issues = repo.issues.filter((i) => i !== issue);
          if (this.issueListLag.has(name)) {
            const list = this.deletedListed.get(name) ?? [];
            list.push({ issue: { number: issue.number, node_id: issue.node_id }, reads: this.issueListLag.get(name) });
            this.deletedListed.set(name, list);
          }
        }
        return { status: 200, data: { data: { deleteIssue: { clientMutationId: null } } } };
      }
      // `node(id:)`: the Issue's node, or GitHub's answer for an id that no longer resolves.
      const found = [...this.repos.values()].some((r) => r.issues.some((i) => i.node_id === id));
      return found
        ? { status: 200, data: { data: { node: { id } } } }
        : {
            status: 200,
            data: {
              data: { node: null },
              errors: [{ type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${id}'` }],
            },
          };
    }
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const repo = m && this.repos.get(m[1] as string);
    if (!m || !repo) return { status: 404, data: { message: 'Not Found' } };
    const rest = m[2] ?? '';
    const ok = (data: unknown, key?: string) => ({ status: 200, data, key });
    const del = <T>(list: T[], match: (t: T) => boolean) => {
      const i = list.findIndex(match);
      if (i < 0) return { status: 404, data: { message: 'Not Found' } };
      list.splice(i, 1);
      return { status: 204, data: undefined };
    };
    let x: RegExpExecArray | null;
    if (rest === '')
      return method === 'PATCH' ? (Object.assign(repo.settings, body), ok(repo.settings)) : ok(repo.settings);
    if (rest === '/branches/main') {
      const sha = repo.branches.get('main');
      if (!sha) return { status: 404, data: { message: 'Branch not found' } };
      return ok({ commit: { sha, commit: { tree: { sha: repo.commits.get(sha)?.tree } } } });
    }
    if (rest === '/branches/main/protection') {
      if (repo.protection === 'upgrade')
        return {
          status: 403,
          data: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' },
        };
      if (method === 'PUT') return ok((repo.protection = { ...body }));
      if (repo.protection === undefined) return { status: 404, data: { message: 'Branch not protected' } };
      if (method === 'DELETE') return (delete repo.protection, { status: 204, data: undefined });
      return ok(repo.protection);
    }
    if (rest === '/branches') return ok([...repo.branches.keys()].map((name) => ({ name })));
    if (rest === '/issues' && method === 'POST') {
      const number = 1000 + ++this.n;
      repo.issues.push({
        number,
        node_id: `I${number}`,
        state: 'open',
        title: String(body?.title),
        labels: [...((body?.labels as string[]) ?? [])],
        comments: [],
      });
      return { status: 201, data: { number } };
    }
    if (rest === '/issues') {
      const state = q.get('state') ?? 'open';
      const prs = repo.pulls
        .filter((p) => state === 'all' || p.state === state)
        .map((p) => ({ number: p.number, node_id: `PR${p.number}`, pull_request: {} }));
      const issues = repo.issues
        .filter((i) => state === 'all' || (i.state ?? 'open') === state)
        .map(({ number, node_id }) => ({ number, node_id }));
      // Deleted Issues the lagging listing still shows; each page-1 read counts as one list read.
      const name = m[1] as string;
      const ghosts = (this.deletedListed.get(name) ?? []).filter((g) => g.reads === undefined || g.reads > 0);
      this.deletedListed.set(name, ghosts);
      if (state === 'all' || state === 'closed') issues.push(...ghosts.map((g) => g.issue));
      if ((q.get('page') ?? '1') === '1') for (const g of ghosts) if (g.reads !== undefined) g.reads--;
      return ok([...issues, ...prs]);
    }
    if ((x = /^\/issues\/(\d+)(\/labels|\/comments)?$/.exec(rest))) {
      const issue = repo.issues.find((i) => i.number === Number(x?.[1]));
      if (!issue) return { status: 404, data: { message: 'Not Found' } };
      if (x[2] === '/labels') {
        if (method === 'POST')
          issue.labels = [...new Set([...(issue.labels ?? []), ...((body?.labels as string[]) ?? [])])];
        return ok((issue.labels ?? []).map((name) => ({ name })));
      }
      // Comments are the Owner's, as Nibfin writes with the Owner's credential.
      if (x[2] === '/comments')
        return ok((issue.comments ?? []).map((b) => ({ body: b, user: { login: (m?.[1] ?? '').split('/')[0] } })));
      if (method === 'PATCH') Object.assign(issue, body);
      return ok(issue);
    }
    if (rest === '/pulls' && method === 'GET') {
      const head = q.get('head');
      return ok(
        repo.pulls
          .filter(
            (p) =>
              (q.get('state') === 'all' || p.state === q.get('state')) && (!head || head.endsWith(`:${p.head.ref}`)),
          )
          .map(({ number, head: h }) => ({ number, head: h })),
      );
    }
    if ((x = /^\/pulls\/(\d+)$/.exec(rest))) {
      const pr = repo.pulls.find((p) => p.number === Number(x?.[1]));
      if (pr && method === 'PATCH') pr.state = String(body?.state);
      return pr ? ok({ ...pr, merged: pr.merged ?? false }) : { status: 404, data: { message: 'Not Found' } };
    }
    if ((x = /^\/pulls\/(\d+)\/files$/.exec(rest))) {
      return ok(
        repo.pulls
          .find((p) => p.number === Number(x?.[1]))
          ?.files?.map(({ filename, status }) => ({ filename, status })) ?? [],
      );
    }
    if ((x = /^\/pulls\/(\d+)\/merge$/.exec(rest))) {
      const pr = repo.pulls.find((p) => p.number === Number(x?.[1]));
      if (!pr || body?.merge_method !== 'rebase' || body.sha !== pr.head.sha)
        return { status: 405, data: { message: 'not mergeable' } };
      const missing = this.unpassedChecks(repo, pr.head.sha);
      if (missing.length)
        return {
          status: 405,
          data: { message: `Repository rule violations found. Required status check "${missing[0]}" is expected.` },
        };
      pr.state = 'closed';
      for (const f of pr.files ?? []) repo.mainFiles.add(f.filename);
      const merged = `merge${pr.number}`;
      repo.commits.set(merged, { tree: `tree-${merged}`, parents: [repo.branches.get('main') ?? ''] });
      repo.branches.set('main', merged);
      return ok({ merged: true });
    }
    if ((x = /^\/contents\/(.+)$/.exec(rest))) {
      const file = x[1] as string;
      if (method === 'PUT' || method === 'DELETE') {
        if (body?.branch !== 'main') return { status: 422, data: { message: 'fake: only main is written' } };
        const required =
          Array.isArray(repo.rulesets) &&
          repo.rulesets.some(
            (r) => r.enforcement === 'active' && r.rules?.some((rule) => rule.type === 'required_status_checks'),
          );
        if (required) return { status: 409, data: { message: RULE_VIOLATION } };
        if (method === 'DELETE')
          return repo.mainFiles.delete(file) ? ok({ commit: {} }) : { status: 404, data: { message: 'Not Found' } };
        repo.mainFiles.add(file);
        return { status: 201, data: { content: { path: file } } };
      }
      if (q.get('ref') === 'main') {
        if (repo.mainFiles.has(file)) return ok({ content: '', sha: `blob-${file}` });
        // Otherwise a file of main's current commit, when the fake knows that commit's tree.
        const inTree = this.trees.get(repo.commits.get(repo.branches.get('main') ?? '')?.tree ?? '')?.get(file);
        return inTree
          ? ok({ content: Buffer.from(inTree.content).toString('base64'), sha: `blob-${file}` })
          : { status: 404, data: { message: 'Not Found' } };
      }
      const f = repo.pulls
        .flatMap((p) => (p.head.sha === q.get('ref') ? (p.files ?? []) : []))
        .find((ff) => ff.filename === file);
      return f
        ? ok({ content: Buffer.from(f.content).toString('base64') })
        : { status: 404, data: { message: 'Not Found' } };
    }
    if (rest === '/git/matching-refs/tags') return ok(repo.tags.map((t) => ({ ref: `refs/tags/${t}` })));
    if ((x = /^\/git\/refs\/tags\/(.+)$/.exec(rest)) && method === 'DELETE') return del(repo.tags, (t) => t === x?.[1]);
    if ((x = /^\/git\/refs\/heads\/(.+)$/.exec(rest))) {
      const name = x[1] as string;
      if (method === 'DELETE')
        return repo.branches.delete(name)
          ? { status: 204, data: undefined }
          : { status: 422, data: { message: 'Reference does not exist' } };
      const target = repo.commits.get(String(body?.sha));
      const pr =
        Array.isArray(repo.rulesets) &&
        repo.rulesets.find((r) => enforcing(r) && r.rules?.some((rule) => rule.type === 'pull_request'));
      if (name === 'main' && repo.protection !== undefined && repo.protection !== 'upgrade')
        return { status: 422, data: { message: 'Protected branch update failed for refs/heads/main.' } };
      if (name === 'main' && pr)
        return {
          status: 422,
          data: {
            message: `Repository rule violations found: changes must be made through a pull request (${pr.name})`,
          },
        };
      if (body?.force !== false || !target?.parents.includes(repo.branches.get(name) ?? ''))
        return { status: 422, data: { message: 'Update is not a fast forward' } };
      repo.branches.set(name, String(body?.sha));
      return ok({});
    }
    if ((x = /^\/git\/trees\/(.+)$/.exec(rest)) && method === 'GET') {
      const commit = repo.commits.get(repo.branches.get(x[1] as string) ?? '');
      const files = this.trees.get(commit?.tree ?? '');
      return files
        ? ok({ tree: [...files.keys()].map((path) => ({ path })) })
        : { status: 404, data: { message: 'Not Found' } };
    }
    if (rest === '/git/trees') {
      const baseSha = body?.base_tree as string | undefined;
      const base = baseSha === undefined ? new Map() : this.trees.get(baseSha);
      if (!base) return { status: 422, data: { message: 'base_tree is not a tree' } };
      const files = new Map(base);
      for (const e of body?.tree as { path: string; mode: string; content?: string; sha?: null }[]) {
        // As GitHub documents: `sha: null` deletes the path, and deleting a path the base lacks is an error.
        if (e.sha === null) {
          if (e.content !== undefined) return { status: 422, data: { message: 'fake: both sha and content' } };
          if (!files.delete(e.path)) return { status: 422, data: { message: `fake: ${e.path} is not in the base tree` } };
        } else files.set(e.path, { mode: e.mode, content: String(e.content) });
      }
      const sha = fakeTreeSha(files);
      this.trees.set(sha, files);
      return { status: 201, data: { sha } };
    }
    if (rest === '/git/commits') {
      const sha = `c${++this.n}`;
      repo.commits.set(sha, { tree: String(body?.tree), parents: body?.parents as string[] });
      return { status: 201, data: { sha } };
    }
    if (rest === '/labels') return ok(repo.labels.map((name) => ({ name })));
    if ((x = /^\/labels\/(.+)$/.exec(rest))) return del(repo.labels, (l) => l === x?.[1]);
    if (rest === '/actions/secrets') return ok({ secrets: repo.secrets.map((name) => ({ name })) }, 'secrets');
    if ((x = /^\/actions\/secrets\/(.+)$/.exec(rest))) return del(repo.secrets, (s) => s === x?.[1]);
    if (rest === '/actions/variables' && method === 'POST') {
      if (repo.variables.includes(String(body?.name))) return { status: 409, data: { message: 'Already exists' } };
      repo.variables.push(String(body?.name));
      repo.variableValues.set(String(body?.name), String(body?.value));
      return { status: 201, data: {} };
    }
    if (rest === '/actions/variables')
      return ok(
        { variables: repo.variables.map((name) => ({ name, value: repo.variableValues.get(name) ?? '' })) },
        'variables',
      );
    if ((x = /^\/actions\/variables\/(.+)$/.exec(rest)) && method === 'PATCH') {
      if (!repo.variables.includes(x[1] as string)) return { status: 404, data: { message: 'Not Found' } };
      repo.variableValues.set(x[1] as string, String(body?.value));
      return { status: 204, data: undefined };
    }
    if ((x = /^\/actions\/variables\/(.+)$/.exec(rest))) return del(repo.variables, (s) => s === x?.[1]);
    if (rest === '/keys') return ok(repo.keys);
    if ((x = /^\/keys\/(\d+)$/.exec(rest))) return del(repo.keys, (k) => k.id === Number(x?.[1]));
    if (rest === '/actions/runners') return ok({ runners: repo.runners }, 'runners');
    if ((x = /^\/actions\/runners\/(\d+)$/.exec(rest))) {
      const runner = repo.runners.find((r) => r.id === Number(x?.[1]));
      if (method === 'DELETE' && runner && (runner.busy || this.refuseRunnerDelete?.(repo, runner)))
        return {
          status: 422,
          data: { message: `Bad request - Runner ${runner.name} is currently running a job and cannot be deleted.` },
        };
      return del(repo.runners, (r) => r.id === Number(x?.[1]));
    }
    if (rest === '/actions/runs') {
      const status = q.get('status');
      return ok(
        {
          workflow_runs: repo.runs
            .filter((r) => !status || r.status === status)
            .map(({ id, name, status: st }) => ({ id, name, status: st })),
        },
        'workflow_runs',
      );
    }
    if ((x = /^\/actions\/runs\/(\d+)\/(cancel|force-cancel)$/.exec(rest)) && method === 'POST') {
      const run = repo.runs.find((r) => r.id === Number(x?.[1]));
      if (!run) return { status: 404, data: { message: 'Not Found' } };
      if (run.status === 'completed')
        return { status: 409, data: { message: 'Cannot cancel a workflow run that is completed.' } };
      this.onCancel?.(repo, run.id, x[2] === 'force-cancel');
      return { status: 202, data: {} };
    }
    if ((x = /^\/actions\/runs\/(\d+)$/.exec(rest)) && method === 'GET') {
      const run = repo.runs.find((r) => r.id === Number(x?.[1]));
      return run
        ? { status: 200, data: { id: run.id, name: run.name, status: run.status } }
        : { status: 404, data: { message: 'Not Found' } };
    }
    if ((x = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))) {
      const run = repo.runs.find((r) => r.id === Number(x?.[1]));
      return run ? ok({ jobs: run.jobs ?? [] }, 'jobs') : { status: 404, data: { message: 'Not Found' } };
    }
    if (rest === '/rules/branches/main' && method === 'GET') {
      if (repo.rulesets === 'upgrade')
        return {
          status: 403,
          data: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' },
        };
      return ok(
        repo.rulesets.filter(enforcing).flatMap((r) =>
          (r.rules ?? []).map((rule) => ({
            type: rule.type,
            ruleset_source_type: 'Repository',
            ruleset_source: m[1],
            ruleset_id: r.id,
            ...(rule.parameters ? { parameters: rule.parameters } : {}),
          })),
        ),
      );
    }
    if ((x = /^\/commits\/([^/]+)\/check-runs$/.exec(rest)) && method === 'GET') {
      const name = q.get('check_name');
      const app = q.get('app_id');
      const runs = (repo.checkRuns?.get(x[1] as string) ?? []).filter(
        (c) => (!name || c.name === name) && (!app || c.app_id === Number(app)),
      );
      return ok({ check_runs: runs }, 'check_runs');
    }
    if ((x = /^\/commits\/([^/]+)\/status$/.exec(rest)) && method === 'GET') {
      const statuses = repo.statuses?.get(x[1] as string) ?? [];
      return ok({ statuses });
    }
    if (rest === '/rulesets') {
      if (repo.rulesets === 'upgrade')
        return {
          status: 403,
          data: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' },
        };
      if (method === 'POST') {
        const created: FakeRuleset = {
          id: 500 + ++this.n,
          name: String(body?.name),
          rules: body?.rules as { type: string }[],
        };
        for (const k of ['enforcement', 'target', 'conditions', 'bypass_actors'] as const)
          if (body?.[k] !== undefined) Object.assign(created, { [k]: body[k] });
        repo.rulesets.push(created);
        return { status: 201, data: created };
      }
      return ok(repo.rulesets);
    }
    if ((x = /^\/rulesets\/(\d+)$/.exec(rest)) && Array.isArray(repo.rulesets)) {
      const found = repo.rulesets.find((r) => r.id === Number(x?.[1]));
      if (method === 'GET') return found ? ok(found) : { status: 404, data: { message: 'Not Found' } };
      if (method === 'PUT') {
        if (!found) return { status: 404, data: { message: 'Not Found' } };
        // Only the fields sent change: every field of GitHub's update body is optional.
        for (const [k, v] of Object.entries(body ?? {})) if (k !== 'id') Object.assign(found, { [k]: v });
        return ok(found);
      }
      return del(repo.rulesets, (r) => r.id === Number(x?.[1]));
    }
    return { status: 404, data: { message: `fake: no route ${method} ${rest}` } };
  }
}

/** Whether a check run or commit status for `context` on `sha` has passed, as GitHub judges a required check. */
function checkPassed(repo: FakeRepo, sha: string, context: string): boolean {
  const run = (repo.checkRuns?.get(sha) ?? []).filter((c) => c.name === context).at(-1);
  if (run?.status === 'completed' && ['success', 'neutral', 'skipped'].includes(run.conclusion ?? '')) return true;
  return (repo.statuses?.get(sha) ?? []).some((s) => s.context === context && s.state === 'success');
}

/** The tree sha the fake gives: git's own for regular files only, otherwise a stable stand-in. */
function fakeTreeSha(files: Map<string, { mode: string; content: string }>): string {
  const list = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
  if (list.every(([, f]) => f.mode === '100644'))
    return treeSha(list.map(([path, f]) => ({ path, content: Buffer.from(f.content) })));
  return 'L' + createHash('sha1').update(JSON.stringify(list)).digest('hex');
}

function json(status: number, data: unknown): Response {
  return new Response(status === 204 || data === undefined ? null : JSON.stringify(data), { status });
}

export interface Call {
  argv: string[];
  options: ExecOptions;
}

/**
 * Puts the process on a fast clock until the returned function is called: a poll-sized timer
 * (1 s to 60 s) fires at once and moves `Date.now` on by its length, so code on the real clock (a
 * scenario context's or a provisioning step's kit) passes its bounded remote waits, such as
 * the 10 s polls of the Runners settling after a restart, in no real time while their
 * deadlines still pass in clock time. Longer timers, such as a scenario's time limit, keep real time.
 */
export function installFastClock(): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const realNow = Date.now;
  let offset = 0;
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === 'number' && ms >= 1000 && ms <= 60_000) {
      offset += ms;
      ms = 0;
    }
    return realSetTimeout(cb, ms, ...args);
  }) as typeof setTimeout;
  Date.now = () => realNow() + offset;
  return () => {
    globalThis.setTimeout = realSetTimeout;
    Date.now = realNow;
  };
}

/** Runs `fn` on the fast clock of `installFastClock`, restoring the real one afterwards. */
export async function withFastClock<T>(fn: () => Promise<T>): Promise<T> {
  const restore = installFastClock();
  try {
    return await fn();
  } finally {
    restore();
  }
}

/** What a running Runner unit's `systemctl --user show` prints in the fakes unless a test answers otherwise. */
export const ACTIVE_UNIT =
  'ActiveState=active\nSubState=running\nNRestarts=0\nActiveEnterTimestamp=Mon 2026-11-30 03:00:20 UTC\n';

/**
 * The fakes' default answer to the Runner unit-state reads (`slotUnits`): every unit active
 * and running, on the host or, for the VM script that marks each unit, inside the podman machine.
 */
function unitDefault(argv: string[]): Partial<ExecResult> | undefined {
  if (argv[0] === 'systemctl' && argv[2] === 'show') return { stdout: ACTIVE_UNIT };
  const script = argv[0] === 'podman' && argv[2] === 'ssh' ? (argv[4] ?? '') : '';
  const slots = [...script.matchAll(/nibfin-e2e-unit '(claude-[0-9]+)'/g)].map((m) => m[1]);
  if (!slots.length) return undefined;
  return { stdout: slots.map((slot) => `nibfin-e2e-unit ${slot} 0\n${ACTIVE_UNIT}`).join('') };
}

/**
 * Records every call; `respond` answers by the joined argv (first match by prefix). A call it
 * does not answer exits 0 with no output, except the Runner unit-state reads (`unitDefault`).
 */
export function fakeExec(
  respond: (argv: string[], options: ExecOptions) => Partial<ExecResult> | undefined = () => undefined,
) {
  const calls: Call[] = [];
  const exec: Exec = async (argv, options = {}) => {
    calls.push({ argv, options });
    return { code: 0, stdout: '', stderr: '', ...(respond(argv, options) ?? unitDefault(argv)) };
  };
  return { exec, calls };
}

/** A started child that prints `output` at once and records when it is stopped. */
export function fakeRunning(output = ''): Running & { stops: number } {
  const r = {
    stops: 0,
    output: () => output,
    waitFor: async (pattern: RegExp) => {
      const m = new RegExp(pattern.source, pattern.flags.replace('g', '')).exec(output);
      if (!m) throw new Error(`fake child printed no ${pattern}`);
      return m;
    },
    stop: async () => {
      r.stops++;
      return { code: 0, stdout: output, stderr: '' };
    },
  };
  return r;
}

/** Records every start; `respond` gives the output of each child. */
export function fakeStart(respond: (argv: string[], options: StartOptions) => string = () => '') {
  const started: { argv: string[]; options: StartOptions; child: ReturnType<typeof fakeRunning> }[] = [];
  const start: Start = (argv, options = {}) => {
    const child = fakeRunning(respond(argv, options));
    started.push({ argv, options, child });
    return child;
  };
  return { start, started };
}

export const fakeHostContext: HostContext = {
  sandbox: { execution: 'o/exec', peer: 'o/peer' },
  signal: new AbortController().signal,
  executionDir: '/tmp/none',
  ghNibfin: async () => ({ code: 0, stdout: '', stderr: '' }),
  gh: async () => ({ code: 0, stdout: '', stderr: '' }),
  workPath: (...parts) => ['/tmp/none', ...parts].join('/'),
  claudeSettings: async () => undefined,
  github: {
    rest: async () => {
      throw new Error('no GitHub in this test');
    },
    list: async () => [],
    listByLink: async () => [],
    graphql: async () => {
      throw new Error('no GitHub in this test');
    },
    download: async () => {
      throw new Error('no GitHub in this test');
    },
    downloadBytes: async () => {
      throw new Error('no GitHub in this test');
    },
  },
  withExecutionVisibility: async (_v, fn) => fn(),
  startGhNibfin: () => fakeRunning(),
  start: () => fakeRunning(),
  exec: async () => ({ code: 0, stdout: '', stderr: '' }),
  workDir: () => '/tmp/none',
  browserEnv: () => ({}),
  secretValues: () => [],
  ownerLogin: async () => 'owner',
  ownerId: async () => 1,
  peer: () => {
    throw new Error('no collaborator in this test');
  },
};
