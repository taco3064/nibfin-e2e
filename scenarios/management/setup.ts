import type { ExecResult } from '../../src/host/exec.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { Check, message, precondition, redact, tail } from '../lib/check.ts';
import { redact as redactValues } from '../lib/checks.ts';
import { nibfinFacts } from '../lib/github.ts';
import { cloudflareLine, readHostStatus, sameUrl, workerOfOwner } from '../lib/host-status.ts';

export interface ReadBackItem {
  confirmed: boolean;
  /** `<action> <target>: <state>`, with the reason when not confirmed. */
  text: string;
}

export interface ReadBack {
  items: ReadBackItem[];
}

/** The items of a command's read-back on stdout, one line each. */
export function parseReadBack(stdout: string): ReadBack {
  const out: ReadBack = { items: [] };
  for (const line of stdout.split(/\r?\n/)) {
    const item = /^\s*\[(confirmed|not confirmed)\]\s+(.*?)\s*$/.exec(line);
    if (item) out.items.push({ confirmed: item[1] === 'confirmed', text: item[2] as string });
  }
  return out;
}

/** The item with this action and target, or why there is not exactly one, quoting the lines read. */
export function stateOf(
  items: ReadBackItem[],
  label: string,
): { confirmed: boolean; state: string } | { problem: string } {
  const found = items.filter((i) => i.text.startsWith(`${label}:`));
  const [item] = found;
  if (item && found.length === 1) return { confirmed: item.confirmed, state: item.text.slice(label.length + 1).trim() };
  const lines = (found.length ? found : items).map((i) => `[${i.confirmed ? 'confirmed' : 'not confirmed'}] ${i.text}`);
  return {
    problem:
      `the read-back lists "${label}" ${found.length ? `${found.length} times` : 'not at all'}; ` +
      `lines read: ${lines.join(' | ') || 'none'}`,
  };
}

/**
 * Hides what a reason or a log must not show: the secret values, long hexadecimal ids and email
 * addresses. Apply it to a whole text before the text is shortened, so no part of a value is left at
 * the cut.
 */
export function hider(values: string[]): (text: string) => string {
  return (text) =>
    redact(redactValues(text, values))
      .replace(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/gi, '<id>')
      .replace(/[\w.+%-]+(?:@|%40)[\w-]+(?:\.[\w-]+)+/g, '<email>');
}

/** A line that opens the App's install page or waits there for a person. */
const INSTALL_STEP = /Install the Nibfin App: choose|waiting for you to install|install page opened|\/installations\/new\b/i;
/** An item that would make something, which `setup` of an installed App never does. */
const CREATES = /\b(create|deploy|write|sync)\w*\b.*\b(App|Worker|secrets?|webhook|gist)\b/i;

/**
 * Judges what one `gh nibfin setup --yes` printed where the App is already installed on `owner`
 * (Proposal R5.80): it exits 0, reports that installation, covering every sandbox, and neither
 * creates anything nor opens the install page nor mentions Cloudflare. `r` must already be hidden.
 */
export function judgeSetup(c: Check, r: ExecResult, owner: string, sandboxes: string[]): void {
  const command = 'gh nibfin setup --yes';
  const fail = (problem: string) => c.fail('R5.80', `${command}: ${problem}`);
  c.that(r.code === 0, 'R5.80', `${command} exited ${r.code}: ${tail(r)}`);
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).map((l) => l.trim());

  const account = lines.map((l) => /^account:\s*(\S+)/.exec(l)?.[1]).find((a) => a !== undefined);
  c.that(
    account?.toLowerCase() === owner.toLowerCase(),
    'R5.80',
    `${command} reads back the account ${account ?? '(none)'}, expected ${owner}: ${tail(r)}`,
  );

  const item = /^\[(?:no change|confirmed)\]\s+check or open installation of \S+ on (\S+?)(?:\s+\([^)]*\))?:\s*installed on (?:all|selected) repositories\b/;
  if (!lines.some((l) => item.exec(l)?.[1]?.toLowerCase() === owner.toLowerCase()))
    fail(`no item says that the App is installed on ${owner}: ${tail(r)}`);
  for (const l of lines.filter((x) => x.startsWith('[not confirmed]'))) fail(`the read-back has ${l}`);

  const repositories = lines.map((l) => /^repositories:\s*(.*)$/.exec(l)?.[1]).find((v) => v !== undefined);
  if (repositories === undefined) fail(`no repositories: line names what the installation covers: ${tail(r)}`);
  else if (repositories.trim() !== 'all') {
    const named = repositories.toLowerCase().split(/[\s,]+/);
    const missing = sandboxes.filter((s) => !named.includes(s.toLowerCase()));
    if (missing.length) fail(`the installation's repositories (${repositories}) do not list ${missing.join(' and ')}`);
  }

  // The notes are advice, not what the command does.
  for (const l of lines.filter((x) => !x.startsWith('- ') && CREATES.test(x)))
    fail(`creates or deploys something, in the line "${l}"`);
  const opened = lines.find((l) => INSTALL_STEP.test(l));
  if (opened !== undefined) fail(`opens the install page or waits for an install although the App is installed, in the line "${opened}"`);
  const cloud = cloudflareLine(lines.join('\n'));
  if (cloud !== undefined) fail(`mentions Cloudflare, in the line "${cloud}"`);
}

async function rerun(ctx: RunContext): Promise<ScenarioOutcome> {
  // Registering the host read no Repository here, so the command has none to read either.
  const cwd = nibfinFacts(ctx).runnerAddDir;
  if (cwd === undefined) return precondition('the nibfin step recorded no directory outside any Repository; setup was not run');
  const owner = await ctx.ownerLogin();
  const hide = hider(ctx.secretValues());
  const c = new Check();
  const raw = await ctx.ghNibfin(['setup', '--yes'], { cwd });
  judgeSetup(c, { code: raw.code, stdout: hide(raw.stdout), stderr: hide(raw.stderr) }, owner, [
    ctx.sandbox.execution,
    ctx.sandbox.peer,
  ]);

  // The installation as another command reads it, from the same shared Worker.
  await c.part('R5.80', async () => {
    const status = await readHostStatus((args) => ctx.ghNibfin(args)).catch((error: unknown) => {
      throw new Error(`the installation was not compared with gh nibfin status --json: ${hide(message(error))}`, { cause: error });
    });
    const worker = workerOfOwner(status, owner);
    c.that(
      worker !== undefined && sameUrl(worker.url, STAGING_WORKER_URL),
      'R5.80',
      `gh nibfin status --json lists ${worker ? `the installation of ${owner} on ${worker.url}` : `no installation of ${owner}`}, expected it on ${STAGING_WORKER_URL}`,
    );
  });
  const out = c.outcome(
    `gh nibfin setup --yes reported the App as already installed on ${owner}, covering both sandboxes, and the shared Worker lists ` +
      'that installation; it created and deployed nothing, opened no install page and mentioned no Cloudflare. Not proven: ' +
      'the first install and the wait for it, which need the App uninstalled and a click on GitHub, and an organization, which the gate does not have',
  );
  return { ...out, reason: hide(out.reason) };
}

/**
 * Reruns `gh nibfin setup` for the test owner, on whose account the staging App is installed, and
 * checks that it only reports the installation and creates nothing (Proposal R5.80). The gate cannot
 * uninstall the App, so the first install is not run.
 */
export const setup: Scenario = {
  id: 'setup',
  rules: ['R5.80'],
  platforms: ['linux'],
  requires: ['nibfin'],
  run: (ctx) => rerun(ctx),
};
