import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crossCheck, loadMap, validateRegistry } from '../coverage.ts';
import { E2E_REPO, requireEnv } from '../host/config.ts';
import type { Env } from '../host/exec.ts';
import { createGitHub } from '../host/github.ts';
import type { GitHub } from '../host/github.ts';
import { select } from '../select.ts';
import type { MapEntry, ProvisioningStep, Scenario } from '../types.ts';
import type { SourceFile } from './changes.ts';
import { createGhcr } from './ghcr.ts';
import { VERIFY_STATUS_CONTEXT, parseCommitRef, parseIssueRef, verifiedAt } from './impact.ts';
import type { CommitRef } from './impact.ts';
import { walkInterrupted } from './interrupted.ts';
import { ReleaseError, checkRelease, publish, redact, releaseSummary, validateAssets } from './release.ts';
import { retestHistory } from './retest.ts';
import { makePlan } from './plan.ts';
import type { PlanRequest } from './plan.ts';
import type { Decision } from './decisions.ts';
import { report } from './report.ts';
import type { ResultFile, RunEnv } from './report.ts';

export interface GateDeps {
  env: Env;
  /**
   * The client for the Owner's `NIBFIN_GITHUB_TOKEN`; created only after the input is valid.
   * With `reads`, rate-limited reads wait (at most `SELECT_MAX_WAIT_MS`) and reads that get no
   * response are retried, each logged through `reads.log`; only `select` asks for this.
   */
  github(token: () => string, reads?: { log(line: string): void }): GitHub;
  loadMap(): { entries: MapEntry[]; errors: string[] };
  scenarios: Scenario[];
  steps: ProvisioningStep[];
  readFile(path: string): string;
  /** Writes `text` to `path`, replacing the file; used only for `report --requests-out`. */
  writeFile(path: string, text: string): void;
  /** Every `*.json` file under a directory, recursively. */
  readResults(dir: string): ResultFile[];
  /** The checkout's `scenarios/**` `*.ts` files, by repository path; read only for a nibfin-e2e Issue's changed scenarios. */
  sources(): SourceFile[];
  stdout(text: string): void;
  stderr(text: string): void;
  /** The `--assets` directory's entries and file bytes; read only by `release`. */
  assets?: { list(dir: string): { name: string; file: boolean }[]; read(path: string): Uint8Array };
  /** The `fetch` for GHCR and the asset upload; defaults to the global one. */
  fetch?: typeof fetch;
  /** The time `select` reads the failure history at, in epoch ms; defaults to `Date.now`. */
  now?: () => number;
}

/** How long one `select` read may wait for the rate limit: below the 10-minute select job timeout. */
export const SELECT_MAX_WAIT_MS = 5 * 60_000;

/** The requests a retest can be planned as. */
type RetestRequest = Extract<PlanRequest, { mode: 'delivered' | 'delivered-since' }>;

/** How far before a commit's verification the `--verified` fallback collects delivered Issues. */
const VERIFIED_FALLBACK_MS = 24 * 60 * 60_000;

/** An ISO 8601 UTC time, as `--delivered-since` accepts it. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export const USAGE = `usage: npm run gate -- <subcommand>
  select (--delivered <owner/repo>#<n> [--since-last-retest] | --verified <owner/repo>@<sha> --since-last-retest
          | --delivered-since <YYYY-MM-DDTHH:MM:SSZ> | --rule R<s>.<n> ... --section <n> ... | --all [--real-ai])
  report [--plan <path>] --results <dir> [--requests-out <file>]
  report --leg --results <dir> [--requests-out <file>]
  release-check --run <run id> --version vX.Y.Z
  release --run <run id> --version vX.Y.Z --assets <dir>`;

/**
 * Runs one gate subcommand: 0 ok; 1 a failure, a selected gap, a failed `--requests-out` write, no
 * usable plan, a failed coverage or release check in an `--all` run, or a failed GitHub read (with
 * `--leg`: only the leg's own failures, a failed requests-file write or a failed GitHub read); 2 usage
 * or input error. Only `release` writes (to gh-nibfin, nibfin-core and GHCR), and only when its job runs
 * after the Owner's approval; `release-check` and the others write nothing to GitHub. `release-check`
 * and `release` exit 1 when a check, a write or the read-back fails.
 */
export async function main(argv: string[], deps: GateDeps): Promise<number> {
  const print = (doc: unknown) => deps.stdout(JSON.stringify(doc, null, 2) + '\n');
  const fail = (kind: 'usage' | 'validation' | 'github', messages: string[], code = 2) => {
    for (const m of messages) deps.stderr(`${kind} error: ${m}\n`);
    if (kind === 'usage') deps.stderr(USAGE + '\n');
    print({ error: { kind, messages } });
    return code;
  };
  const [sub, ...rest] = argv;
  const options = {
    select: {
      delivered: { type: 'string' },
      verified: { type: 'string' },
      'delivered-since': { type: 'string' },
      'since-last-retest': { type: 'boolean' },
      rule: { type: 'string', multiple: true },
      section: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      'real-ai': { type: 'boolean' },
    },
    report: {
      plan: { type: 'string' },
      results: { type: 'string' },
      leg: { type: 'boolean' },
      'requests-out': { type: 'string' },
    },
    'release-check': { run: { type: 'string' }, version: { type: 'string' } },
    release: { run: { type: 'string' }, version: { type: 'string' }, assets: { type: 'string' } },
  } as const;
  if (sub !== 'select' && sub !== 'report' && sub !== 'release-check' && sub !== 'release')
    return fail('usage', [`unknown subcommand ${JSON.stringify(sub ?? '')}`]);
  let values: Record<string, string | string[] | boolean | undefined>;
  try {
    values = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: options[sub] as NonNullable<Parameters<typeof parseArgs>[0]>['options'],
    }).values as typeof values;
  } catch (error) {
    return fail('usage', [(error as Error).message]);
  }

  const map = deps.loadMap();
  const invalid = [...map.errors, ...validateRegistry(deps.scenarios, deps.steps)];
  if (!invalid.length) invalid.push(...crossCheck(map.entries, deps.scenarios));
  if (invalid.length) return fail('validation', invalid);

  const usage: string[] = [];
  let token: string | undefined;
  try {
    token = requireEnv(deps.env, 'NIBFIN_GITHUB_TOKEN');
  } catch (error) {
    usage.push((error as Error).message);
  }
  const gh = () => deps.github(() => requireEnv(deps.env, 'NIBFIN_GITHUB_TOKEN'));
  const selectGh = () =>
    deps.github(() => requireEnv(deps.env, 'NIBFIN_GITHUB_TOKEN'), { log: (line) => deps.stderr(line + '\n') });

  if (sub === 'release-check' || sub === 'release') {
    const run = values.run as string | undefined;
    const version = values.version as string | undefined;
    const assetsDir = values.assets as string | undefined;
    if (run === undefined || !/^[1-9]\d*$/.test(run)) usage.push('--run needs a run id of nibfin-e2e');
    if (version === undefined || version.trim() === '') usage.push('--version needs a version such as v1.2.3');
    if (sub === 'release' && (assetsDir === undefined || assetsDir.trim() === '')) usage.push('release needs --assets <dir>');
    if (sub === 'release' && !deps.assets) usage.push('release has no assets reader');
    const secrets: string[] = token === undefined ? [] : [token];
    let releaseToken: string | undefined;
    let ghcrToken: string | undefined;
    if (sub === 'release') {
      for (const name of ['RELEASE_GITHUB_TOKEN', 'RELEASE_GHCR_TOKEN'] as const) {
        try {
          const value = requireEnv(deps.env, name);
          secrets.push(value);
          if (name === 'RELEASE_GITHUB_TOKEN') releaseToken = value;
          else ghcrToken = value;
        } catch (error) {
          usage.push((error as Error).message);
        }
      }
    }
    if (usage.length || run === undefined || version === undefined || token === undefined) return fail('usage', usage);
    const out = (doc: unknown) => deps.stdout(redact(JSON.stringify(doc, null, 2), secrets) + '\n');
    const title = sub === 'release' ? 'Release' : 'Release check';
    const registry = { entries: map.entries, scenarios: deps.scenarios, steps: deps.steps };
    const ghcr = createGhcr(deps.fetch ?? fetch);
    try {
      const e2e = gh();
      const repos = sub === 'release' ? deps.github(() => requireEnv(deps.env, 'RELEASE_GITHUB_TOKEN')) : e2e;
      const checked = await checkRelease({ e2e, repos, ghcr, seesDrafts: sub === 'release', registry, run, version });
      if (sub === 'release-check') {
        const doc = { evidence: checked.evidence, decisions: checked.decisions };
        out({ ...doc, summary: releaseSummary(title, doc) });
        return 0;
      }
      const assets = validateAssets(
        (() => {
          try {
            return deps.assets?.list(assetsDir as string) ?? [];
          } catch (error) {
            return (error as Error).message;
          }
        })(),
        version,
        (name) => (deps.assets as NonNullable<GateDeps['assets']>).read(join(assetsDir as string, name)),
      );
      const done = await publish({
        e2e,
        repos,
        ghcr,
        seesDrafts: true,
        registry,
        run,
        version,
        checked,
        assets,
        ghcrPassword: ghcrToken as string,
        releaseToken: releaseToken as string,
        fetch: deps.fetch ?? fetch,
      });
      out({ ...done, summary: releaseSummary(title, done) });
      return 0;
    } catch (error) {
      const failure = error instanceof ReleaseError ? error : new ReleaseError((error as Error).message);
      const doc = { error: { kind: 'release', message: failure.message }, written: failure.written, decisions: failure.decisions };
      deps.stderr(redact(`release error: ${failure.message}\n`, secrets));
      if (failure.written.length) deps.stderr(redact(`written before the failure: ${failure.written.join('; ')}\n`, secrets));
      out({ ...doc, summary: releaseSummary(title, { decisions: failure.decisions, written: failure.written, error: failure.message }) });
      return 1;
    }
  }

  if (sub === 'select') {
    const rules = (values.rule as string[] | undefined) ?? [];
    const sections = (values.section as string[] | undefined) ?? [];
    const delivered = values.delivered as string | undefined;
    const verified = values.verified as string | undefined;
    const since = values['delivered-since'] as string | undefined;
    const sinceLast = values['since-last-retest'] === true;
    const modes = [
      delivered !== undefined,
      verified !== undefined,
      since !== undefined,
      values.all === true,
      rules.length + sections.length > 0,
    ].filter(Boolean).length;
    let request: PlanRequest | undefined;
    /** The commit of `--verified`; its request is built from the retest history below. */
    let commit: CommitRef | undefined;
    const realAi = values['real-ai'] === true;
    if (sinceLast && delivered === undefined && verified === undefined)
      usage.push('--since-last-retest needs --delivered <owner/repo>#<n> or --verified <owner/repo>@<sha>');
    if (verified !== undefined && !sinceLast) usage.push('--verified needs --since-last-retest');
    if (realAi && values.all !== true)
      usage.push(
        '--real-ai needs --all: only a full run uses real AI (Proposal R8.27); retests and rule or section runs never do',
      );
    if (modes !== 1)
      usage.push(
        'select needs exactly one of --delivered, --verified, --delivered-since, --all or a --rule/--section selection',
      );
    else if (delivered !== undefined) {
      const ref = parseIssueRef(delivered);
      if ('error' in ref) usage.push(ref.error);
      else request = { mode: 'delivered', ref };
    } else if (verified !== undefined) {
      const ref = parseCommitRef(verified);
      if ('error' in ref) usage.push(ref.error);
      else commit = ref;
    } else if (since !== undefined) {
      if (!ISO_UTC.test(since) || Number.isNaN(Date.parse(since)))
        usage.push(`--delivered-since ${since}: expected an ISO 8601 UTC time such as 2026-11-28T00:00:00Z`);
      else request = { mode: 'delivered-since', since };
    } else if (values.all) request = { mode: 'all', realAi };
    else {
      request = { mode: 'select', rules, sections };
      usage.push(...select(map.entries, deps.scenarios, { all: false, rules, sections }).errors);
    }
    if (usage.length || (!request && !commit) || token === undefined) return fail('usage', usage);
    try {
      const client = selectGh();
      // What a retest is planned from: the delivered Issue or the verified commit.
      const seed = commit ?? (sinceLast && request?.mode === 'delivered' ? request.ref : undefined);
      if (seed) {
        const registry = { entries: map.entries, scenarios: deps.scenarios, steps: deps.steps };
        const history = await retestHistory(client, deps.env.GITHUB_RUN_ID, registry);
        const start = history.last;
        const ref = 'sha' in seed ? `${seed.repo}@${seed.sha}` : `${seed.repo}#${seed.number}`;
        // A completed run that did not test its selection is not the baseline; it is walked like an interrupted run.
        const passedOver = history.interrupted.flatMap((run) =>
          run.passedOver === undefined
            ? []
            : [
                {
                  subject: `retest run ${run.url}`,
                  decision: 'not the baseline',
                  reason: `completed without testing its selection: ${run.passedOver}`,
                },
              ],
        );
        // Without a baseline: the delivered Issue alone, or what the commit's repository delivered before it was verified.
        const withoutBaseline = async (): Promise<RetestRequest> =>
          'sha' in seed
            ? verifiedFallback(client, seed, (deps.now ?? Date.now)(), passedOver)
            : {
                mode: 'delivered',
                ref: seed,
                preface: [
                  {
                    subject: 'since',
                    decision: `only ${ref}`,
                    reason: '--since-last-retest: no completed, non-cancelled retest run that tested its selection was found',
                  },
                  ...passedOver,
                ],
              };
        const plain: RetestRequest = start
          ? {
              mode: 'delivered-since',
              since: start,
              preface: [
                {
                  subject: 'since',
                  decision: start,
                  reason: `--since-last-retest for ${ref}: the newest completed, non-cancelled retest run that tested its selection was queued then`,
                },
                ...passedOver,
              ],
            }
          : await withoutBaseline();
        request = plain;
        if (history.interrupted.length) {
          // Interrupted retests: run what they left unfinished plus what was delivered since (Proposal R8.28).
          const walk = await walkInterrupted(client, [...history.interrupted].reverse(), start, registry);
          const preface = 'preface' in plain ? (plain.preface ?? []) : [];
          if ('fallback' in walk) {
            request = {
              ...plain,
              preface: [
                ...preface,
                {
                  subject: 'interrupted retest',
                  decision: 'fallback',
                  reason: `${walk.fallback.run}: ${walk.fallback.cause}; planned as if no retest had been interrupted`,
                },
              ],
            };
          } else if (!walk.resume || walk.since === null) {
            request = { ...plain, preface: [...preface, ...walk.decisions] };
          } else {
            const newest = walk.resume.runs[walk.resume.runs.length - 1];
            request = {
              mode: 'delivered-since',
              since: walk.since,
              resume: walk.resume,
              preface: [
                {
                  subject: 'since',
                  decision: walk.since,
                  reason: `--since-last-retest for ${ref}: interrupted retest run ${newest} was queued then; what the interrupted runs left unfinished is added`,
                },
                ...passedOver,
                ...walk.decisions,
              ],
            };
          }
        }
      }
      // A `--verified` request was built just above, from its commit.
      const out = await makePlan(client, map.entries, deps.scenarios, request as PlanRequest, () => deps.sources(), deps.now ?? Date.now);
      if ('usage' in out) return fail('usage', out.usage);
      print(out.plan);
      return 0;
    } catch (error) {
      return fail('github', [(error as Error).message], 1);
    }
  }

  const runEnv = readRunEnv(deps.env, usage);
  const resultsDir = values.results as string | undefined;
  const planPath = values.plan as string | undefined;
  const runner = deps.env.RUNNER_NAME?.trim();
  if (resultsDir === undefined) usage.push('report needs --results <dir>');
  if (values.leg && planPath !== undefined)
    usage.push('report --leg cannot take --plan: the final report requests plan gaps');
  if (values.leg && !runner) usage.push('report --leg needs RUNNER_NAME, the runner of this leg');
  const requestsOut = values['requests-out'] as string | undefined;
  if (requestsOut !== undefined && requestsOut.trim() === '')
    usage.push('--requests-out needs a file path');
  if (usage.length || !runEnv || resultsDir === undefined) return fail('usage', usage);
  let plan: { text: string } | { error: string };
  if (values.leg) plan = { error: 'not read in leg mode' };
  else if (planPath === undefined) plan = { error: 'no --plan given' };
  else {
    try {
      plan = { text: deps.readFile(planPath) };
    } catch (error) {
      plan = { error: `cannot read ${planPath}: ${(error as Error).message}` };
    }
  }
  try {
    const { output, failed } = await report({
      gh: gh(),
      env: runEnv,
      plan,
      results: deps.readResults(resultsDir),
      registry: { entries: map.entries, scenarios: deps.scenarios, steps: deps.steps },
      ...(values.leg && runner ? { leg: { runner } } : {}),
      ...(requestsOut !== undefined
        ? { requestsOut: (doc) => deps.writeFile(requestsOut, JSON.stringify(doc, null, 2) + '\n') }
        : {}),
    });
    print(output);
    return failed ? 1 : 0;
  } catch (error) {
    return fail('github', [(error as Error).message], 1);
  }
}

/**
 * The `--verified` retest without a baseline: the commit's repository's Issues delivered in the
 * 24 hours before its verification. When that time cannot be had, the window ends at `now` and a
 * decision says why, so a token that cannot read commit statuses still gets a plan.
 */
async function verifiedFallback(
  gh: GitHub,
  commit: CommitRef,
  now: number,
  passedOver: Decision[],
): Promise<RetestRequest> {
  const ref = `${commit.repo}@${commit.sha}`;
  let at: string | null = null;
  let cause = `it has no successful \`${VERIFY_STATUS_CONTEXT}\` status`;
  try {
    at = await verifiedAt(gh, commit);
  } catch (error) {
    cause = `its commit statuses could not be read: ${(error as Error).message}`;
  }
  const until = at ?? new Date(now).toISOString();
  const since = new Date(Date.parse(until) - VERIFIED_FALLBACK_MS).toISOString();
  return {
    mode: 'delivered-since',
    since,
    within: { repo: commit.repo, until },
    preface: [
      {
        subject: 'since',
        decision: `${commit.repo} Issues delivered in the 24 hours before ${until}`,
        reason: `--since-last-retest for ${ref}: no completed, non-cancelled retest run that tested its selection was found`,
      },
      ...(at === null
        ? [{ subject: 'verification time', decision: 'the current time is used', reason: `${ref}: ${cause}` }]
        : []),
      ...passedOver,
    ],
  };
}

function readRunEnv(env: Env, usage: string[]): RunEnv | undefined {
  const runId = env.GITHUB_RUN_ID;
  const serverUrl = env.GITHUB_SERVER_URL;
  const repository = env.GITHUB_REPOSITORY;
  if (!runId || !/^[1-9]\d*$/.test(runId)) usage.push('GITHUB_RUN_ID must be a run id');
  if (!serverUrl || !/^https:\/\/[^\s/]+$/.test(serverUrl)) usage.push('GITHUB_SERVER_URL must be an https origin');
  if (repository !== E2E_REPO) usage.push(`GITHUB_REPOSITORY must be ${E2E_REPO}`);
  if (!runId || !serverUrl || repository !== E2E_REPO || usage.length) return undefined;
  return { runId, serverUrl, repository };
}

/** Every `*.json` under `dir`, recursively; an unreadable directory or file is reported, not thrown. */
export function readResultFiles(dir: string): ResultFile[] {
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true, encoding: 'utf8' });
  } catch (error) {
    return [{ path: dir, error: `cannot read the results directory: ${(error as Error).message}` }];
  }
  return names
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((n) => {
      const path = relative('.', join(dir, n)) || n;
      try {
        return { path, text: readFileSync(join(dir, n), 'utf8') };
      } catch (error) {
        return { path, error: (error as Error).message };
      }
    });
}

/** Every `*.ts` under `<root>/scenarios/`, with paths relative to `root` and `/` separators. */
export function readScenarioSources(root: string): SourceFile[] {
  const dir = join(root, 'scenarios');
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((n) => n.endsWith('.ts'))
    .sort()
    .map((n) => ({
      path: relative(root, join(dir, n)).split(sep).join('/'),
      text: readFileSync(join(dir, n), 'utf8'),
    }));
}

if (import.meta.main) {
  const { scenarios, provisioning } = await import('../registry.ts');
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    github: (token, reads) =>
      reads
        ? createGitHub(token, fetch, undefined, { log: reads.log, maxWaitMs: SELECT_MAX_WAIT_MS }, { log: reads.log })
        : createGitHub(token),
    loadMap: () => loadMap(new URL('../../coverage-map.json', import.meta.url)),
    scenarios,
    steps: provisioning,
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFile: (path, text) => writeFileSync(path, text, 'utf8'),
    readResults: readResultFiles,
    assets: {
      list: (dir) => readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, file: e.isFile() })),
      read: (path) => new Uint8Array(readFileSync(path)),
    },
    sources: () => readScenarioSources(fileURLToPath(new URL('../..', import.meta.url))),
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  });
}
