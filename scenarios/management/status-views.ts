import type { ExecResult } from '../../src/host/exec.ts';
import type { GitHub } from '../../src/host/github.ts';
import { userRuntimeDir } from '../../src/host/hoststate.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, outcomeOf, precondition, redact, tail } from '../lib/check.ts';
import { createIssue, nibfinFacts, READ_ONLY_REPO, runnerCount, whoami } from '../lib/github.ts';
import type { Issue } from '../lib/github.ts';
import { commandOutput, judgeHostSource, judgeRecordsRead, logDeletedIssueJobs, parseHostStatus, readHostStatus, withoutDeletedIssueJobs, workerOfOwner } from '../lib/host-status.ts';
import { oldWorkflowsOnMain } from '../lib/init.ts';
import { describeJob, readFinishedJobs } from '../lib/issue-jobs.ts';
import type { IssueJob } from '../lib/issue-jobs.ts';
import { readSettings } from '../lib/runner-env.ts';
import { hostContainer, hostUnit, runnerHostOf, waitForIdleRunners } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { statusValidator } from '../lib/schema.ts';
import { tryExec } from '../lib/vm.ts';
import { waitFor } from '../lib/wait.ts';
import { readLiveBuild } from '../lib/worker-live.ts';
import { issuesOf, judgeNoHost, noHostIssueNumbers, prepareNoHost } from './status-no-host.ts';
import type { StatusHost, StatusOutput } from './status-no-host.ts';
import {
  changedFields,
  findRepoSection,
  hideOutput,
  hideRepos,
  judgeAdopted,
  judgeHost,
  judgeHostText,
  judgeIssue,
  judgeIssueText,
  judgeRepoView,
  judgeRepos,
  judgeUnregistered,
  overlappingJobs,
  parseHostFeed,
  permissionOf,
  registeredRepos,
  repoSection,
  sandboxJobs,
  textIssueNumbers,
  unregisteredRepo,
} from './status-view-checks.ts';
import type { Access, PersonView, PublicRepo, Read, RepoNames, RepoView, View } from './status-view-checks.ts';

export const FIELDS = ['labels', 'issues', 'pulls', 'secrets', 'variables'] as const;
export type Field = (typeof FIELDS)[number];
export type Snapshot = Record<string, Partial<Record<Field, string[]>>>;

/** One line per changed repository and field with the entries added and removed; `[]` when nothing changed. */
export function snapshotDiff(before: Snapshot, after: Snapshot): string[] {
  const lines: string[] = [];
  const repos = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const show = (xs: string[]) => `[${xs.map(redact).join(', ')}]`;
  for (const repo of repos) {
    for (const field of FIELDS) {
      const b = before[repo]?.[field] ?? [];
      const a = after[repo]?.[field] ?? [];
      const inB = new Set(b);
      const inA = new Set(a);
      const added = a.filter((x) => !inB.has(x));
      const removed = b.filter((x) => !inA.has(x));
      if (!added.length && !removed.length) continue;
      const parts = [
        added.length ? `added ${show(added)}` : '',
        removed.length ? `removed ${show(removed)}` : '',
      ].filter(Boolean);
      lines.push(`${repo} ${field}: ${parts.join('; ')}`);
    }
  }
  return lines;
}

export type R542Decision = { kind: 'pass' } | { kind: 'retry' } | { kind: 'fail'; reason: string };

/** What one R5.42 measurement means: an unexplained change fails at once; a change while Nibfin jobs overlapped is measured again. */
export function r542Decision(m: {
  diff: string[];
  overlaps: string[];
  attempt: number;
  maxAttempts: number;
}): R542Decision {
  if (!m.diff.length) return { kind: 'pass' };
  if (!m.overlaps.length) {
    return {
      kind: 'fail',
      reason: `status changed the sandboxes on GitHub or nibfin-host's settings with no Nibfin job overlapping: ${m.diff.join('; ')}`,
    };
  }
  if (m.attempt < m.maxAttempts) return { kind: 'retry' };
  return {
    kind: 'fail',
    reason: `the sandboxes on GitHub or nibfin-host's settings changed across the status calls while Nibfin jobs overlapped (cause not shown to be status): ${m.diff.join('; ')}; overlapping jobs: ${m.overlaps.join(', ')}`,
  };
}

const MAX_ATTEMPTS = 3;

/** Everything `status` must leave as it is (Proposal R5.42). */
async function snapshot(gh: GitHub, repos: string[]): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const repo of repos) {
    const r = `/repos/${repo}`;
    const issues = await gh.list<{ number: number; labels: { name: string }[]; pull_request?: unknown }>(
      `${r}/issues?state=open`,
    );
    out[repo] = {
      labels: (await gh.list<{ name: string }>(`${r}/labels`)).map((l) => l.name).sort(),
      issues: issues
        .map(
          (i) =>
            `${i.number}:${i.labels
              .map((l) => l.name)
              .sort()
              .join('+')}`,
        )
        .sort(),
      pulls: (await gh.list<{ number: number }>(`${r}/pulls?state=all`)).map((p) => String(p.number)).sort(),
      // Names only: a secret's value is never read.
      secrets: (await gh.list<{ name: string }>(`${r}/actions/secrets`, 'secrets')).map((s) => s.name).sort(),
      variables: (await gh.list<{ name: string; value: string }>(`${r}/actions/variables`, 'variables'))
        .map((v) => `${v.name}=${v.value}`)
        .sort(),
    };
  }
  return out;
}

/** How long the fixture Issue's `route` job may take to leave a record. */
const JOB_DEADLINE_MS = 10 * 60_000;

/** How long GitHub's search index may take to return a new fixture Issue. */
const SEARCH_DEADLINE_MS = 5 * 60_000;
/** Four reads a minute, well under the search API's limit of 30. */
const SEARCH_INTERVAL_MS = 15_000;
/** How often one search-built view is read in all while it leaves the fixture Issue out. */
const VIEW_READS = 3;

/** What GitHub's search returned: the execution sandbox's Issue numbers, and how many results are other repositories'. */
interface Searched {
  numbers: number[];
  others: number;
}

const searchResult = (s: Searched, repo: string) =>
  `${repo} Issues [${s.numbers.join(', ') || 'none'}] and ${s.others} result(s) of other repositories`;

/** One line of quoted text output: its non-blank lines joined, capped as other quoted output is. */
const quoted = (lines: string[]) =>
  tail({ stdout: lines.map((l) => l.trim()).filter(Boolean).join(' | '), stderr: '' });

/** Runs the scenario on `base`, whose clock tests replace; every reason leaves through `hideRepos`. */
export async function runStatusViews(
  ctx: RunContext,
  base: StatusHost = {
    ...runnerHostOf(ctx),
    ghNibfin: (args, options) => ctx.ghNibfin(args, options),
    gh: (args, options) => ctx.gh(args, options),
  },
  // The run's watched fetch, so a used-up Cloudflare quota on `/live` stops the run (Proposal R8.40).
  fetchFn: typeof fetch = ctx.quota?.fetch ?? fetch,
): Promise<ScenarioOutcome> {
  const { execution, peer } = ctx.sandbox;
  const names: RepoNames = {
    owner: execution.split('/')[0] as string,
    nameable: new Set([execution, peer].map((r) => r.toLowerCase())),
    seen: new Set(),
  };
  try {
    const out = await checkViews(ctx, base, names, fetchFn);
    return { ...out, reason: hideRepos(out.reason, names) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return { status: 'failed', reason: hideRepos(message(error), names) };
  }
}

async function checkViews(ctx: RunContext, base: StatusHost, names: RepoNames, fetchFn: typeof fetch): Promise<ScenarioOutcome> {
  const c = new Check();
  const gh = ctx.github;
  const { execution, peer } = ctx.sandbox;
  const sandboxes = [execution, peer];
  const validate = statusValidator(ctx.workPath('gh-nibfin'));
  const count = runnerCount(ctx.facts);
  const me = await whoami(gh);

  const ghNibfin = (args: string[], env?: Record<string, string>) => base.ghNibfin(args, env ? { env } : {});
  /** The shared helpers get outputs without other repositories' names, so their messages and log lines have none. */
  const host: RunnerHost = { ...base, ghNibfin: async (args) => hideOutput(await ghNibfin(args), names) };
  /** A read whose failure is reported with the comparison that needs it; an abort ends the scenario. */
  const attempt = async <T>(read: () => Promise<T>): Promise<Read<T>> => {
    try {
      return { value: await read() };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { error: message(error) };
    }
  };

  // Read before any status, so the first output that is quoted already keeps the public names.
  const publicRepos = await attempt(async () =>
    (await gh.list<PublicRepo & { private: boolean }>(`/users/${names.owner}/repos`)).filter((r) => r.private === false),
  );
  if ('value' in publicRepos) for (const r of publicRepos.value) names.nameable.add(r.full_name.toLowerCase());
  const publicError =
    'error' in publicRepos ? `the public repositories of the sandboxes' owner could not be listed: ${publicRepos.error}` : undefined;

  /** One status call. The output stays as printed for the comparisons; only a quoted one is changed first. */
  const status = async (args: string[]) => {
    const command = ['gh nibfin status', ...args].join(' ');
    const r = await ghNibfin(['status', ...args]);
    const shown = hideOutput(r, names);
    if (r.code !== 0) throw new Error(`${command} exited ${r.code}: ${commandOutput(shown)}`);
    return { command, stdout: r.stdout, shown };
  };
  const statusJson = async <T>(args: string[]): Promise<StatusOutput & { data: T }> => {
    const { command, stdout, shown } = await status([...args, '--json']);
    try {
      return { command, stdout, shown, data: JSON.parse(stdout) as T };
    } catch {
      throw new Error(`${command} did not print JSON: ${commandOutput(shown)}`);
    }
  };

  // Fixtures: A (scope + pause, so no agent stage starts, Proposal R4.12) is blocked by C (open) and B (closed, in peer).
  const issueC = await createIssue(gh, execution, { title: 'e2e status: open blocker' });
  const issueA = await createIssue(gh, execution, {
    title: 'e2e status: blocked Issue',
    labels: ['scope', 'pause'],
    assignees: [me.login],
  });
  const issueB = await createIssue(gh, peer, { title: 'e2e status: closed blocker in peer' });
  await gh.rest('PATCH', `/repos/${peer}/issues/${issueB.number}`, { state: 'closed' });
  for (const blocker of [issueC, issueB]) {
    await gh.rest('POST', `/repos/${execution}/issues/${issueA.number}/dependencies/blocked_by`, {
      issue_id: blocker.id,
    });
  }
  const issueP: Issue = await createIssue(gh, execution, {
    title: 'e2e status: assigned without scope',
    assignees: [me.login],
  });

  const ready = await finishedJob(host, execution, issueA);
  if ('error' in ready) return precondition(ready.error);
  const job = ready.value;

  // The person view lists what GitHub's search returns (Proposal R5.48), and the index lags behind new Issues.
  const search = () => searchedFixture(gh, host, { repo: execution, login: me.login, want: issueA.number, not: issueP.number });
  const searched = await search();
  if ('error' in searched) return precondition(searched.error);

  /** Why a search-built view that still left A out was not judged: the state of GitHub's search, not a verdict on status. */
  const notReached: string[] = [];
  /**
   * One search that returned A does not mean that a later one does. While a view built from search
   * leaves A out, search is waited for again and the view is read again. `listed` gives the execution
   * sandbox's Issue numbers of an output, or undefined when the output is to be judged as it is.
   * Returns the last output; when A stayed out, also adds why to `notReached`. `absence` may add
   * facts to that entry, and after the last read may give a product failure to record instead.
   */
  const untilListed = async <T extends { command: string }>(
    first: T,
    read: () => Promise<T>,
    listed: (out: T) => number[] | undefined,
    absence?: (out: T, reads: number) => { facts: string; failure?: { rule: string; problem: string } },
  ): Promise<T> => {
    let out = first;
    let last = searched.value;
    for (let reads = 1; ; reads++) {
      const numbers = listed(out);
      if (numbers === undefined || numbers.includes(issueA.number)) return out;
      if (reads === VIEW_READS) {
        const found = absence?.(out, reads);
        if (found?.failure) c.fail(found.failure.rule, found.failure.problem);
        else
          notReached.push(
            `${out.command} did not list ${execution}#${issueA.number} in ${reads} reads although GitHub search last returned ${searchResult(last, execution)}; it listed ${execution} Issues [${numbers.join(', ') || 'none'}]${found?.facts ?? ''}`,
          );
        return out;
      }
      const again = await search();
      if ('error' in again) {
        notReached.push(`${out.command} did not list ${execution}#${issueA.number}, and ${again.error}${absence?.(out, reads).facts ?? ''}`);
        return out;
      }
      last = again.value;
      out = await read();
    }
  };

  // R5.42 measures only the status calls: start with every slot idle, and count every sandbox job
  // that ran since the baseline as overlapping the window.
  const settings = () => attempt(() => readSettings(base, me.id));
  const feedArgv = ['podman', 'exec', hostContainer(me.id), 'nibfin', 'host', 'status'];
  const feed = () =>
    attempt(async () => {
      const r = hideOutput(await tryExec(base.exec, feedArgv), names);
      if (r.code !== 0) throw new Error(`${feedArgv.join(' ')} exited ${r.code}: ${tail(r) || 'no output'}`);
      return parseHostFeed(r.stdout);
    });
  let measured!: Awaited<ReturnType<typeof measure>>;
  const measure = async () => {
    const baseline = await readHostStatus(host.ghNibfin);
    const before = await snapshot(gh, sandboxes);
    const settingsBefore = await settings();
    const feedBefore = await feed();
    const person = await statusJson<PersonView>([]);
    const repo = await statusJson<RepoView>(['-R', execution]);
    const texts = [await attempt(() => status([])), await attempt(() => status(['-R', execution]))] as const;
    const feedAfter = await feed();
    const settingsAfter = await settings();
    const diff = snapshotDiff(before, await snapshot(gh, sandboxes));
    return { baseline, person, repo, texts, feeds: [feedBefore, feedAfter], settingsBefore, settingsAfter, diff };
  };
  for (let n = 1; ; n++) {
    try {
      await waitForIdleRunners(host, count);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return precondition(message(error));
    }
    measured = await measure();
    const { settingsBefore, settingsAfter, diff } = measured;
    const unread = [settingsBefore, settingsAfter].find((s) => 'error' in s);
    if (unread && 'error' in unread) c.unjudged('R5.42', `nibfin-host's settings before and after the status calls were not compared: ${unread.error}`);
    else if ('value' in settingsBefore && 'value' in settingsAfter) {
      const changed = changedFields(settingsBefore.value, settingsAfter.value);
      if (changed.length) diff.push(`nibfin-host's settings.json: changed ${changed.join(', ')}`);
    }
    let overlaps: string[] = [];
    if (diff.length) {
      const { baseline, person, repo } = measured;
      const read = await attempt(async () => {
        const later = [parseHostStatus(person.stdout), parseHostStatus(repo.stdout), await readHostStatus(host.ghNibfin)];
        // A held job of a deleted Issue writes nothing, so it explains no change.
        const counted = [];
        for (const s of later) counted.push(await withoutDeletedIssueJobs(gh, ctx.sandbox, s, ctx.signal));
        const jobs = overlappingJobs(sandboxJobs(baseline, sandboxes), counted.map((x) => sandboxJobs(x.status, sandboxes)));
        // The same job can be in all three reads, and one that counts in any of them is an overlap.
        const still = new Set(counted.flatMap((x) => x.status.nibfinHost?.jobs ?? []).map((j) => j.id));
        const left = new Map(counted.flatMap((x) => x.deleted).filter((j) => !still.has(j.id)).map((j) => [j.id, j]));
        logDeletedIssueJobs(host.log, [...left.values()]);
        return [...jobs, ...new Set(counted.flatMap((x) => [...x.unconfirmed.values()]))];
      });
      if ('error' in read) {
        c.unjudged('R5.42', `the sandboxes on GitHub or nibfin-host's settings changed across the status calls, and whether a Nibfin job overlapped is not known (${read.error}): ${diff.join('; ')}`);
        break;
      }
      overlaps = read.value;
    }
    const decision = r542Decision({ diff, overlaps, attempt: n, maxAttempts: MAX_ATTEMPTS });
    if (decision.kind === 'retry') continue;
    // While Nibfin jobs overlapped, the changes are not shown to be the status calls'.
    if (decision.kind === 'fail') c.that(false, 'R5.42', decision.reason, overlaps.length > 0);
    break;
  }

  const { person, repo: repoView } = measured;
  // Keep the raw person text (with its `registered:` lines) and the JSON read in the same round, with unnameable repositories hidden.
  const personTextRead = measured.texts[0];
  if ('value' in personTextRead) ctx.sample?.('status-text', personTextRead.value.command, personTextRead.value.shown.stdout);
  ctx.sample?.('status-json', person.command, person.shown.stdout);
  for (const v of [person, repoView]) {
    const errors = validate(v.data);
    c.that(!errors.length, 'R5.47', `${v.command} does not match status.schema.json: ${errors.join('; ')}`);
  }
  const parsed = <T>(v: { command: string; data: T; stdout: string }) =>
    attempt(async () => ({ command: v.command, data: v.data, status: parseHostStatus(v.stdout) }));
  const personRead = await parsed(person);
  const repoRead = await parsed(repoView);
  for (const [v, read] of [[person, personRead], [repoView, repoRead]] as const)
    if ('error' in read) c.unjudged('R5.43', `${v.command}: ${read.error}; its host, jobs and registrations were not judged`);
  const views: View[] = [personRead, repoRead].flatMap((r) => ('value' in r ? [r.value] : []));

  // R5.43
  const unit = hostUnit(me.id);
  const runtime = userRuntimeDir(base.env);
  const serviceArgv = ['systemctl', '--user', 'is-active', unit];
  const service = await attempt(async () => {
    const r = await tryExec(base.exec, serviceArgv, runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } });
    // The exit code only repeats the state, which the command prints for every unit it could ask about.
    const state = r.stdout.trim();
    if (!state) throw new Error(`${serviceArgv.join(' ')} exited ${r.code} without a state: ${tail(r) || 'no output'}`);
    return state;
  });
  for (const v of views)
    judgeHost(c, v, {
      count,
      settings: measured.settingsAfter,
      service,
      serviceCommand: serviceArgv.join(' '),
      feeds: measured.feeds,
      feedCommand: feedArgv.join(' '),
    });

  // R5.90 with nibfin-host: every listed Worker is the one in its settings.
  for (const v of views) {
    judgeHostSource(c, v.command, v.status, measured.settingsAfter, me.login);
    judgeRecordsRead(c, v.command, v.status);
  }

  // R5.44
  const want = {
    repo: execution,
    number: issueA.number,
    blockers: [
      { repo: execution, number: issueC.number, state: 'open' },
      { repo: peer, number: issueB.number, state: 'closed' },
    ],
    job,
  };
  const execRepo = (person.data.repos ?? []).find((r) => r.repo === execution);
  if ('value' in personRead) judgeIssue(c, personRead.value, execRepo?.issues, want);
  if ('value' in repoRead) judgeIssue(c, repoRead.value, repoView.data.issues, want);
  const unjudged = (error: string) => c.unjudged('R5.43', `the text output was not judged: ${error}`);
  const [personText, repoText] = measured.texts;
  for (const [text, json] of [[personText, personRead], [repoText, repoRead]] as const) {
    if ('error' in text) unjudged(text.error);
    else if ('value' in json) judgeHostText(c, text.value.command, text.value.stdout, json.value.status);
  }
  // The person text is built from search: while its section of the execution sandbox lacks A, it is read
  // again, after the window R5.42 measures. Each read has a person JSON read with it, which tells an A
  // that search left out of both from one that only the text leaves out.
  if ('value' in personText) {
    const section = (t: { shown: ExecResult }) => repoSection(t.shown.stdout, execution);
    const jsonNumbers = (json: () => Promise<PersonView>) =>
      attempt(async () => issuesOf(await json(), execution).map((i) => i.number));
    const paired = async (text: typeof personText.value, json: () => Promise<PersonView>) => ({
      ...text,
      json: await jsonNumbers(json),
    });
    const readBoth = async () => paired(await status([]), async () => (await statusJson<PersonView>([])).data);
    const absence = ({ command, shown, json }: Awaited<ReturnType<typeof readBoth>>, reads: number) => {
      const found = findRepoSection(shown.stdout, execution);
      const header = found
        ? `the header line "${quoted([found.header])}" of ${execution} was found`
        : `no header line names ${execution}`;
      const listedByJson =
        'value' in json
          ? `${command} --json of that read listed ${execution} Issues [${json.value.join(', ') || 'none'}]`
          : `${command} --json of that read could not be read: ${json.error}`;
      const facts = `; in the text ${header}; ${listedByJson}`;
      if (!('value' in json) || !json.value.includes(issueA.number)) return { facts };
      const text = !found
        ? `the text ends: ${quoted(shown.stdout.split(/\r?\n/)) || 'no output'}`
        : quoted(found.lines)
          ? `its section is: ${quoted(found.lines)}`
          : 'its section is empty';
      const problem = `${command} (read ${reads} of ${VIEW_READS}): the text output does not list ${execution}#${issueA.number}, which its JSON lists; ${header}; ${text}; ${listedByJson}`;
      return { facts, failure: { rule: 'R5.44', problem } };
    };
    const last = await attempt(async () =>
      untilListed(
        await paired(personText.value, async () => measured.person.data),
        readBoth,
        (t) => textIssueNumbers(section(t)),
        absence,
      ),
    );
    if ('error' in last) unjudged(last.error);
    // An A that is still missing is already a failure or in notReached.
    else judgeIssueText(c, last.value.command, section(last.value), want);
  }
  // The repository text does not depend on search, so an Issue it leaves out is the product's failure.
  if ('value' in repoText) {
    const { command, shown } = repoText.value;
    const absent = judgeIssueText(c, command, shown.stdout.split(/\r?\n/), want);
    if (absent)
      c.fail('R5.44', `${command}: #${issueA.number} is not listed in the text output; it lists [${absent.missing.join(', ') || 'none'}]`);
  }

  // R5.45 and R5.48
  const listed = (execRepo?.issues ?? []).map((i) => i.number);
  c.that(
    listed.includes(issueA.number) && !listed.includes(issueP.number),
    'R5.48',
    `the person view lists ${execution} Issues [${listed.join(', ')}]; expected #${issueA.number} (scope, assigned) and not #${issueP.number} (no scope)`,
  );
  for (const [name, permission] of [['person', execRepo?.permission], ['repo', repoView.data.permission]] as const)
    c.that(
      String(permission).toLowerCase() === 'admin',
      'R5.45',
      `the ${name} view shows permission ${String(permission)} on ${execution}, expected admin`,
    );

  // R5.46: only nameable repositories are requested, so no other name enters a path, an error or a retry log line.
  const registrations = views.map(registeredRepos);
  const registered = registrations.flatMap((r) => ('value' in r ? r.value : []));
  const access = new Map<string, Read<Access>>();
  for (const repo of registered) {
    const key = repo.toLowerCase();
    if (!names.nameable.has(key) || access.has(key)) continue;
    access.set(
      key,
      await attempt(async () => {
        const r = await gh.rest<{ permissions?: Record<string, boolean> }>('GET', `/repos/${repo}`, undefined, [404]);
        return r.status === 404 ? 'gone' : { permission: permissionOf(r.data.permissions) };
      }),
    );
  }
  for (const v of views) judgeRepos(c, v, sandboxes, names, access);
  if (publicError !== undefined) c.unjudged('R5.46', `nibfinRepos was compared with GitHub only for the sandboxes: ${publicError}`);

  // R5.49
  if ('value' in repoRead)
    judgeRepoView(c, repoRead.value, execution, [issueA.number, issueC.number, issueP.number], job);

  // R5.50: registered means adopted, whatever files the Repository has.
  for (const repo of sandboxes) {
    const old = await attempt(() => oldWorkflowsOnMain(gh, repo));
    if ('error' in old) c.unjudged('R5.50', `whether ${repo} has a Nibfin workflow file could not be read: ${old.error}`);
    else if (old.value.length)
      c.unjudged('R5.50', `not exercised: ${repo} has ${old.value.join(', ')} on main, so it does not show that registration alone means adopted`);
    else for (const v of views) judgeAdopted(c, v, repo, names);
  }
  const unlisted = registrations.find((r) => 'error' in r);
  if (publicError !== undefined) c.unjudged('R5.50', `not exercised for a Repository that is not registered: ${publicError}`);
  else if (!views.length || (unlisted && 'error' in unlisted))
    c.unjudged('R5.50', `not exercised for a Repository that is not registered: the registrations are not known${unlisted && 'error' in unlisted ? `: ${unlisted.error}` : ''}`);
  else if ('value' in publicRepos) {
    let other = unregisteredRepo(publicRepos.value, registered, sandboxes);
    if (other === undefined) {
      const foreign = await attempt(() => foreignUnregistered(gh, registered, sandboxes));
      if ('error' in foreign)
        c.unjudged('R5.50', `not exercised for a Repository that is not registered: nibfin.workers[].repos has every public repository GitHub lists for the sandboxes' owner, and ${foreign.error}`);
      else {
        other = foreign.value;
        // Public, as GitHub has just reported, so reasons may name it.
        names.nameable.add(other.toLowerCase());
      }
    }
    if (other !== undefined) {
      const chosen = other;
      const own = await attempt(() => statusJson<RepoView>(['-R', chosen]));
      if ('error' in own) c.unjudged('R5.50', own.error);
      else {
        const errors = validate(own.value.data);
        c.that(!errors.length, 'R5.47', `${own.value.command} does not match status.schema.json: ${errors.join('; ')}`);
        judgeUnregistered(c, chosen, own.value, views);
      }
    }
  }

  // R5.93: status shows the commit the Worker reports on /live.
  await c.part('R5.93', async () => {
    // The repository view, which reads the same Worker and does not depend on GitHub's search.
    const args = ['-R', execution];
    const first = await statusJson<RepoView>(args);
    const url = workerOfOwner(parseHostStatus(first.stdout), me.login)?.url;
    if (url === undefined) {
      c.unjudged('R5.93', `${first.command} lists no Nibfin Worker of ${me.login}, so its build was not compared`);
      return;
    }
    // A deploy can happen while this runs, so `/live` is read on both sides of the two statuses.
    const live = async () => {
      try {
        return { build: await readLiveBuild(fetchFn, { workerUrl: url }, ctx.signal) };
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return { error: message(error) };
      }
    };
    const before = await live();
    const json = await statusJson<{ nibfin?: { build?: unknown; buildError?: unknown } }>(args);
    const text = await status(args);
    const after = await live();
    if ('error' in before || 'error' in after) {
      const why = 'error' in before ? before.error : (after as { error: string }).error;
      c.unjudged('R5.93', `the build of ${url} was not compared with status, because /live could not be read: ${why}`);
      return;
    }
    judgeWorkerBuild(c, { json, text, live: [before.build, after.build] });
  });

  // R5.90 without nibfin-host. It runs after the reads that R5.42 measures.
  const noHost = await attempt(async () => {
    const show = (r: ExecResult) => hideOutput(r, names);
    const env = await prepareNoHost(base, ctx.workPath('no-host'), ctx.workPath('gh-nibfin'), show);
    const read = async (args: string[]): Promise<StatusOutput> => {
      const r = await ghNibfin(args, env);
      return { command: `gh nibfin ${args.join(' ')} without nibfin-host`, stdout: r.stdout, shown: show(r) };
    };
    const readJson = () => read(['status', '--json']);
    const json = await untilListed(await readJson(), readJson, (o) => noHostIssueNumbers(o, execution));
    return { json, text: await read(['status']) };
  });
  if ('error' in noHost) c.unjudged('R5.90', `not exercised without nibfin-host: ${noHost.error}`);
  else
    judgeNoHost(c, {
      ...noHost.value,
      validate,
      workerUrl: nibfinFacts(ctx).nibfinHost?.worker,
      owner: me.login,
      sandboxes,
      issue: { repo: execution, number: issueA.number },
    });
  return outcomeOf(
    c,
    notReached,
    "both status views match the schema and agree with the host, GitHub and the Worker on nibfin-host, its slots, the login, the queue, Issues, blockers, jobs, permissions and registrations; status wrote nothing; it read the Worker in nibfin-host's settings and, without nibfin-host, the owner's installation with the guide to station add; it showed the commit of the Worker's /live",
  );
}

/**
 * Judges that `status` shows the nibfin-core commit the Worker reports on `/live` (Proposal R5.93):
 * `nibfin.build` of the JSON is one of the two `/live` builds read around it, absent only when both
 * name none, and the text's Worker line shows it.
 */
export function judgeWorkerBuild(
  c: Check,
  o: {
    json: { command: string; data: { nibfin?: { build?: unknown; buildError?: unknown } } };
    text: { command: string; stdout: string };
    live: (string | null)[];
  },
): void {
  const { json, text, live } = o;
  const read = live.map((b) => b ?? 'null').join(' and ');
  const { build, buildError } = json.data.nibfin ?? {};
  const commits = live.filter((b): b is string => b !== null);
  const matches = build === undefined || build === '' ? !commits.length : typeof build === 'string' && commits.includes(build);
  c.that(
    matches,
    'R5.93',
    `${json.command}: nibfin.build is ${build === undefined ? 'missing' : JSON.stringify(build)}${buildError === undefined ? '' : ` (nibfin.buildError ${JSON.stringify(buildError)})`}, but /live reported ${read} around it`,
  );
  if (!commits.length) return;
  const line = text.stdout.split(/\r?\n/).find((l) => l.startsWith('Nibfin Worker '));
  c.that(
    line !== undefined && commits.some((b) => line.includes(`build ${b}`)),
    'R5.93',
    `${text.command}: the Worker line of the text output is ${line === undefined ? 'missing' : `"${line.trim()}"`}, expected it to show build ${commits.join(' or ')}`,
  );
}

/**
 * The public Repository of another owner that stands in when the sandboxes' owner has no public one
 * that is not registered: `READ_ONLY_REPO`, only while GitHub reports it as public and no
 * registration list that was read has it. Throws with the cause otherwise.
 */
async function foreignUnregistered(gh: GitHub, registered: string[], sandboxes: string[]): Promise<string> {
  const { data } = await gh.rest<PublicRepo & { private?: unknown }>('GET', `/repos/${READ_ONLY_REPO}`);
  if (data.private !== false) throw new Error(`GitHub does not report ${READ_ONLY_REPO} as public`);
  const free = unregisteredRepo([{ full_name: READ_ONLY_REPO, open_issues_count: data.open_issues_count }], registered, sandboxes);
  if (free === undefined) throw new Error(`nibfin.workers[].repos has ${READ_ONLY_REPO} too`);
  return free;
}

/**
 * Waits until Nibfin finished a job of the Issue that has the Worker's record and, from Podman, its
 * id and exit code. Only this Issue's jobs reach the wait, so its timeout can quote no other one.
 */
async function finishedJob(host: RunnerHost, repo: string, issue: Issue): Promise<Read<IssueJob>> {
  const complete = (j: IssueJob) => j.id !== undefined && j.exitCode !== undefined;
  const succeeded = (j: IssueJob) => complete(j) && j.exitCode === 0 && j.result === 'success';
  const what = `a finished Nibfin job of ${repo}#${issue.number} with a record in nibfin.workers[].records of gh nibfin status --json and an exit code in Podman's event log`;
  let last: IssueJob[] = [];
  let failed: string | undefined;
  try {
    last = await waitFor(
      async () => {
        failed = undefined;
        try {
          const jobs = await readFinishedJobs(host, [repo], Date.parse(issue.created_at) - 60_000);
          return (last = jobs.filter((j) => j.repo.toLowerCase() === repo.toLowerCase() && j.issue === issue.number));
        } catch (error) {
          failed = message(error);
          throw error;
        }
      },
      (jobs) => jobs.some(complete),
      { what, deadlineMs: JOB_DEADLINE_MS, intervalMs: 15_000, signal: host.signal, now: () => host.now(), sleep: (ms) => host.sleep(ms) },
    );
  } catch (error) {
    if (host.signal.aborted) throw error;
    const seen = last.at(-1);
    const why = failed !== undefined ? `the last read failed: ${failed}` : seen ? `last seen: ${describeJob(seen)}` : 'it had none';
    return { error: `timed out after ${JOB_DEADLINE_MS / 1000} s waiting for ${what}; ${why}` };
  }
  const good = last.find(succeeded);
  if (good) return { value: good };
  return { error: `no Nibfin job of ${repo}#${issue.number} ended with success and exit code 0; last seen: ${describeJob(last.filter(complete).at(-1) as IssueJob)}` };
}

/**
 * Waits until GitHub's search for the open `scope` Issues assigned to `login` returns #`want` of
 * `repo` and not #`not`, which has no `scope`. Until then the person view cannot be judged, so the
 * timeout is run state. It quotes only Issue numbers of `repo` and counts the other results.
 * Returns the result that satisfied the wait.
 */
async function searchedFixture(
  gh: GitHub,
  host: RunnerHost,
  { repo, login, want, not }: { repo: string; login: string; want: number; not: number },
): Promise<Read<Searched>> {
  const query = `is:issue is:open label:scope assignee:${login}`;
  const what = `GitHub search "${query}" (login searched: ${login}) to return ${repo}#${want} and not #${not}`;
  let last: Searched | undefined;
  let failed: string | undefined;
  try {
    await waitFor(
      async () => {
        failed = undefined;
        try {
          const items = await gh.list<{ number: number; repository_url: string }>(`/search/issues?q=${encodeURIComponent(query)}`, 'items');
          const here = items.filter((i) => i.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`));
          return (last = { numbers: here.map((i) => i.number), others: items.length - here.length });
        } catch (error) {
          failed = message(error);
          throw error;
        }
      },
      (found) => found.numbers.includes(want) && !found.numbers.includes(not),
      { what, deadlineMs: SEARCH_DEADLINE_MS, intervalMs: SEARCH_INTERVAL_MS, signal: host.signal, now: () => host.now(), sleep: (ms) => host.sleep(ms) },
    );
  } catch (error) {
    if (host.signal.aborted) throw error;
    const returned = last
      ? `search last returned ${searchResult(last, repo)}` +
        (last.numbers.includes(not) ? `, listing #${not}, which has no scope label` : '')
      : 'search returned no result';
    const why = failed === undefined ? '' : `; the last read failed: ${failed}`;
    return { error: `timed out after ${SEARCH_DEADLINE_MS / 1000} s waiting for ${what}; ${returned}${why}` };
  }
  return { value: last as Searched };
}

export const statusViews: Scenario = {
  id: 'status-views',
  rules: ['R5.42', 'R5.43', 'R5.44', 'R5.45', 'R5.46', 'R5.47', 'R5.48', 'R5.49', 'R5.50', 'R5.90', 'R5.93'],
  platforms: ['linux'],
  requires: ['nibfin'],
  run: (ctx) => runStatusViews(ctx),
};
