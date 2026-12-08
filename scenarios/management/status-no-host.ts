// `gh nibfin status` as a machine without nibfin-host runs it (Proposal R5.89, R5.90), and where the
// output of a status shows a Cloudflare login.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';
import type { HostContext } from '../../src/types.ts';
import { message } from '../lib/check.ts';
import type { Check } from '../lib/check.ts';
import { commandOutput, errorLine, listsRepo, parseHostStatus, workerAt } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { shQuote } from '../lib/vm.ts';
import { detectCloudflareLogin } from '../lib/worker-gist.ts';
import type { PersonView } from './status-view-checks.ts';

/** What `status-views` needs from the host: its `gh nibfin` and `gh` also take variables. */
export interface StatusHost extends RunnerHost {
  ghNibfin: HostContext['ghNibfin'];
  gh: HostContext['gh'];
}

// --- A Cloudflare login in the output --------------------------------------------------------

/** Text output without the lines that name an Issue, which hold its title. */
const withoutIssueLines = (text: string) =>
  text
    .split(/\r?\n/)
    .filter((l) => !/#\d/.test(l))
    .join('\n');

/**
 * The first line of a status output that shows a Cloudflare login. Issue titles are left out, because
 * a title may mention one and may be private: every `issues` value of JSON, and the lines of text that
 * hold an Issue number.
 */
export function statusLogin(r: Pick<ExecResult, 'stdout' | 'stderr'>): { line: string } | undefined {
  let stdout: string;
  try {
    const v: unknown = JSON.parse(r.stdout);
    stdout = JSON.stringify(v, (key, x: unknown) => (key === 'issues' ? undefined : x), 1);
  } catch {
    stdout = withoutIssueLines(r.stdout);
  }
  return detectCloudflareLogin(r.stderr) ?? detectCloudflareLogin(stdout);
}

/** Judges that a status, run without a Cloudflare credential, shows no Cloudflare login (Proposal R5.90). */
export function judgeNoLogin(c: Check, command: string, shown: Pick<ExecResult, 'stdout' | 'stderr'>): void {
  const login = statusLogin(shown);
  if (login) c.fail('R5.90', `${command} shows a Cloudflare login in the line "${login.line}"; it must read the Worker without one`);
}

// --- The context without nibfin-host ---------------------------------------------------------

/**
 * A `podman` that puts the host's own `XDG_DATA_HOME` back before it runs the real one. Rootless Podman
 * keeps its storage there, so without this the replaced directory would start a second store beside the
 * Owner's.
 */
export function podmanScript(podman: string, dataHome: string | undefined): string {
  const restore = dataHome === undefined ? 'unset XDG_DATA_HOME' : `export XDG_DATA_HOME=${shQuote(dataHome)}`;
  return `#!/bin/sh\n${restore}\nexec ${shQuote(podman)} "$@"\n`;
}

/**
 * Prepares `dir` and returns the variables that make `gh nibfin` see no nibfin-host. nibfin-host's files
 * are under `XDG_DATA_HOME`, and so are gh's extensions, so the built extension is linked there. The
 * Owner's files and service stay as they are. `show` hides what a failure may not quote.
 */
export async function prepareNoHost(
  host: Pick<StatusHost, 'exec' | 'gh' | 'env'>,
  dir: string,
  clone: string,
  show: (r: ExecResult) => ExecResult,
): Promise<Record<string, string>> {
  const [data, bin] = [join(dir, 'data'), join(dir, 'bin')];
  rmSync(dir, { recursive: true, force: true });
  for (const d of [data, bin]) mkdirSync(d, { recursive: true });
  const install = await host.gh(['extension', 'install', '.'], { cwd: clone, env: { XDG_DATA_HOME: data } });
  if (install.code !== 0)
    throw new Error(`gh extension install . with its own XDG_DATA_HOME exited ${install.code}: ${commandOutput(show(install))}`);
  const which = await host.exec(['which', 'podman']);
  const podman = which.stdout.trim().split('\n')[0] ?? '';
  if (which.code !== 0 || !isAbsolute(podman)) throw new Error(`which podman exited ${which.code}: ${commandOutput(show(which))}`);
  writeFileSync(join(bin, 'podman'), podmanScript(podman, host.env.XDG_DATA_HOME), { mode: 0o755 });
  return { XDG_DATA_HOME: data, PATH: [bin, host.env.PATH].filter(Boolean).join(':') };
}

// --- What status says there ------------------------------------------------------------------

/** One finished status command; `shown` is its output without other repositories' names, the only one quoted. */
export interface StatusOutput {
  command: string;
  /** As printed, for the schema. */
  stdout: string;
  shown: ExecResult;
}

/** Whether a text says that there is no host and names `runner add`, whatever the sentence is. */
const guides = (text: string) => /\b(no|none)\b/i.test(text) && /\bhost\b/i.test(text) && /\brunner add\b/i.test(text);

/** The Issues the person view's JSON lists for `repo`. */
export const issuesOf = (data: PersonView, repo: string) =>
  (data.repos ?? []).find((r) => r.repo.toLowerCase() === repo.toLowerCase())?.issues ?? [];

/**
 * The Issue numbers the JSON without nibfin-host lists for `repo`, or undefined when the output is not
 * one whose list is judged: a failed command, no JSON, or a context that does not show an absent host.
 */
export function noHostIssueNumbers(json: StatusOutput, repo: string): number[] | undefined {
  if (json.shown.code !== 0) return undefined;
  try {
    if (parseHostStatus(json.shown.stdout).host !== 'absent') return undefined;
    return issuesOf(JSON.parse(json.shown.stdout) as PersonView, repo).map((i) => i.number);
  } catch {
    return undefined;
  }
}

/**
 * Judges the JSON and text output of `status` on a machine without nibfin-host (Proposal R5.89, R5.90):
 * the gist's Worker with what needs no host key, none of what needs it, and the guide to `runner add`.
 * `issue` has a finished job in the Worker's records, so that it has none here shows they were not read.
 * A context in which status still sees a host, or cannot tell, is not exercised. When the JSON does
 * not list `issue`, nothing is recorded for it and the Issue numbers listed for its repository are
 * returned: the view is built from GitHub's search, so the caller decides what its absence means.
 */
export function judgeNoHost(
  c: Check,
  o: {
    json: StatusOutput;
    text: StatusOutput;
    validate: (value: unknown) => string[];
    /** The Worker in the owner's gist; undefined when it could not be read, which is reported on its own. */
    gistUrl: string | undefined;
    sandboxes: string[];
    issue: { repo: string; number: number };
  },
): { unlisted: number[] } | undefined {
  const { json, text } = o;
  const that = (ok: boolean, problem: string, rule = 'R5.90') => c.that(ok, rule, `${json.command}: ${problem}`);
  if (!that(json.shown.code === 0, `exited ${json.shown.code}: ${commandOutput(json.shown)}`)) {
    judgeNoLogin(c, json.command, json.shown);
    return undefined;
  }
  let status: HostStatus;
  let data: PersonView;
  try {
    status = parseHostStatus(json.shown.stdout);
    data = JSON.parse(json.shown.stdout) as PersonView;
  } catch (error) {
    that(false, message(error));
    return undefined;
  }
  const because = (...errors: (HostStatus['error'] | undefined)[]) => {
    const said = errors.filter((e) => e !== undefined).map(errorLine);
    return said.length ? ` (${said.join(', ')})` : '';
  };
  if (status.host !== 'absent') {
    that(false, `not exercised: nibfin.host is ${status.host}, expected absent with an empty XDG_DATA_HOME${because(status.hostError, status.nibfinHost?.error)}`);
    return undefined;
  }

  const errors = o.validate(JSON.parse(json.stdout));
  that(!errors.length, `does not match status.schema.json: ${errors.join('; ')}`);
  that(
    status.path === 'worker' && status.source === 'gist' && status.error === undefined,
    `nibfin.path and source are ${status.path} and ${status.source ?? 'missing'}${because(status.error)}, expected worker and gist without an error`,
  );
  const installed = status.nibfinHost?.installed;
  that(installed === false, `host.nibfinHost.installed is ${String(installed)}, expected false`);

  if (o.gistUrl !== undefined) {
    const w = workerAt(status, o.gistUrl);
    if (!w) that(false, `nibfin.workers lists ${status.workers.map((x) => x.url).join(', ') || 'none'}, but workerUrl in the owner's gist is ${o.gistUrl}`, 'R5.89');
    else {
      that(w.queue !== undefined && w.queueError === undefined, `nibfin.workers[].queue of ${w.url} is ${w.queue ? 'given with an error' : 'missing'}${because(w.queueError)}`);
      const missing = o.sandboxes.filter((s) => !listsRepo(w, s));
      that(
        !missing.length && w.reposError === undefined,
        `nibfin.workers[].repos of ${w.url} ${missing.length ? `does not list ${missing.join(' and ')}` : 'is given with an error'}${because(w.reposError)}`,
      );
    }
  }

  for (const w of status.workers) {
    const keyed = (['hosts', 'records'] as const).filter((k) => w[k] !== undefined);
    that(!keyed.length, `nibfin.workers[] of ${w.url} has ${keyed.join(' and ')}, which need the host key`);
    that(w.statusError !== undefined, `nibfin.workers[] of ${w.url} has no statusError that says why its hosts and records were not read`);
  }
  const at = `${o.issue.repo}#${o.issue.number}`;
  const issues = issuesOf(data, o.issue.repo);
  const listed = issues.find((i) => i.number === o.issue.number);
  const unlisted = listed ? undefined : { unlisted: issues.map((i) => i.number) };
  if (listed) {
    const done = (listed.jobs ?? []).filter((j) => j.state === 'done');
    that(!done.length, `${at} has in jobs the finished ${done.map((j) => `${j.stage} job started ${j.startedAt}`).join(', ')}, which needs the host key`);
    that(listed.jobsError !== undefined, `${at} has no jobsError that says why its finished jobs were not read`);
  }

  const note = data.nibfin?.note;
  that(
    typeof note === 'string' && guides(note),
    `nibfin.note is ${note === undefined ? 'missing' : JSON.stringify(note)}, expected that this machine has no host and to run runner add`,
  );
  judgeNoLogin(c, json.command, json.shown);

  if (text.shown.code !== 0) c.fail('R5.90', `${text.command}: exited ${text.shown.code}: ${commandOutput(text.shown)}`);
  else {
    const lines = withoutIssueLines(text.shown.stdout).split('\n');
    c.that(lines.some(guides), 'R5.90', `${text.command}: the text output has no line that says this machine has no host and names runner add`);
    const url = o.gistUrl?.replace(/\/$/, '');
    if (url !== undefined)
      c.that(lines.some((l) => l.includes(url)), 'R5.89', `${text.command}: the text output does not show ${url}, the workerUrl in the owner's gist`);
  }
  judgeNoLogin(c, text.command, text.shown);
  return unlisted;
}
