// Proposal R5.34: `login [claude]` logs in again through the CLI's own login (§6); `login` is not
// offered when the station has no job place of that provider. Claude is logged in on the gate host.
// The first-login clause of R5.34 (guided by `station add`) and R5.30 are not tested by e2e: every
// route to a first login needs a provider that is not logged in, and the gate holds only the claude
// login its real-AI legs need (see coverage-map.json). The station normally runs scripted (Proposal
// R8.27), so it has no claude: `login claude` must be refused with the error code `no_stations`
// (Proposal R5.103) without starting anything. The scenario then puts the station's jobs on claude
// itself and restores them afterwards: `login claude` must reach the CLI's login guide (abandoned
// there, never authorized), and while the guide is shown the login runs the CLI's own login in an
// interactive container from the Jobs' image (Proposal R6.11).
import { CLAUDE_VOLUME, IMAGE_DIGEST } from '../../src/host/config.ts';
import type { RunContext } from '../../src/types.ts';
import { claudeLoggedIn, defineScenario } from '../dashboard/support.ts';
import type { Secrets } from '../dashboard/support.ts';
import { downProblem, hostText, readHostStatus } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { requireProvider, withClaudeSlots } from '../lib/runner-env.ts';
import { runnerHostOf, withRunnerHistory } from '../lib/runners.ts';
import { checkLoginContainer, jobImageId } from './login-container.ts';
import type { LoginCheck } from './login-container.ts';
import {
  guideTail,
  loginGuide,
  loginRefusal,
  PASTE_PROMPT,
  providerSlots,
  SUCCESS_LINE,
  volumeContainers,
  volumeExists,
  waitForOutput,
} from './login-guide.ts';

/** Allows for `--pull=newer` of the login image. */
const GUIDE_MS = 10 * 60_000;
const PROMPT_MS = 30_000;
const GONE_MS = 10_000;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Snapshot {
  /** The claude concurrent jobs nibfin-host reported inside the claude window, before the attempt. */
  claudeSlots: number;
  claudeContainers: Set<string>;
}

/** One read of `gh nibfin status --json`: the parsed nibfin-host part and the whole output for the logins. */
async function readStatus(ctx: RunContext): Promise<{ status: HostStatus; raw: unknown }> {
  let stdout = '';
  const status = await readHostStatus(async (args) => {
    const r = await ctx.ghNibfin(args);
    stdout = r.stdout;
    return r;
  });
  return { status, raw: JSON.parse(stdout) };
}

/**
 * Why the run cannot start: claude not logged in, nibfin-host's station unreadable, or claude
 * already on the station (the refusal check needs a station without it). Run state, never R5.34.
 */
export function startProblem(status: HostStatus, raw: unknown): string | undefined {
  if (!claudeLoggedIn(raw))
    return 'gh nibfin status --json does not report claude logged in; expected the provisioned claude login';
  const claude = providerSlots(status, 'claude');
  if (claude === undefined) return `gh nibfin status --json gives no readable nibfin-host station; ${hostText(status)}`;
  if (claude > 0)
    return `gh nibfin status --json shows claude on this host's station (${claude} concurrent job(s)) before the refusal check; expected the scripted station; ${hostText(status)}`;
  return undefined;
}

/** Why the claude window is wrong: it needs claude on the station. */
export function windowProblem(status: HostStatus): string | undefined {
  const claude = providerSlots(status, 'claude');
  if (claude === undefined) return `gh nibfin status --json gives no readable nibfin-host station; ${hostText(status)}`;
  if (claude === 0)
    return `gh nibfin status --json shows no claude on this host's station inside the claude window; ${hostText(status)}`;
  return undefined;
}

/** What is wrong after the station was restored; `serving` says whether nibfin-host served before. */
export function readBackProblems(status: HostStatus, raw: unknown, serving: boolean): string[] {
  const problems: string[] = [];
  if (!claudeLoggedIn(raw)) problems.push('claude is no longer logged in');
  if (serving) {
    const down = downProblem(status);
    if (down !== undefined) problems.push(`nibfin-host was serving before but ${down}; ${hostText(status)}`);
  }
  return problems;
}

const fresh = async (ctx: RunContext, volume: string, known: Set<string>) =>
  (await volumeContainers(ctx, volume)).filter((id) => !known.has(id));

/** `login claude`: the CLI's own login guide while claude is logged in; abandoned at the guide. */
async function relogin(
  ctx: RunContext,
  snap: Snapshot,
  secrets: Secrets,
  child: ReturnType<RunContext['startGhNibfin']>,
  image: { digest: string; id: string },
  login: { check?: LoginCheck },
): Promise<string> {
  const remember = () => loginGuide(child.output()).secrets.forEach((s) => secrets.add(s));
  const waited = await waitForOutput(child, (o) => loginGuide(o).url, GUIDE_MS, { signal: ctx.signal });
  remember();
  if (waited.end !== 'found') {
    const out = child.output();
    const how = {
      exited: 'the command exited first',
      timeout: `no step line within ${GUIDE_MS / 60_000} min`,
      aborted: 'the run budget ended the wait',
      found: '',
    }[waited.end];
    const success = SUCCESS_LINE.test(out) ? '; the output shows a login success line instead' : '';
    throw new Error(
      `R5.34: expected gh nibfin login claude to go on to the CLI's own login and print its guide (an "open https://…" step) while claude is logged in; observed: ${how}${success}: ${guideTail(out) || '(no output)'}`,
    );
  }
  // R6.11 while the guide is shown, before the command is stopped; held as a value so R5.34 still runs.
  login.check = await checkLoginContainer(ctx, child, CLAUDE_VOLUME, snap.claudeContainers, image);
  const prompt = await waitForOutput(child, (o) => (PASTE_PROMPT.test(o) ? true : undefined), PROMPT_MS, {
    signal: ctx.signal,
  });
  remember();
  // Abandon: never write to stdin, stop the whole process group.
  await child.stop();
  remember();
  const end = Date.now() + GONE_MS;
  let left = await fresh(ctx, CLAUDE_VOLUME, snap.claudeContainers);
  while (left.length && Date.now() < end) {
    await sleep(1000);
    left = await fresh(ctx, CLAUDE_VOLUME, snap.claudeContainers);
  }
  if (left.length)
    ctx.log(
      `${left.length} login container(s) on ${CLAUDE_VOLUME} still there ${GONE_MS / 1000} s after stopping login claude; cleanup removes them`,
    );
  return `gh nibfin login claude went on to the CLI's own login and printed "open <URL>"${prompt.end === 'found' ? ' and the paste prompt' : ''} while claude was logged in; abandoned`;
}

/** `login claude` on a station without claude: refused with `no_stations`, and nothing started. */
async function refusal(ctx: RunContext, secrets: Secrets): Promise<string> {
  const volume = await volumeExists(ctx, CLAUDE_VOLUME);
  const known = new Set(await volumeContainers(ctx, CLAUDE_VOLUME));
  const r = await ctx.ghNibfin(['login', 'claude'], { input: '' });
  const out = `${r.stdout}\n${r.stderr}`;
  loginGuide(out).secrets.forEach((s) => secrets.add(s));
  const seen = loginRefusal(r.code, out, 'claude');
  if (!seen.refused) {
    throw new Error(
      `R5.34: expected gh nibfin login claude to be refused (non-zero exit naming no_stations or station add claude) on a station without claude; observed: exit ${r.code}${seen.guide ? ', a login guide' : ''}: ${guideTail(out) || '(no output)'}`,
    );
  }
  if (!seen.code)
    throw new Error(
      `R5.103: expected the refusal of gh nibfin login claude to carry the error code no_stations; observed: exit ${r.code}: ${guideTail(out) || '(no output)'}`,
    );
  const problems: string[] = [];
  if ((await volumeExists(ctx, CLAUDE_VOLUME)) !== volume)
    problems.push(`the Claude login volume ${CLAUDE_VOLUME} ${volume ? 'is gone' : 'was created'}`);
  const started = await fresh(ctx, CLAUDE_VOLUME, known);
  if (started.length) {
    problems.push(`${started.length} new container(s) mount ${CLAUDE_VOLUME}`);
    await ctx.exec(['podman', 'rm', '--force', ...started]).catch(() => undefined);
  }
  if (problems.length)
    throw new Error(
      `R5.34: expected gh nibfin login claude to start no login, container or volume when refused; observed: ${problems.join('; ')}: ${guideTail(out) || '(no output)'}`,
    );
  return `gh nibfin login claude was refused on the station without claude (exit ${r.code}, no_stations, names station add claude) and started no login, container or volume`;
}

/** Stops the login and removes containers the attempt left; returns the problems. */
async function cleanup(ctx: RunContext, snap: Snapshot, stop: () => Promise<unknown>): Promise<string[]> {
  const problems: string[] = [];
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      problems.push(`${what}: ${errorText(e)}`);
    }
  };
  await step('stopping login claude', async () => void (await stop()));
  await step(`removing new containers on ${CLAUDE_VOLUME}`, async () => {
    const ids = await fresh(ctx, CLAUDE_VOLUME, snap.claudeContainers);
    if (ids.length) await ctx.exec(['podman', 'rm', '--force', ...ids]);
    const left = await fresh(ctx, CLAUDE_VOLUME, snap.claudeContainers);
    if (left.length) problems.push(`${left.length} new container(s) still mount ${CLAUDE_VOLUME}`);
  });
  return problems;
}

/** Run-state guard after the restore: later scenarios need claude's login and a serving nibfin-host. */
async function readBack(ctx: RunContext, serving: boolean): Promise<string[]> {
  let last: string[] = [];
  for (let i = 0; i < 6; i++) {
    const { status, raw } = await readStatus(ctx);
    last = readBackProblems(status, raw, serving);
    if (!last.length) break;
    if (i < 5) await sleep(10_000);
  }
  return last;
}

export const loginCommand = defineScenario({
  id: 'login-command',
  rules: ['R5.34', 'R5.103', 'R6.11'],
  requires: ['nibfin'],
  // A real-AI smoke scenario (Proposal R8.27): it drives the real CLI's login guide.
  realAi: true,
  async run(ctx, secrets) {
    const host = runnerHostOf(ctx);
    // The station starts on scripted (Proposal R8.27); a failure here is run state and names an earlier
    // scenario's station loss, so an R5.34 failure is never blamed on it.
    await withRunnerHistory(ctx.github, () => requireProvider(host, 'scripted'));
    let serving: boolean;
    try {
      const { status, raw } = await readStatus(ctx);
      const bad = startProblem(status, raw);
      if (bad !== undefined) throw new Error(bad);
      serving = downProblem(status) === undefined;
    } catch (e) {
      throw new Error(`run state: ${errorText(e)}`, { cause: e });
    }
    const passed: string[] = [];
    const problems: string[] = [];
    const failures: string[] = [];
    const attemptFailure = (e: unknown) => {
      const text = errorText(e);
      return /^R5\.(34|103): /.test(text) ? text : `R5.34: the attempt failed: ${text}`;
    };
    let claudeSlots = 0;
    let check: LoginCheck | undefined;
    // `login` is not offered for a provider the station lacks (Proposal R5.34), so it is refused
    // while the station runs scripted only.
    try {
      passed.push(await refusal(ctx, secrets));
    } catch (e) {
      failures.push(attemptFailure(e));
    }
    // The station is then put on claude for the login checks; withClaudeSlots restores it afterwards.
    try {
      await withClaudeSlots(host, async () => {
        const { status } = await readStatus(ctx);
        const bad = windowProblem(status);
        if (bad !== undefined) throw new Error(`run state: ${bad}`);
        claudeSlots = providerSlots(status, 'claude') ?? 0;
        const imageRef = status.nibfinHost?.image;
        const digest = IMAGE_DIGEST.exec(imageRef ?? '')?.[1];
        if (digest === undefined)
          throw new Error(`run state: nibfin-host runs the image ${imageRef ?? '(none named)'}, expected an image pinned by digest`);
        const image = { digest, id: await jobImageId(ctx, digest) };
        const snap: Snapshot = {
          claudeSlots,
          claudeContainers: new Set(await volumeContainers(ctx, CLAUDE_VOLUME)),
        };
        const child = ctx.startGhNibfin(['login', 'claude']);
        const login: { check?: LoginCheck } = {};
        try {
          passed.push(await relogin(ctx, snap, secrets, child, image, login));
        } catch (e) {
          failures.push(attemptFailure(e));
        } finally {
          check = login.check;
          loginGuide(child.output()).secrets.forEach((s) => secrets.add(s));
          problems.push(...(await cleanup(ctx, snap, () => child.stop())));
          loginGuide(child.output()).secrets.forEach((s) => secrets.add(s));
        }
        return '';
      });
    } catch (e) {
      problems.push(errorText(e).replace(/^run state: /, ''));
    }
    try {
      problems.push(...(await readBack(ctx, serving)));
    } catch (e) {
      problems.push(`read-back: ${errorText(e)}`);
    }
    // Order: run state, then R5.34 / R5.103, then R6.11.
    if (check !== undefined && 'failure' in check) failures.push(check.failure);
    else if (check === undefined && failures.length === 0) failures.push('R6.11 not checked: no login guide was shown');
    if (problems.length)
      throw new Error(
        `run state: after login-command: ${problems.join('; ')}${failures.length ? `; also ${failures.join('; also ')}` : ''}`,
      );
    if (failures.length) throw new Error(failures.join('; also '));
    const pass = check !== undefined && 'pass' in check ? check.pass : '';
    return `${[...passed, pass].filter(Boolean).join('; ')}; claude still logged in; the station's ${claudeSlots} concurrent job(s) were put on claude for the checks and restored`;
  },
});
