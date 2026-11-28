import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHub } from '../../src/host/github.ts';
import type { ExecOptions, ExecResult, Stream } from '../../src/host/exec.ts';
import type { Kit } from '../../scenarios/lib/kit.ts';
import { FakeGitHub, cleanRepo, fakeExec } from '../host/fakes.ts';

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
  /** Streams whose filters select this repository and Issue. */
  const watching = (repo: string, issue: number) =>
    [...open].filter(
      (e) =>
        e.argv.includes(`label=io.github.taco3064.nibfin.repo=${repo}`) &&
        e.argv.includes(`label=io.github.taco3064.nibfin.issue=${issue}`),
    );
  return {
    stream,
    argvs,
    emit: (line: string) => [...open].forEach((e) => e.onLine(line)),
    emitFor: (repo: string, issue: number, line: string) => watching(repo, issue).forEach((e) => e.onLine(line)),
    watching,
    get open() {
      return open.size;
    },
  };
}

export const runner = (id: number, slot: string, extra: { status?: string; busy?: boolean } = {}) => ({
  id,
  name: `myhost-1a2b3c4d-${slot}`,
  status: extra.status ?? 'online',
  busy: extra.busy ?? false,
});

/** A fresh data home under the repository's ignored `.e2e-work/`, for Runner slot directories. */
export function testDataHome(): string {
  const root = join(fileURLToPath(new URL('../..', import.meta.url)), '.e2e-work', 'test-data');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'home-'));
}

/** Writes a slot's `.env` under `dataHome` with the given provider line (none when null) and another line. */
export function writeSlotEnv(dataHome: string, slot: string, provider: string | null): string {
  const dir = join(dataHome, 'nibfin', 'runners', slot);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.env');
  writeFileSync(file, `RUNNER_NAME=${slot}\n${provider === null ? '' : `NIBFIN_PROVIDER=${provider}\n`}`);
  return file;
}

/**
 * Two clean sandboxes whose main is the baseline tree, `runners` idle Runners (two unless
 * given; the `nibfin` facts record the same count) whose `.env` files set `provider`
 * (`scripted` unless given), and a kit over them.
 */
export function setup(
  opts: {
    respond?: (argv: string[], o: ExecOptions) => Partial<ExecResult> | undefined;
    peerRulesets?: 'upgrade';
    runners?: number;
    provider?: string | null;
  } = {},
) {
  const runnerCount = opts.runners ?? 2;
  const dataHome = testDataHome();
  for (let i = 1; i <= runnerCount; i++)
    writeSlotEnv(dataHome, `claude-${i}`, opts.provider === undefined ? 'scripted' : opts.provider);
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
  const exec = fakeExec(opts.respond ?? (() => undefined));
  const events = fakeStream();
  const logs: string[] = [];
  let clock = 0;
  const controller = new AbortController();
  const kit: Kit = {
    github: createGitHub(() => 'tok', fake.fetch),
    exec: exec.exec,
    stream: events.stream,
    fetch: fake.fetch,
    sandbox: { execution: EXEC, peer: PEER },
    platform: 'linux',
    workDir: join(tmpdir(), 'nibfin-e2e-test-work'),
    env: { HOME: '/tmp/none', XDG_DATA_HOME: dataHome },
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
  for (let i = 1; i <= runnerCount; i++) repo(EXEC).runners.push(runner(i, `claude-${i}`));
  /** Aborts the kit's signal, as the harness budget does at its work limit. */
  const abort = (reason = 'harness budget of 190 min ran out') => controller.abort(new Error(reason));
  return { fake, kit, calls: exec.calls, events, logs, repo, abort, dataHome };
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
