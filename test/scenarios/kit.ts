import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHub } from '../../src/host/github.ts';
import type { ExecOptions, ExecResult, Stream } from '../../src/host/exec.ts';
import type { Kit } from '../../scenarios/lib/kit.ts';
import type { RunContext } from '../../src/types.ts';
import { FakeGitHub, cleanRepo, fakeExec, fakeHostContext } from '../host/fakes.ts';
import { FakeNibfinHost, WORKER } from './nibfin-host.ts';
import { RECORD_DESCRIPTION, recordFileName } from '../../scenarios/lib/worker-gist.ts';

export const EXEC = 'o/exec';
export const PEER = 'o/peer';
export const BASE_TREE = 'base-tree';

/** A `podman events` stand-in: `emit` sends a line to every open stream. */
export function fakeStream() {
  const open = new Set<{ argv: string[]; onLine: (l: string) => void; close: () => void }>();
  const argvs: string[][] = [];
  const stream: Stream = (argv, onLine) => {
    argvs.push(argv);
    let close = () => {};
    const closed = new Promise<number>((r) => (close = () => r(0)));
    const entry = { argv, onLine, close };
    open.add(entry);
    return {
      stop: () => {
        open.delete(entry);
        close();
      },
      closed,
    };
  };
  /** Streams whose filters select this repository; which Issue counts is the watch's own check. */
  const watching = (repo: string) => [...open].filter((e) => e.argv.includes(`label=io.github.taco3064.nibfin.repo=${repo}`));
  return {
    stream,
    argvs,
    emit: (line: string) => [...open].forEach((e) => e.onLine(line)),
    emitFor: (repo: string, line: string) => watching(repo).forEach((e) => e.onLine(line)),
    watching,
    get open() {
      return open.size;
    },
  };
}

/** A fresh data home under the repository's ignored `.e2e-work/`, for nibfin-host's settings. */
export function testDataHome(): string {
  const root = join(fileURLToPath(new URL('../..', import.meta.url)), '.e2e-work', 'test-data');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'home-'));
}

/**
 * Two clean sandboxes whose main is the baseline tree, a connected nibfin-host with `runners` idle
 * slots (two unless given; the `nibfin` facts record the same count) on `provider` (`scripted`
 * unless given), and a kit over them. A command `respond` does not answer goes to that nibfin-host.
 */
export function setup(
  opts: {
    respond?: (argv: string[], o: ExecOptions) => Partial<ExecResult> | undefined;
    peerRulesets?: 'upgrade';
    runners?: number;
    provider?: string;
  } = {},
) {
  const runnerCount = opts.runners ?? 2;
  const dataHome = testDataHome();
  let clock = 0;
  const configHome = join(dataHome, 'config');
  const nibfin = new FakeNibfinHost({ dataHome, configHome, now: () => clock }).install({ [opts.provider ?? 'scripted']: runnerCount });
  const fake = new FakeGitHub();
  fake.trees.set(
    BASE_TREE,
    new Map([
      ['README.md', { mode: '100644', content: 'sandbox\n' }],
      ['.github/workflows/nibfin-issue.yml', { mode: '100644', content: 'on: issues\n' }],
    ]),
  );
  for (const name of [EXEC, PEER]) {
    const repo = cleanRepo(name === EXEC ? 'public' : 'private', BASE_TREE);
    repo.commits.set('c0', { tree: BASE_TREE, parents: [] });
    fake.repos.set(name, repo);
  }
  const peer = fake.repos.get(PEER) as ReturnType<typeof cleanRepo>;
  if (opts.peerRulesets) peer.rulesets = opts.peerRulesets;
  const exec = fakeExec((argv, o) => opts.respond?.(argv, o) ?? nibfin.respond(argv));
  const events = fakeStream();
  const logs: string[] = [];
  const controller = new AbortController();
  const kit: Kit = {
    github: createGitHub(() => 'tok', fake.fetch),
    exec: exec.exec,
    ghNibfin: (args) => exec.exec(['gh', 'nibfin', ...args]),
    stream: events.stream,
    fetch: fake.fetch,
    sandbox: { execution: EXEC, peer: PEER },
    platform: 'linux',
    workDir: join(tmpdir(), 'nibfin-e2e-test-work'),
    env: { HOME: '/tmp/none', XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome },
    log: (m) => logs.push(m),
    facts: (id) =>
      id === 'nibfin'
        ? {
            executionBaseline: { commit: 'c0', tree: BASE_TREE },
            peerBaseline: { commit: 'c0', tree: BASE_TREE },
            imageDigest: 'sha256:' + 'd'.repeat(64),
            runnerCount,
          }
        : undefined,
    secrets: () => ['sandbox-token-value', 'claude-token-value'],
    ghToken: () => 'sandbox-token-value',
    now: () => clock,
    sleep: async (ms) => {
      controller.signal.throwIfAborted();
      clock += ms;
    },
    signal: controller.signal,
  };
  const repo = (name: string) => fake.repos.get(name) as ReturnType<typeof cleanRepo>;
  // nibfin-host registers no GitHub runner; the scenarios not yet rewritten for it still read these.
  for (let id = 1; id <= runnerCount; id++)
    repo(EXEC).runners.push({ id, name: `myhost-1a2b3c4d-claude-${id}`, status: 'online', busy: false });
  /** Aborts the kit's signal, as the harness budget does at its work limit. */
  const abort = (reason = 'harness budget of 190 min ran out') => controller.abort(new Error(reason));
  return { fake, kit, calls: exec.calls, events, logs, repo, abort, nibfin };
}

/**
 * A scenario's context over the harness of `setup`, with the given facts of the `nibfin` step. It
 * waits on the real clock, so a test with a bounded wait runs it inside `withFastClock`.
 */
export function contextOf(h: ReturnType<typeof setup>, nibfinFacts: Record<string, unknown> = {}): RunContext {
  const work = testDataHome();
  return {
    ...fakeHostContext,
    sandbox: h.kit.sandbox,
    signal: h.kit.signal,
    github: h.kit.github,
    exec: h.kit.exec,
    ghNibfin: h.kit.ghNibfin,
    browserEnv: () => h.kit.env,
    workPath: (...parts) => join(work, ...parts),
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false },
    log: (m) => void h.logs.push(m),
    facts: (id) => (id === 'nibfin' ? { ...h.kit.facts(id), commands: [], hostBefore: { platform: 'linux' }, ...nibfinFacts } : undefined),
    defer: () => {},
    upcoming: () => [],
  };
}

/** Gives the fake user (id 1) the secret gist gh nibfin setup leaves, naming `workerUrl`. */
export function recordGist(h: Pick<ReturnType<typeof setup>, 'fake'>, workerUrl: string | undefined = WORKER) {
  const owner = { login: 'owner', id: 1 };
  const filename = recordFileName(owner.id);
  const content = JSON.stringify({ version: 1, owner: { ...owner, type: 'User' }, workerUrl, app: { clientId: 'Iv23li' } });
  h.fake.gists = [
    {
      id: 'g1',
      description: RECORD_DESCRIPTION,
      public: false,
      owner,
      created_at: '2026-11-30T10:00:00Z',
      files: { [filename]: { filename, content, truncated: false } },
    },
  ];
}

/** main's files in the fake, by path. */
export function mainFiles(
  h: ReturnType<typeof setup>,
  name: string,
): Map<string, { mode: string; content: string }> | undefined {
  const r = h.repo(name);
  const tree = r.commits.get(r.branches.get('main') ?? '')?.tree ?? '';
  return h.fake.trees.get(tree);
}
