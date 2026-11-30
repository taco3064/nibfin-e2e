import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';

export interface FakeIssue {
  number: number;
  title: string;
  state: 'open' | 'closed';
  body: string;
  labels: string[];
  assignees: string[];
  pull_request?: boolean;
  updated_at: string;
  /** Defaults to `updated_at`. */
  created_at?: string;
  closed_at?: string;
  /** The author's login; defaults to the fake's `login`, the Owner. */
  user?: string;
  comments: { body: string; user: string; updated_at: string; created_at?: string; html_url: string }[];
}

export interface FakeJob {
  name: string;
  status: string;
  conclusion: string | null;
  runner_name: string | null;
  html_url: string;
  steps?: { name: string; conclusion: string | null }[];
}

/** One run in a workflow's run list (`/actions/workflows/{file}/runs`), newest first. */
export interface FakeWorkflowRun {
  id: number;
  event: string;
  status: string;
  conclusion: string | null;
  display_title: string;
  created_at: string;
  run_started_at: string;
  html_url?: string;
}

/** One artifact of a run; `bytes` is its zip archive, and `status` (other than 200) fails its download. */
export interface FakeArtifact {
  id: number;
  name: string;
  expired?: boolean;
  bytes?: Uint8Array;
  status?: number;
}

export interface FakePull {
  number: number;
  head: string;
  state: 'open' | 'closed';
  merged_at: string | null;
  base: string;
  files: { filename: string; status: string; previous_filename?: string }[];
}

/**
 * In-memory GitHub for the gate: Issues, comments, runs and jobs per repository. It records
 * every write and can throw before any call (`crash`) to simulate an interrupted run.
 */
export class FakeGate implements GitHub {
  login = 'taco3064';
  issues = new Map<string, FakeIssue[]>();
  runs = new Map<string, { created_at: string; run_attempt: number; display_title?: string; run_started_at?: string }>();
  jobs = new Map<string, FakeJob[]>();
  /** Pull requests per repository; every repository's default branch is `main`. */
  pulls = new Map<string, FakePull[]>();
  /** Runs per `<repo>/<workflow file>`, newest first. */
  workflowRuns = new Map<string, FakeWorkflowRun[]>();
  /** Artifacts per run id. */
  artifacts = new Map<string, FakeArtifact[]>();
  writes: string[] = [];
  reads: string[] = [];
  /** Throws before the call whose "METHOD path" (without query) matches, once. */
  crash?: { at: string; after?: number };
  /** Applied to a created Issue: simulates GitHub silently dropping labels or assignees. */
  dropOnCreate?: { labels?: boolean; assignees?: boolean };
  /** Calls ("METHOD path", without query) that fail with the given status, for unreadable Issues. */
  deny = new Map<string, number>();
  /** Repositories the timeline reports as private. */
  privateRepos = new Set<string>();
  /** Runs after a matching write succeeds, for example to close an Issue meanwhile. */
  afterWrite?: (method: string, path: string) => void;
  clock = Date.parse('2026-11-27T10:00:00Z');
  private seen = 0;

  repo(name: string): FakeIssue[] {
    let list = this.issues.get(name);
    if (!list) this.issues.set(name, (list = []));
    return list;
  }

  addIssue(repo: string, issue: Partial<FakeIssue> & { title: string }): FakeIssue {
    const list = this.repo(repo);
    const full: FakeIssue = {
      number: list.length + 1,
      state: 'open',
      body: '',
      labels: [],
      assignees: [],
      comments: [],
      updated_at: this.now(),
      ...issue,
    };
    list.push(full);
    return full;
  }

  addPull(repo: string, pull: Partial<FakePull> & { number: number; head: string }): FakePull {
    const full: FakePull = { state: 'closed', merged_at: '2026-11-27T08:00:00Z', base: 'main', files: [], ...pull };
    let list = this.pulls.get(repo);
    if (!list) this.pulls.set(repo, (list = []));
    list.push(full);
    return full;
  }

  now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private view(repo: string, i: FakeIssue) {
    return {
      number: i.number,
      title: i.title,
      state: i.state,
      body: i.body,
      html_url: `https://github.com/${repo}/issues/${i.number}`,
      labels: i.labels.map((name) => ({ name })),
      assignees: i.assignees.map((login) => ({ login })),
      updated_at: i.updated_at,
      created_at: i.created_at ?? i.updated_at,
      user: { login: i.user ?? this.login },
      comments: i.comments.length,
      ...(i.closed_at ? { closed_at: i.closed_at } : {}),
      ...(i.pull_request ? { pull_request: {} } : {}),
    };
  }

  /**
   * Cross-reference events for an Issue: one for every Issue in any fake repository whose body
   * contains its URL (not followed by a digit), as GitHub records a mention in a body.
   */
  private timeline(repo: string, n: number) {
    if (!this.repo(repo).some((i) => i.number === n)) {
      throw new GitHubError('GET', `/repos/${repo}/issues/${n}/timeline`, 404, 'Not Found');
    }
    const url = `https://github.com/${repo}/issues/${n}`.toLowerCase();
    const mentions = (body: string) => {
      const text = body.toLowerCase();
      for (let at = text.indexOf(url); at >= 0; at = text.indexOf(url, at + 1)) {
        if (!/\d/.test(text[at + url.length] ?? '')) return true;
      }
      return false;
    };
    return [...this.issues].flatMap(([name, list]) =>
      list
        .filter((i) => mentions(i.body) && !(name === repo && i.number === n))
        .map((i) => ({
          event: 'cross-referenced',
          source: {
            type: 'issue',
            issue: {
              ...this.view(name, i),
              repository: {
                full_name: name,
                private: this.privateRepos.has(name),
                owner: { login: name.split('/')[0] },
              },
            },
          },
        })),
    );
  }

  private route(method: string, full: string, body: Record<string, unknown> | undefined): unknown {
    const url = new URL('https://api.example' + full);
    const path = url.pathname;
    const q = url.searchParams;
    const key = `${method} ${path}`;
    if (method === 'GET') this.reads.push(full);
    if (this.crash && this.crash.at === key) {
      if ((this.crash.after ?? 0) <= this.seen++) {
        this.crash = undefined;
        throw new Error(`simulated crash before ${key}`);
      }
    }
    const denied = this.deny.get(key);
    if (denied) throw new GitHubError(method, path, denied, 'Denied by the fake');
    if (key === 'GET /user') return { login: this.login };
    let m = /^\/repos\/([^/]+\/[^/]+\/actions\/workflows\/[^/]+)\/runs$/.exec(path);
    if (m && method === 'GET') {
      const key = (m[1] as string).replace('/actions/workflows', '');
      const event = q.get('event');
      const status = q.get('status');
      // `created` supports the `>=<time>` and `><time>` forms the gate uses.
      const created = /^(>=?)(.+)$/.exec(q.get('created') ?? '');
      const from = created ? Date.parse(created[2] as string) : NaN;
      const all = (this.workflowRuns.get(key) ?? []).filter(
        (r) =>
          (!event || r.event === event) &&
          (!status || r.status === status) &&
          (!created ||
            (created[1] === '>=' ? Date.parse(r.created_at) >= from : Date.parse(r.created_at) > from)),
      );
      const per = Number(q.get('per_page') ?? '30');
      const page = Number(q.get('page') ?? '1');
      return { total_count: all.length, workflow_runs: all.slice((page - 1) * per, page * per) };
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/artifacts$/.exec(path);
    if (m && method === 'GET') {
      const list = this.artifacts.get(m[2] as string) ?? [];
      return {
        total_count: list.length,
        artifacts: list.map((a) => ({
          id: a.id,
          name: a.name,
          expired: a.expired === true,
          archive_download_url: `https://api.example/repos/${m?.[1]}/actions/artifacts/${a.id}/zip`,
        })),
      };
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(\/jobs)?$/.exec(path);
    if (m && method === 'GET') {
      const run = this.runs.get(m[2] as string);
      if (m[3] && this.jobs.has(m[2] as string)) return { total_count: 0, jobs: this.jobs.get(m[2] as string) };
      if (!run) throw new GitHubError(method, path, 404, 'Not Found');
      return m[3] ? { total_count: 0, jobs: this.jobs.get(m[2] as string) ?? [] } : run;
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/pulls(?:\/(\d+)\/files)?$/.exec(path);
    if (m && method === 'GET') {
      const repo = m[1] as string;
      const list = this.pulls.get(repo) ?? [];
      if (m[2]) {
        const pull = list.find((p) => p.number === Number(m?.[2]));
        if (!pull) throw new GitHubError(method, path, 404, 'Not Found');
        return pull.files;
      }
      const state = q.get('state') ?? 'open';
      const head = q.get('head');
      const owner = repo.split('/')[0];
      return list
        .filter((p) => (state === 'all' || p.state === state) && (!head || head === `${owner}:${p.head}`))
        .map((p) => ({
          number: p.number,
          html_url: `https://github.com/${repo}/pull/${p.number}`,
          state: p.state,
          merged_at: p.merged_at,
          base: { ref: p.base, repo: { default_branch: 'main' } },
        }));
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/timeline$/.exec(path);
    if (m && method === 'GET') return this.timeline(m[1] as string, Number(m[2]));
    m = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?(\/comments)?$/.exec(path);
    if (!m) throw new GitHubError(method, path, 404, 'Not Found');
    const repo = m[1] as string;
    const list = this.repo(repo);
    const n = m[2] ? Number(m[2]) : undefined;
    const issue = n === undefined ? undefined : list.find((i) => i.number === n);
    if (n !== undefined && !issue) throw new GitHubError(method, path, 404, 'Not Found');
    if (method !== 'GET') this.writes.push(`${method} ${path}`);
    if (method === 'GET' && n === undefined) {
      const state = q.get('state') ?? 'open';
      const labels = (q.get('labels') ?? '').split(',').filter(Boolean);
      const since = q.get('since');
      let out = list.filter(
        (i) =>
          (state === 'all' || i.state === state) &&
          labels.every((l) => i.labels.includes(l)) &&
          (!since || i.updated_at >= since),
      );
      if (q.get('sort') === 'updated')
        out = [...out].sort(
          (a, b) => (q.get('direction') === 'asc' ? 1 : -1) * a.updated_at.localeCompare(b.updated_at),
        );
      else out = [...out].sort((a, b) => b.number - a.number);
      return out.map((i) => this.view(repo, i));
    }
    if (method === 'GET' && issue && !m[3]) return this.view(repo, issue);
    if (method === 'GET' && issue && m[3]) {
      const since = q.get('since');
      return issue.comments
        .filter((c) => !since || c.updated_at >= since)
        .map((c) => ({
          body: c.body,
          user: { login: c.user },
          html_url: c.html_url,
          updated_at: c.updated_at,
          created_at: c.created_at ?? c.updated_at,
        }));
    }
    if (method === 'POST' && n === undefined) {
      const created = this.addIssue(repo, {
        title: body?.title as string,
        body: body?.body as string,
        labels: this.dropOnCreate?.labels ? [] : (body?.labels as string[]),
        assignees: this.dropOnCreate?.assignees ? [] : (body?.assignees as string[]),
      });
      return this.view(repo, created);
    }
    if (method === 'POST' && issue && m[3]) {
      const c = {
        body: body?.body as string,
        user: this.login,
        updated_at: this.now(),
        html_url: `https://github.com/${repo}/issues/${issue.number}#c${issue.comments.length + 1}`,
      };
      issue.comments.push(c);
      issue.updated_at = c.updated_at;
      return c;
    }
    if (method === 'PATCH' && issue) {
      if (typeof body?.body === 'string') issue.body = body.body;
      issue.updated_at = this.now();
      return this.view(repo, issue);
    }
    throw new GitHubError(method, path, 404, 'Not Found');
  }

  async rest<T>(method: string, path: string, body?: unknown) {
    const data = this.route(method, path, body as Record<string, unknown> | undefined);
    if (method !== 'GET') this.afterWrite?.(method, path);
    const url = new URL('https://api.example' + path);
    const page = Number(url.searchParams.get('page') ?? '1');
    if (Array.isArray(data) && url.searchParams.has('per_page')) {
      const per = Number(url.searchParams.get('per_page'));
      return { status: 200, data: data.slice((page - 1) * per, page * per) as T };
    }
    return { status: 200, data: data as T };
  }

  async list<T>(path: string, key?: string) {
    const data = this.route('GET', path, undefined);
    const items = key ? (data as Record<string, unknown>)[key] : data;
    if (!Array.isArray(items)) throw new Error(`GitHub GET ${path}: expected a list`);
    return items as T[];
  }

  async listByLink<T>(): Promise<T[]> {
    throw new Error('not used by the gate');
  }

  async graphql<T>(): Promise<T> {
    throw new Error('not used by the gate');
  }

  async download(): Promise<{ status: number; text: string }> {
    throw new Error('not used by the gate');
  }

  async downloadBytes(path: string, allow: number[] = []): Promise<{ status: number; bytes: Uint8Array }> {
    this.reads.push(path);
    const denied = this.deny.get(`GET ${path}`);
    if (denied) throw new GitHubError('GET', path, denied, 'Denied by the fake');
    const id = Number(/^\/repos\/[^/]+\/[^/]+\/actions\/artifacts\/(\d+)\/zip$/.exec(path)?.[1]);
    const artifact = [...this.artifacts.values()].flat().find((a) => a.id === id);
    if (!artifact) throw new GitHubError('GET', path, 404, 'Not Found');
    const status = artifact.status ?? (artifact.expired ? 410 : 200);
    if (status !== 200 && !allow.includes(status)) throw new GitHubError('GET', path, status, 'Artifact download failed');
    return { status, bytes: artifact.bytes ?? new Uint8Array() };
  }
}
