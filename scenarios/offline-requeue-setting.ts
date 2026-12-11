// Proposal R7.14, the part a user sees: `gh nibfin status` shows a diagnostic when the
// `offlineRequeueMinutes` they wrote in `.nibfin/settings.json` is invalid. Taking work back from an offline
// host after that limit is Nibfin's automatic workflow, which e2e does not test (Proposal R8.15).
import type { ExecResult } from '../src/host/exec.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../src/types.ts';
import { names as namesWord } from './config-rejections.ts';
import { Check, message, outcomeOf, redact as redactTokens } from './lib/check.ts';
import { excerpt, redact } from './lib/checks.ts';
import { SETTINGS_FILE, json } from './lib/files.ts';
import { close, prepareFixture, waitForIdleRunners, writeFixtureContent } from './lib/fixture.ts';
import { createIssue } from './lib/github.ts';
import { parseHostStatus, workerRecords } from './lib/host-status.ts';
import { describeJob, readFinishedJobs, workerFor } from './lib/issue-jobs.ts';
import type { IssueJob } from './lib/issue-jobs.ts';
import type { Kit, KitFor } from './lib/kit.ts';
import { readStatusSchema, schemaValidator } from './lib/schema.ts';
import { waitFor } from './lib/wait.ts';
import { hideOutput, hideRepos } from './management/status-view-checks.ts';
import type { RepoNames } from './management/status-view-checks.ts';

export const SETTING = 'offlineRequeueMinutes';

export interface Phase {
  /** What the sandbox's `.nibfin/settings.json` gives the setting. */
  value: number | string;
  /** Whether it is a positive integer, so `status` has nothing to say about it. */
  valid: boolean;
}

/**
 * The values in the order they are written. The valid one is in the middle: "no diagnostic" then
 * passes only once the diagnostic of the first value has gone, not while the file was never read,
 * and the last value starts from a state known to be clean.
 */
export const PHASES: Phase[] = [
  { value: 0, valid: false },
  { value: 90, valid: true },
  { value: '30', valid: false },
];

/** How long a fixture Issue's `route` job may take to leave a record, and `status` to reach the expected state. */
const DEADLINE_MS = 10 * 60_000;
const INTERVAL = 15_000;

// --- Whose diagnostic it is ------------------------------------------------------------------

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The repositories `text` names, in lower case: every `<owner>/<name>` of the sandboxes' owner, and
 * every one of `known`. A name is matched whole, so `owner/name` is not found in `owner/name-peer`;
 * a full stop that ends a sentence or a following `#12` is not part of it.
 */
export function repositoriesIn(text: string, owner: string, known: ReadonlySet<string> = new Set()): string[] {
  const out = new Set<string>();
  // A container image reference is no repository.
  const own = new RegExp(`(?<![A-Za-z0-9_.-])(?<!ghcr\\.io/)${literal(owner)}/([A-Za-z0-9._-]+)`, 'gi');
  for (const m of text.matchAll(own)) {
    const name = (m[1] as string).replace(/\.+$/, '').replace(/\.git$/i, '');
    if (name) out.add(`${owner}/${name}`.toLowerCase());
  }
  for (const repo of known)
    if (new RegExp(`(?<![A-Za-z0-9_.-])${literal(repo)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, 'i').test(text))
      out.add(repo.toLowerCase());
  return [...out];
}

/** A value that is a repository name by itself, with or without a host in front, as `owner/name` in lower case. */
function repositoryName(value: string): string | undefined {
  const m = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+\/)?([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)$/i.exec(value);
  return m?.[1]?.toLowerCase();
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every repository a JSON output names as a `repo` field or as a key, which is how those of other owners are known. */
export function listedRepositories(data: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    if (!isObject(v)) return;
    for (const [key, x] of Object.entries(v)) {
      for (const candidate of [key, key === 'repo' && typeof x === 'string' ? x : '']) {
        const name = repositoryName(candidate);
        if (name) out.add(name);
      }
      walk(x);
    }
  };
  walk(data);
  return out;
}

/**
 * Records every repository a JSON output names, those that stand only as a key included, so that
 * `hideRepos` knows the repositories of other owners. Output that is not JSON names none this way.
 */
function learnRepos(stdout: string, names: RepoNames): void {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return;
  }
  for (const repo of listedRepositories(data)) names.seen.add(repo);
}

/** A schema error with its JSON Pointer's escapes undone: `owner~1name` would hide a repository name from `hideRepos`. */
const unescapePointer = (error: string) => error.replace(/~1/g, '/').replace(/~0/g, '~');

export interface Matches {
  /** The strings or lines that name the setting and are the execution sandbox's: its diagnostic. */
  mine: string[];
  /** Other strings below `nibfin` or `host` that name the setting; they may be quoted. */
  below: string[];
  /** How many other strings or lines name the setting; they are never quoted. */
  others: number;
}

interface Step {
  value: unknown;
  key?: string;
}

/**
 * The repositories that decide whose string the last step of `path` is: going outward from the string
 * to the root, those of the first level that names one. A level names a repository through the value
 * itself when it is a string, then the `repo` field or else the other string fields of the object
 * around it, then the key it stands under. A `title` is a user's text and names nothing.
 */
function ownersOf(path: Step[], owner: string, known: ReadonlySet<string>): string[] {
  const find = (text: string) => repositoriesIn(text, owner, known);
  for (let i = path.length - 1; i >= 0; i--) {
    const { value, key } = path[i] as Step;
    if (typeof value === 'string') {
      const self = find(value);
      if (self.length) return self;
    }
    const around = path[i - 1]?.value;
    if (isObject(around)) {
      if (typeof around.repo === 'string') {
        const whole = repositoryName(around.repo);
        const repo = whole ? [whole] : find(around.repo);
        if (repo.length) return repo;
      }
      const fields = Object.entries(around).flatMap(([k, x]) =>
        k !== 'title' && x !== value && typeof x === 'string' ? find(x) : [],
      );
      if (fields.length) return fields;
    }
    if (key !== undefined) {
      const whole = repositoryName(key);
      const named = whole ? [whole] : find(key);
      if (named.length) return named;
    }
  }
  return [];
}

/**
 * The string values of a JSON output that name the setting, `title` values left out. A key that names
 * it is not enough: a field that only shows the configured value is no diagnostic.
 */
export function jsonMatches(data: unknown, repo: string): Matches {
  const owner = repo.split('/')[0] as string;
  const known = listedRepositories(data);
  const out: Matches = { mine: [], below: [], others: 0 };
  const walk = (path: Step[]) => {
    const { value, key } = path.at(-1) as Step;
    if (key === 'title') return;
    if (typeof value === 'string') {
      if (!namesWord(value, SETTING)) return;
      if (ownersOf(path, owner, known).includes(repo.toLowerCase())) out.mine.push(value);
      else if (path[1]?.key === 'nibfin' || path[1]?.key === 'host') out.below.push(value);
      else out.others++;
    } else if (Array.isArray(value)) {
      for (const x of value) walk([...path, { value: x }]);
    } else if (isObject(value)) {
      for (const [k, x] of Object.entries(value)) walk([...path, { value: x, key: k }]);
    }
  };
  walk([{ value: data }]);
  return out;
}

const indent = (line: string) => line.length - line.trimStart().length;

/**
 * The lines of a text output that name the setting. A line is the execution sandbox's when it names
 * it; a line that names no repository is that of the nearest less indented line above that names one.
 * `known` are the repositories of other owners the JSON read beside it listed.
 */
export function textMatches(text: string, repo: string, known: ReadonlySet<string> = new Set()): Matches {
  const owner = repo.split('/')[0] as string;
  const find = (line: string) => repositoriesIn(line, owner, known);
  const lines = text.split(/\r?\n/);
  const out: Matches = { mine: [], below: [], others: 0 };
  lines.forEach((line, i) => {
    if (!namesWord(line, SETTING)) return;
    let repos = find(line);
    for (let j = i - 1; !repos.length && j >= 0; j--) {
      const above = lines[j] as string;
      if (indent(above) < indent(line)) repos = find(above);
    }
    if (repos.includes(repo.toLowerCase())) out.mine.push(line.trim());
    else out.others++;
  });
  return out;
}

// --- Reading status --------------------------------------------------------------------------

/** One read of both outputs that can be judged. */
interface Usable {
  data: unknown;
  json: Matches;
  text: Matches;
}

type StatusRead = { usable: Usable } | { unusable: string };

const MAX_QUOTES = 5;
const MAX_QUOTE = 300;

/** What a reason says one output showed: the quotable matches, redacted and bounded, and a count of the rest. */
function shown(m: Matches, names: RepoNames, secrets: string[]): string {
  const quote = (s: string) => JSON.stringify(excerpt(redactTokens(hideRepos(s, names)), MAX_QUOTE, secrets));
  const list = (what: string, xs: string[]) =>
    xs.length
      ? [`${what} ${xs.slice(0, MAX_QUOTES).map(quote).join(', ')}${xs.length > MAX_QUOTES ? ` and ${xs.length - MAX_QUOTES} more` : ''}`]
      : [];
  const parts = [
    ...list("the sandbox's", m.mine),
    ...(m.mine.length ? [] : ['no diagnostic of the sandbox naming the setting']),
    ...list('below nibfin or host, not attributed to the sandbox:', m.below),
    ...(m.others ? [`${m.others} other match(es) of the setting, not quoted`] : []),
  ];
  return parts.join('; ');
}

const showBoth = (u: Usable, names: RepoNames, secrets: string[]) =>
  `gh nibfin status --json showed ${shown(u.json, names, secrets)}; gh nibfin status showed ${shown(u.text, names, secrets)}`;

/** Runs both outputs of the person view; a read that cannot be judged says why, never that nothing was shown. */
async function readStatus(kit: Kit, repo: string, names: RepoNames): Promise<StatusRead> {
  const owner = repo.split('/')[0] as string;
  try {
    const outputs: ExecResult[] = [];
    for (const args of [['status', '--json'], ['status']]) {
      const r = await kit.ghNibfin(args);
      // Learns the other repositories the JSON names, before anything of this read can be quoted.
      learnRepos(r.stdout, names);
      const hidden = hideOutput(r, names);
      if (r.code !== 0)
        return { unusable: `gh nibfin ${args.join(' ')} exited ${r.code}: ${excerpt(redactTokens(hidden.stderr.trim()), 600, kit.secrets()) || 'no error output'}` };
      outputs.push(r);
    }
    const [asJson, asText] = outputs as [ExecResult, ExecResult];
    let data: unknown;
    try {
      data = JSON.parse(asJson.stdout);
    } catch {
      return { unusable: 'gh nibfin status --json did not print JSON' };
    }
    const status = parseHostStatus(asJson.stdout);
    workerRecords(status, workerFor(status, owner));
    return { usable: { data, json: jsonMatches(data, repo), text: textMatches(asText.stdout, repo, listedRepositories(data)) } };
  } catch (error) {
    return { unusable: message(error) };
  }
}

/**
 * The kit the shared helpers get: their `status` outputs have no other repository's name, and a
 * failed or unreadable one no standard output, so their messages and log lines quote neither.
 */
function guarded(kit: Kit, names: RepoNames): Kit {
  const isJson = (s: string) => {
    try {
      JSON.parse(s);
      return true;
    } catch {
      return false;
    }
  };
  return {
    ...kit,
    ghNibfin: async (args) => {
      const r = await kit.ghNibfin(args);
      learnRepos(r.stdout, names);
      return hideOutput({ ...r, stdout: r.code === 0 && isJson(r.stdout) ? r.stdout : '' }, names);
    },
  };
}

// --- The scenario ----------------------------------------------------------------------------

/** Waits for a finished job of the Issue, whatever its result; only this Issue's jobs can be quoted. */
async function finishedJob(kit: Kit, repo: string, issue: number, since: number): Promise<{ job: IssueJob } | { error: string }> {
  const what = `a finished Nibfin job of ${repo}#${issue}`;
  let jobs: IssueJob[] = [];
  let failed: string | undefined;
  try {
    await waitFor(
      async () => {
        try {
          jobs = (await readFinishedJobs(kit, [repo], since)).filter((j) => j.repo.toLowerCase() === repo.toLowerCase() && j.issue === issue);
          failed = undefined;
        } catch (error) {
          failed = message(error);
        }
        return jobs.length > 0;
      },
      (found) => found,
      { what, deadlineMs: DEADLINE_MS, intervalMs: INTERVAL, signal: kit.signal, now: () => kit.now(), sleep: (ms) => kit.sleep(ms) },
    );
  } catch (error) {
    const why = kit.signal.aborted ? message(error) : `timed out after ${DEADLINE_MS / 1000} s`;
    return { error: `${why} waiting for ${what}; ${failed === undefined ? 'it had none' : `the last read failed: ${failed}`}` };
  }
  return { job: jobs.at(-1) as IssueJob };
}

/** What waiting for a phase's state saw: whether it was reached, the last read that could be judged and why the latest one could not. */
interface Waited {
  reached: boolean;
  last?: Usable;
  unusable?: string;
  /** Why the wait ended early, when it was not its deadline. */
  aborted?: string;
}

/**
 * Re-reads `status` until it is as the value requires: for an invalid value both outputs have the
 * sandbox's diagnostic; for a valid one two usable reads in a row have it in neither, so one text
 * call that could not reach the Worker does not pass as "no diagnostic".
 */
async function expectedState(kit: Kit, repo: string, valid: boolean, names: RepoNames): Promise<Waited> {
  const out: Waited = { reached: false };
  let clean = 0;
  try {
    await waitFor(
      async () => {
        const read = await readStatus(kit, repo, names);
        if ('unusable' in read) {
          out.unusable = read.unusable;
          clean = 0;
          return false;
        }
        const u = read.usable;
        out.last = u;
        out.unusable = undefined;
        if (!valid) return u.json.mine.length > 0 && u.text.mine.length > 0;
        clean = u.json.mine.length || u.text.mine.length ? 0 : clean + 1;
        return clean >= 2;
      },
      (done) => done,
      { what: 'the expected status', deadlineMs: DEADLINE_MS, intervalMs: INTERVAL, signal: kit.signal, now: () => kit.now(), sleep: (ms) => kit.sleep(ms) },
    );
    out.reached = true;
  } catch (error) {
    if (kit.signal.aborted) out.aborted = message(error);
  }
  return out;
}

interface Results {
  c: Check;
  notReached: string[];
  /** One line per phase that reached its state. */
  seen: string[];
}

/**
 * Runs one phase: writes the value, opens a paused Issue so the Repository gets a job and no agent
 * runs (Proposal R4.12), waits for that job and then for `status`, which it reads with `reading`. Returns whether the expected
 * state was reached and the Issue closed, so the next phase may write main.
 */
async function runPhase(
  kit: Kit,
  reading: Kit,
  ctx: RunContext,
  index: number,
  phase: Phase,
  opened: Set<number>,
  names: RepoNames,
  r: Results,
): Promise<boolean> {
  const repo = kit.sandbox.execution;
  const value = JSON.stringify(phase.value);
  let at = `phase ${index + 1} (${SETTING} ${value})`;
  const notReached = (why: string) => {
    r.notReached.push(`${at}: ${why}`);
    return false;
  };

  const files = [{ path: SETTINGS_FILE, content: json({ [SETTING]: phase.value }) }];
  let commit: string;
  try {
    commit = (index === 0 ? await prepareFixture(kit, repo, { files }) : await writeFixtureContent(kit, repo, files)).commit;
  } catch (error) {
    return notReached(`the fixture could not be written: ${message(error)}`);
  }
  at = `phase ${index + 1} (${SETTING} ${value} on main at commit ${commit})`;

  const since = kit.now() - 60_000;
  let issue: number;
  try {
    // `status` prints titles, so neither the title nor the body names the setting.
    issue = (
      await createIssue(kit.github, repo, {
        title: `e2e offline limit: phase ${index + 1}`,
        labels: ['scope', 'pause'],
        assignees: [repo.split('/')[0] as string],
      })
    ).number;
  } catch (error) {
    return notReached(`the fixture Issue could not be opened: ${message(error)}`);
  }
  opened.add(issue);

  const job = await finishedJob(kit, repo, issue, since);
  if ('error' in job) return notReached(`Issue ${repo}#${issue}: ${job.error}`);
  at = `phase ${index + 1} (${SETTING} ${value} on main at commit ${commit}, Issue ${repo}#${issue}, ${describeJob(job.job)})`;

  const waited = await expectedState(reading, repo, phase.valid, names);
  const ended = waited.aborted ?? `after ${DEADLINE_MS / 1000} s`;
  const unread = waited.unusable === undefined ? '' : `; the latest read could not be judged: ${waited.unusable}`;
  const { last } = waited;
  if (!last) {
    notReached(`no read of gh nibfin status could be judged ${ended}${unread}`);
  } else {
    const observed = `${showBoth(last, names, kit.secrets())}${unread}`;
    try {
      const errors = schemaValidator(readStatusSchema(ctx.workPath('gh-nibfin')))(last.data);
      r.c.that(!errors.length, 'R7.14', `${at}: gh nibfin status --json does not match status.schema.json: ${errors.map(unescapePointer).join('; ')}; ${observed}`);
    } catch (error) {
      r.notReached.push(`${at}: the JSON output could not be checked against status.schema.json: ${message(error)}`);
    }
    if (waited.reached)
      r.seen.push(`${at}: ${phase.valid ? 'no diagnostic about the setting in either output' : showBoth(last, names, kit.secrets())}`);
    // A wait the run cut off did not give the product its time, so it judges nothing.
    else if (waited.aborted !== undefined) notReached(`the wait for status was cut off: ${waited.aborted}; ${observed}`);
    else if (!phase.valid) {
      const lacking = [
        ...(last.json.mine.length ? [] : ['gh nibfin status --json']),
        ...(last.text.mine.length ? [] : ['the text output of gh nibfin status']),
      ];
      r.c.fail('R7.14', `${at}: ${lacking.join(' and ')} showed no diagnostic of the sandbox naming the setting ${ended}; ${observed}`);
    } else if (last.json.mine.length || last.text.mine.length) {
      r.c.fail('R7.14', `${at}: status shows a diagnostic about the setting for a valid value ${ended}; ${observed}`);
    } else notReached(`two reads in a row without a diagnostic were not made ${ended}; ${observed}`);
  }

  try {
    await close(kit, repo, issue);
    opened.delete(issue);
  } catch (error) {
    return notReached(`the fixture Issue could not be closed: ${message(error)}`);
  }
  return waited.reached;
}

/** Closes the Issues still open, puts main back to the baseline and waits for idle slots; every step runs. Returns what failed. */
async function cleanUp(kit: Kit, opened: Set<number>): Promise<string[]> {
  const repo = kit.sandbox.execution;
  const failures: string[] = [];
  const step = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      failures.push(`${what}: ${message(error)}`);
    }
  };
  for (const n of opened) await step(`closing ${repo}#${n}`, () => close(kit, repo, n));
  await step(`putting main of ${repo}, with its .nibfin/settings.json, back to the baseline`, () => writeFixtureContent(kit, repo, []));
  await step('waiting for idle Runner slots', () => waitForIdleRunners(kit));
  return failures;
}

export function offlineRequeueSetting(kitFor: KitFor): Scenario {
  return {
    id: 'offline-requeue-setting',
    rules: ['R7.14'],
    platforms: ['linux'],
    requires: ['nibfin'],
    async run(ctx): Promise<ScenarioOutcome> {
      const base = kitFor(ctx);
      const { execution, peer } = base.sandbox;
      /** Reasons can reach public Issues, and `status` also lists other repositories: only the sandboxes are named. */
      const names: RepoNames = {
        owner: execution.split('/')[0] as string,
        nameable: new Set([execution, peer].map((x) => x.toLowerCase())),
        seen: new Set(),
      };
      const kit = guarded(base, names);
      const r: Results = { c: new Check(), notReached: [], seen: [] };
      const opened = new Set<number>();
      let done = 0;
      try {
        for (const [i, phase] of PHASES.entries()) {
          // The unguarded kit reads the diagnostic: attributing it needs the names as printed.
          if (!(await runPhase(kit, base, ctx, i, phase, opened, names, r))) break;
          done++;
        }
      } catch (error) {
        r.notReached.push(message(error));
      }
      const left = PHASES.slice(done + 1).map((p, i) => `phase ${done + 2 + i} (${JSON.stringify(p.value)})`);
      if (left.length) {
        const note = `${left.join(' and ')} did not run`;
        if (r.notReached.length) r.notReached.push(note);
        else r.c.problems.push(note);
      }
      const failures = await cleanUp(kit, opened);
      const outcome = outcomeOf(r.c, r.notReached, r.seen.join('; '));
      const cleanup = failures.length ? `cleanup failed: ${failures.join('; ')}` : undefined;
      const reason = cleanup === undefined ? outcome.reason : outcome.status === 'passed' ? cleanup : `${outcome.reason}; ${cleanup}`;
      return { status: cleanup === undefined ? outcome.status : 'failed', reason: redact(hideRepos(reason, names), base.secrets()) };
    },
  };
}
