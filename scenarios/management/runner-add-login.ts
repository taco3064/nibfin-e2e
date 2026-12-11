// Proposal R5.30: `station add` for a provider that is not logged in yet goes on to guide
// the CLI's own login. Codex has no login on the gate host, so `station add codex` takes
// that path; the scenario stops at the guide and never authorizes. The same check is
// Proposal R5.34's first-login clause ("the first login is guided by station add").
// Proposal R6.11: while the guide is shown, the login runs the CLI's own login in an
// interactive container from the Jobs' image; the scenario samples Podman for it.
import { CODEX_VOLUME, IMAGE_DIGEST } from '../../src/host/config.ts';
import type { RunContext } from '../../src/types.ts';
import { claudeLoggedIn, defineScenario, providerLogin, statusJson } from '../dashboard/support.ts';
import type { Secrets } from '../dashboard/support.ts';
import { tail } from '../lib/check.ts';
import { downProblem, hostText, readHostStatus, slotTotal } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { mainDigest } from '../lib/image.ts';
import { IMAGE } from '../lib/observed-facts.ts';
import { runnerHostOf } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { listVolume } from '../lib/volume.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';
import {
  describeLogin,
  loginVerdict,
  otherImageLogin,
  parseIds,
  pickLogin,
  projectLogin,
  shortId,
} from './login-container.ts';
import type { CurrentMain, LoginContainer } from './login-container.ts';
import {
  guideTail,
  loginGuide,
  SUCCESS_LINE,
  volumeContainers,
  volumeExists,
  waitForOutput,
} from './login-guide.ts';

const PROVIDER = 'codex';
/** Allows for the first pull of the login image. */
const GUIDE_MS = 10 * 60_000;
const CODE_MS = 30_000;
/** How long the login container is sampled for once the guide is shown. */
const LOGIN_CONTAINER_MS = 60_000;
const SAMPLE_MS = 1_000;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Full IDs of the running containers that mount the Codex login volume (for sampling). */
async function runningVolumeContainers(ctx: RunContext): Promise<string[]> {
  const argv = ['podman', 'ps', '--no-trunc', '--filter', `volume=${CODEX_VOLUME}`, '--format', '{{.ID}}'];
  const r = await ctx.exec(argv);
  if (r.code !== 0) throw new Error(`${argv.slice(0, 5).join(' ')} exited ${r.code}: ${tail(r, 300)}`);
  return parseIds(r.stdout);
}

/** The local image id of the Jobs' pinned image `${IMAGE}@${digest}`. */
async function jobImageId(ctx: RunContext, digest: string): Promise<string> {
  const ref = `${IMAGE}@${digest}`;
  const r = await ctx.exec(['podman', 'image', 'inspect', '--format', '{{.Id}}', ref]);
  const id = r.stdout.trim();
  if (r.code !== 0 || !id)
    throw new Error(
      `run state: the Jobs' image ${ref} is not present locally (podman image inspect exited ${r.code}: ${tail(r, 300)})`,
    );
  return id;
}

type Child = ReturnType<RunContext['startGhNibfin']>;
type SampleEnd = 'found' | 'timeout' | 'exited' | 'aborted';

/**
 * Samples the running containers on the Codex login volume every second until one is the
 * login container, the deadline passes, the child exits or the run aborts. Only the
 * allowlisted projection of each inspect document is kept (raw output never reaches a
 * log or reason); a container gone between the listing and the inspect is skipped.
 */
async function sampleLogin(
  ctx: RunContext,
  child: Child,
  jobId: string,
  ms: number,
): Promise<{ end: SampleEnd; match?: LoginContainer; seen: LoginContainer[] }> {
  const deadline = Date.now() + ms;
  let exited = false;
  // As in waitForOutput: a pattern that never matches rejects only when the child exits.
  child.waitFor(/(?!)/, ms + 60_000).catch(() => {
    if (Date.now() < deadline) exited = true;
  });
  const seen = new Map<string, LoginContainer>();
  const all = () => [...seen.values()];
  for (;;) {
    const list: LoginContainer[] = [];
    for (const id of await runningVolumeContainers(ctx)) {
      const r = await ctx.exec(['podman', 'container', 'inspect', id]);
      if (r.code !== 0) continue;
      let c: LoginContainer | undefined;
      try {
        c = projectLogin(JSON.parse(r.stdout));
      } catch {
        c = undefined;
      }
      if (!c) continue;
      list.push(c);
      seen.set(describeLogin(c), c);
    }
    const { match } = pickLogin(list, jobId);
    if (match) return { end: 'found', match, seen: all() };
    if (exited) return { end: 'exited', seen: all() };
    if (ctx.signal?.aborted) return { end: 'aborted', seen: all() };
    if (Date.now() >= deadline) return { end: 'timeout', seen: all() };
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(SAMPLE_MS, deadline - Date.now()))));
  }
}

/** The R6.11 outcome, held as a value so R5.30's checks and the cleanup still run. */
type LoginCheck = { pass: string } | { failure: string };

async function checkLoginContainer(
  ctx: RunContext,
  child: Child,
  image: { digest: string; id: string },
): Promise<LoginCheck> {
  const ref = `${IMAGE}@${image.digest}`;
  let sample: Awaited<ReturnType<typeof sampleLogin>>;
  try {
    sample = await sampleLogin(ctx, child, image.id, LOGIN_CONTAINER_MS);
  } catch (e) {
    return { failure: `R6.11: sampling the login container failed: ${errorText(e)}` };
  }
  const { match } = sample;
  if (match) {
    return {
      pass: `R6.11 (Codex branch; Claude /login not exercised): login container ${shortId(match.id)} from ${ref} (image ${match.imageName || '(none)'}) ran "${match.argv.join(' ')}" with OpenStdin=${match.openStdin} Tty=${match.tty}`,
    };
  }
  // A login-shaped candidate from another image is read against GHCR :main only to name
  // the cause; loginVerdict reports it as an R6.11 failure even when it is from the
  // current :main, because the login must run in the Jobs' image.
  let current: CurrentMain | undefined;
  if (sample.seen.some((c) => otherImageLogin(c, image.id))) {
    try {
      current = { digest: await mainDigest() };
    } catch (e) {
      current = { error: errorText(e) };
    }
    if ('digest' in current && current.digest !== image.digest) {
      // The current image may not be present locally; then only a digest match can prove it.
      const r = await ctx
        .exec(['podman', 'image', 'inspect', '--format', '{{.Id}}', `${IMAGE}@${current.digest}`])
        .catch(() => undefined);
      const id = r?.stdout.trim();
      if (r?.code === 0 && id) current = { digest: current.digest, imageId: id };
    }
  }
  const when = {
    exited: 'before the command exited',
    aborted: 'before the run budget ended the wait',
    timeout: `within ${LOGIN_CONTAINER_MS / 1000} s`,
    found: '',
  }[sample.end];
  return loginVerdict({
    seen: sample.seen,
    ref,
    jobImageId: image.id,
    hostDigest: image.digest,
    current,
    volume: CODEX_VOLUME,
    waitText: when,
  });
}

/** One read of `gh nibfin status --json`: the station part as the shared reader checks it, and the whole output for the logins. */
async function readStatus(host: Pick<RunnerHost, 'ghNibfin'>): Promise<{ status: HostStatus; raw: unknown }> {
  let stdout = '';
  const status = await readHostStatus(async (args) => {
    const r = await host.ghNibfin(args);
    stdout = r.stdout;
    return r;
  });
  return { status, raw: JSON.parse(stdout) };
}

/** Which providers the station has, with the station's job count for each; a provider not listed has none. */
const slotTotals = (status: HostStatus) => new Map((status.nibfinHost?.slots ?? []).map((s) => [s.provider, s.total]));

/** The station's concurrent jobs and whether that count is automatic. */
const jobsOf = (status: HostStatus) => ({ total: slotTotal(status), auto: status.nibfinHost?.jobsAuto === true });

/** What the scenario needs to know of the host before it starts. */
export interface Before {
  slots: Map<string, number>;
  /** The station's concurrent jobs and automatic flag. */
  jobs: { total: number; auto: boolean };
  /** The digest of the image nibfin-host runs now; `upgrade` may have changed it since provisioning. */
  digest: string;
}

/** Requires a serving nibfin-host without codex on its station or a codex login. Every failure here is the run's state, never R5.30. */
export async function precondition(ctx: RunContext): Promise<Before> {
  const { status, raw } = await readStatus(runnerHostOf(ctx));
  const down = downProblem(status);
  if (down !== undefined) throw new Error(`nibfin-host must be serving before station add codex, but ${down}; ${hostText(status)}`);
  const login = providerLogin(raw, PROVIDER);
  if (login !== false)
    throw new Error(
      `gh nibfin status --json reports codex ${login ? 'logged in' : 'with no login entry'}; expected codex not logged in`,
    );
  const slots = slotTotals(status);
  if (slots.get(PROVIDER)) throw new Error(`nibfin-host already has codex on its station before station add; ${hostText(status)}`);
  if (await volumeExists(ctx, CODEX_VOLUME)) {
    const files = await listVolume(ctx.exec, CODEX_VOLUME);
    if (files.length) throw new Error(`the Codex login volume ${CODEX_VOLUME} already holds ${files.length} file(s)`);
  }
  const image = status.nibfinHost?.image;
  const digest = IMAGE_DIGEST.exec(image ?? '')?.[1];
  if (digest === undefined) throw new Error(`nibfin-host runs the image ${image ?? '(none named)'}, expected ${IMAGE}@sha256:<digest>`);
  return { slots, jobs: jobsOf(status), digest };
}

/** Removes what the attempt created and checks the run can go on; returns the problems. */
export async function cleanup(ctx: RunContext, before: Pick<Before, 'slots' | 'jobs'>, stop: () => Promise<unknown>): Promise<string[]> {
  const problems: string[] = [];
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      problems.push(`${what}: ${errorText(e)}`);
    }
  };
  const host = runnerHostOf(ctx);
  await step('stopping station add', async () => void (await stop()));
  await step('station remove codex', async () => {
    const r = await ctx.ghNibfin(['station', 'remove', PROVIDER, '--delete-login', '--yes']);
    if (r.code !== 0)
      ctx.log(`station remove codex --delete-login --yes exited ${r.code} (noted, not fatal): ${tail(r, 300)}`);
  });
  await step(`removing ${CODEX_VOLUME}`, async () => {
    if (await volumeExists(ctx, CODEX_VOLUME)) {
      const r = await ctx.exec(['podman', 'volume', 'rm', '--force', CODEX_VOLUME]);
      if (r.code !== 0) throw new Error(`podman volume rm --force exited ${r.code}: ${tail(r, 300)}`);
    }
    const left = await volumeContainers(ctx, CODEX_VOLUME);
    if (left.length) await ctx.exec(['podman', 'rm', '--force', ...left]);
  });
  await step('read-back of the volume', async () => {
    if (await volumeExists(ctx, CODEX_VOLUME)) problems.push(`${CODEX_VOLUME} still exists`);
    const containers = await volumeContainers(ctx, CODEX_VOLUME);
    if (containers.length) problems.push(`${containers.length} container(s) still mount ${CODEX_VOLUME}`);
  });
  // Later scenarios need claude's login and nibfin-host with the station it had.
  await step('read-back of nibfin-host', async () => {
    let last = await readStatus(host);
    let failed = false;
    try {
      // station remove may have restarted nibfin-host.
      await remoteWait(host, 'nibfin-host to serve again', DEADLINE.runnerOnline, 10_000, async () => {
        if (downProblem(last.status) === undefined) return true;
        failed = true;
        last = await readStatus(host);
        failed = false;
        return downProblem(last.status) === undefined ? true : undefined;
      });
    } catch (e) {
      if (failed || ctx.signal.aborted) throw e;
      problems.push(`nibfin-host does not serve again: ${errorText(e)}; ${hostText(last.status)}`);
    }
    const now = slotTotals(last.status);
    if (now.get(PROVIDER)) problems.push('nibfin-host still has codex on its station');
    for (const provider of new Set([...before.slots.keys(), ...now.keys()])) {
      if (provider === PROVIDER) continue;
      const [was, is] = [before.slots.get(provider) ?? 0, now.get(provider) ?? 0];
      if (!was !== !is) problems.push(`the station ${is ? 'has' : 'no longer has'} ${provider}, expected it ${was ? 'to stay' : 'to be absent'} as before`);
    }
    const jobs = jobsOf(last.status);
    if (jobs.total !== before.jobs.total || jobs.auto !== before.jobs.auto)
      problems.push(`the station has ${jobs.total} concurrent jobs (${jobs.auto ? 'automatic' : 'fixed'}), expected the ${before.jobs.total} (${before.jobs.auto ? 'automatic' : 'fixed'}) it had before`);
    if (!claudeLoggedIn(last.raw)) problems.push('claude is no longer logged in');
  });
  return problems;
}

async function attempt(
  ctx: RunContext,
  secrets: Secrets,
  child: Child,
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
    const success = SUCCESS_LINE.test(out) ? '; the output shows a login success line instead of the step line' : '';
    throw new Error(
      `R5.30: expected station add codex to go on to the CLI's login guide (an "open https://…" login step) without a separate login command; observed: ${how}${success}: ${guideTail(out) || '(no output)'}`,
    );
  }
  // R6.11 while the guide is shown, before the command is stopped.
  login.check = await checkLoginContainer(ctx, child, image);
  const code = await waitForOutput(child, (o) => loginGuide(o).code, CODE_MS, { signal: ctx.signal });
  remember();
  await child.stop();
  remember();
  const after = providerLogin(await statusJson(ctx), PROVIDER);
  if (after !== false) {
    throw new Error(
      `R5.30: expected codex still not logged in after the guide was abandoned; observed status reports codex ${after ? 'logged in' : 'with no login entry'}: ${guideTail(child.output())}`,
    );
  }
  return `station add codex printed the CLI's login step "open <URL>"${code.end === 'found' ? ' and "enter code <CODE>"' : ''} unasked; abandoned, codex still not logged in`;
}

export const runnerAddLogin = defineScenario({
  id: 'runner-add-login',
  // R6.11: Codex branch only (codex login [--device-auth]); the Claude /login branch is not exercised here (the gate's Claude login must stay in place).
  rules: ['R5.30', 'R5.34', 'R6.11'],
  requires: ['nibfin'],
  // A real-AI smoke scenario (Proposal R8.27): it drives the real CLI's login guide.
  realAi: true,
  async run(ctx, secrets) {
    let before: Before;
    let image: { digest: string; id: string };
    try {
      before = await precondition(ctx);
      image = { digest: before.digest, id: await jobImageId(ctx, before.digest) };
    } catch (e) {
      const text = errorText(e);
      throw new Error(/^run state: /.test(text) ? text : `run state: ${text}`, { cause: e });
    }
    const child = ctx.startGhNibfin(['station', 'add', PROVIDER, '--yes']);
    let passed: string | undefined;
    let failure: string | undefined;
    const login: { check?: LoginCheck } = {};
    try {
      passed = await attempt(ctx, secrets, child, image, login);
    } catch (e) {
      loginGuide(child.output()).secrets.forEach((s) => secrets.add(s));
      failure = errorText(e);
      if (!/^R5\.30: /.test(failure)) failure = `R5.30: the attempt failed: ${failure}`;
    }
    // Cleanup runs whatever the attempt did (a finally that merges its problems into the result).
    const problems = await cleanup(ctx, before, () => child.stop());
    loginGuide(child.output()).secrets.forEach((s) => secrets.add(s));
    // Order: cleanup problems (run state), then R5.30, then R6.11.
    const check: LoginCheck = login.check ?? { failure: 'R6.11 not checked: no login guide was shown' };
    const failures = [
      ...(problems.length ? [`run state: after runner-add-login: ${problems.join('; ')}`] : []),
      ...(failure !== undefined ? [failure] : passed === undefined ? ['R5.30: no result'] : []),
      ...('failure' in check ? [check.failure] : []),
    ];
    if (failures.length) throw new Error(failures.join('; also '));
    return `${passed}; ${'pass' in check ? check.pass : ''}; codex volume and container removed; nibfin-host serves the station it had and claude is logged in`;
  },
});
