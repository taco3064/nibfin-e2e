import { writeFileSync } from 'node:fs';
import { createGitHub } from '../../src/host/github.ts';
import { createServices } from '../../src/host/services.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GhNibfinOptions, RunContext } from '../../src/types.ts';
import { context, routes } from './fake.ts';
import { EXEC, recordGist, setup } from './kit.ts';
import { IMAGE, WORKER, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

export const NEW_REF = IMAGE;
export const D_NEW = IMAGE.slice(IMAGE.indexOf('sha256:'));
export const D_OLD = `sha256:${'b'.repeat(64)}`;
export const OLD_REF = `ghcr.io/taco3064/nibfin@${D_OLD}`;
export const NEW_SHA = 'a'.repeat(40);
export const OLD_SHA = 'c'.repeat(40);
export const CF_TOKEN = 'cf-token-made-up-value';
export const CF_ACCOUNT = '0123456789abcdef0123456789abcdef';
export const LINK = 'https://github.com/settings/apps/nibfin-owner/permissions';

/** An organization's Worker, whose record can be in the same gist. */
export const ORG_WORKER = 'https://nibfin-7.test.workers.dev';
/** What `upgrade` prints when a device login was not approved in time. */
const DEVICE_LOGIN = [
  'started: sign in to Cloudflare',
  'open https://dash.cloudflare.com/device',
  'enter code WXYZ1234',
  'failed: sign in to Cloudflare (cloudflare_login_failed: wrangler login: Device authorization timed out after 300 seconds)',
  'cloudflare_login_failed: wrangler login: Device authorization timed out after 300 seconds',
];

type Settings = Record<string, unknown> & { providers: Record<string, { slots?: number }> };

/** How the simulated product, its Worker or its host deviates; with none of them it follows the rules. */
export interface Deviations {
  /** `upgrade` restarts nibfin-host without waiting for the running job. */
  restartsDuringJob?: boolean;
  /** What the first `upgrade` writes beside the image. */
  settings?: (s: Settings) => Settings;
  /** The unit `upgrade` leaves. */
  unit?: (text: string) => string;
  /** The restart keeps the container on the earlier image. */
  keepsOldImage?: boolean;
  /** The Worker reports the latest build from the start. */
  workerCurrent?: boolean;
  /** The build the Worker reports at the start, instead of the earlier image's commit; null when it names none. */
  startBuild?: string | null;
  /** The first `upgrade` deploys a Worker that is already current. */
  firstDeploys?: boolean;
  /** The Worker names no build once it was redeployed. */
  losesBuild?: boolean;
  /** After the second `upgrade` the Worker reports this build, for that many reads or for good. */
  secondBuild?: { build: string; reads?: number };
  /** `upgrade` does not deploy the Worker. */
  workerStaysBehind?: boolean;
  /** A deploy drops a variable of the Worker. */
  losesVariable?: boolean;
  /** The second `upgrade` restarts nibfin-host, or deploys the Worker. */
  secondRestarts?: boolean;
  secondDeploys?: boolean;
  /** This run of `upgrade` starts a device login, which nobody approves. */
  deviceLogin?: 1 | 2;
  /** This run of `upgrade` signs in to Cloudflare and redeploys nothing. */
  idleSignIn?: 1 | 2;
  /** The first `upgrade` also redeploys an organization's Worker. */
  redeploysOrg?: boolean;
  /** The redeploy makes no new deployment, or has no item in the read-back. */
  sameDeployment?: boolean;
  noRedeployItem?: boolean;
  /** The Workers the second `upgrade` lists, instead of the test owner's one; null leaves out the `workers:` line. */
  secondWorkers?: string[] | null;
  /** The Worker in the owner's gist, or null without a gist. */
  gistWorker?: string | null;
  /** A note the second `upgrade` prints. */
  secondNote?: string;
  opensPull?: boolean;
  /** GHCR `:main` moves to a newer image once the first `upgrade` is done. */
  mainMoves?: boolean;
  /** Lines added to the read-back, which make the command end with `not_applied`. */
  openItems?: string[];
  /** The first `upgrade` writes its files only this many seconds after it started. */
  settingsAfter?: number;
  /** The hold's job ends this long after its start, whatever its script says. */
  jobSeconds?: number;
  /** The running job's container is replaced on the latest image, under the same id or a new one, once the settings change. */
  swaps?: 'image' | 'container';
  /** The host log of the job after the upgrade never names the Shape Author. */
  nextSilent?: boolean;
  /** The job after the upgrade runs the earlier image. */
  nextOld?: boolean;
  /** The host builds an image during the upgrade. */
  builds?: boolean;
  /** `podman pull`, `daemon-reload` or the restart fails at first. */
  failsOnce?: 'pull' | 'daemon-reload' | 'restart';
  /** On the earlier image nibfin-host never connects to the Worker, or its service does not stay up. */
  downOnEarlier?: 'link' | 'service';
  /** Another job runs this long from the start of the earlier image. */
  otherJobSeconds?: number;
  /** The login volume changes with the upgrade. */
  changesLogin?: boolean;
  /** Aborts the scenario once `upgrade` was started. */
  abortsInUpgrade?: boolean;
  /** No Cloudflare variables are set. */
  noCloudflare?: boolean;
  /** No earlier image verifies. */
  noEarlier?: boolean;
}

/**
 * A host, GitHub, GHCR, Cloudflare and Worker on one fake clock. Each sleep of the code under test moves
 * the clock and then lets the simulated product go on: a fixture Issue gets a Shape job on the image
 * nibfin-host runs, and `upgrade` writes its files, waits for the job, restarts and deploys.
 */
export function upgradeSim(d: Deviations = {}) {
  const images = [{ Id: 'new-image', RepoDigests: [NEW_REF] }];
  let failed = false;
  const h = setup({
    respond: (argv) => {
      const line = argv.join(' ');
      if (d.failsOnce && !failed && line.includes(d.failsOnce)) {
        failed = true;
        return { code: 1, stderr: `${d.failsOnce} refused` };
      }
      if (line.startsWith('podman pull ')) images.push({ Id: 'old-image', RepoDigests: [argv[2] as string] });
      if (line.startsWith('podman images ')) return { stdout: JSON.stringify(images) };
      if (line.startsWith('loginctl ')) return { stdout: 'no\n' };
      return undefined;
    },
  });
  const { nibfin, kit } = h;
  const repo = h.repo(EXEC);
  if (d.gistWorker !== null) recordGist(h, d.gistWorker);

  let live: string | null = d.workerCurrent ? NEW_SHA : d.startBuild === undefined ? OLD_SHA : d.startBuild;
  /** What `/live` answers instead of `live`, and for how many reads. */
  let other: { build: string | null; reads: number } = { build: null, reads: 0 };
  let deployments = 1;
  const vars: Record<string, string> = { NIBFIN_OWNER: 'owner', NIBFIN_OWNER_ID: '1', NIBFIN_APP_SLUG: 'nibfin-owner' };
  const cf = (result: unknown) => ({ data: { success: true, result } });
  const script = `/client/v4/accounts/${CF_ACCOUNT}/workers/scripts/nibfin-1`;
  const web = routes({
    [`GET /client/v4/accounts/${CF_ACCOUNT}/workers/subdomain`]: cf({ subdomain: 'test' }),
    [`GET ${script}/settings`]: () => cf({ bindings: Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })) }),
    [`GET ${script}/secrets`]: cf([{ name: 'NIBFIN_WEBHOOK_SECRET' }]),
    [`GET ${script}/deployments`]: () => cf({ deployments: [{ id: `d${deployments}`, created_on: '2026-12-01T00:00:00Z' }] }),
    'GET /live': () => ({ data: { build: other.reads-- > 0 ? other.build : live } }),
    'GET /token': { token: 'anon' },
  });
  const tags: Record<string, string> = { main: D_NEW, [NEW_SHA]: D_NEW, [OLD_SHA]: D_OLD };
  /** Every request that carried the Cloudflare token or went to the Worker, as `<host> <authorization>`. */
  const sent = new Set<string>();
  kit.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host !== 'ghcr.io') sent.add(`${url.host} ${new Headers(init?.headers).get('authorization')}`);
    const tag = /\/manifests\/(.+)$/.exec(url.pathname)?.[1];
    if (tag === undefined) return web.fetchFn(input, init);
    const digest = tags[tag];
    return new Response(null, digest ? { status: 200, headers: { 'docker-content-digest': digest } } : { status: 404 });
  };

  // Nibfin's jobs: one Shape job per fixture Issue, for as long as its script delays.
  const waiting: { issue: number; seconds: number }[] = [];
  /** The script delay of every fixture Issue created, in order. */
  const delays: number[] = [];
  const ends = new Map<FakeContainer, number>();
  const github = createGitHub(() => 'tok', async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/repos/taco3064/nibfin-core/commits')
      return new Response(JSON.stringify([{ sha: NEW_SHA }, { sha: 'd'.repeat(40) }, { sha: OLD_SHA }]));
    const res = await h.fake.fetch(input, init);
    if (init?.method === 'POST' && url.pathname === `/repos/${EXEC}/issues`) {
      const { number } = (await res.clone().json()) as { number: number };
      const delay = /"delay": ?(\d+)/.exec((JSON.parse(String(init.body)) as { body: string }).body)?.[1];
      waiting.push({ issue: number, seconds: Number(delay) });
      delays.push(Number(delay));
    }
    return res;
  });
  kit.github = github;
  let jobs = 0;
  const running = () => nibfin.containers.filter((c) => c.endedAt === undefined);
  const startJob = ({ issue, seconds }: { issue: number; seconds: number }) => {
    const n = ++jobs;
    const image = n > 1 && d.nextOld ? OLD_REF : nibfin.container?.image;
    const c: FakeContainer = {
      id: String(n).repeat(64), repo: EXEC, issue, job: jobId(n), stage: 'shape', provider: 'scripted', startedAt: kit.now(), image,
    };
    nibfin.containers.push(c);
    nibfin.jobs = [{ id: c.job, repo: EXEC, issue, stage: 'shape', provider: 'scripted', state: 'running', startedAt: new Date(c.startedAt).toISOString() }];
    const author = n > 1 && d.nextSilent ? '' : 'Round 1: Shape Author\n';
    nibfin.logs.set(c.job, `Nibfin image: ${image}\n${author}`);
    ends.set(c, kit.now() + (d.jobSeconds ?? seconds) * 1000);
  };
  nibfin.onRestart = () => {
    nibfin.connect();
    if (nibfin.container?.image !== OLD_REF) return;
    if (d.downOnEarlier === 'link') nibfin.link = { state: 'disconnected' };
    if (d.downOnEarlier === 'service') nibfin.service = 'failed';
    if (d.otherJobSeconds !== undefined) startJob({ issue: 99, seconds: d.otherJobSeconds });
  };
  const endJobs = () => {
    for (const c of running()) {
      if (kit.now() < (ends.get(c) ?? 0)) continue;
      c.endedAt = kit.now();
      nibfin.jobs = [];
    }
  };

  // `gh nibfin upgrade --yes`: step by step, one step per sleep.
  const upgrades: (GhNibfinOptions | undefined)[] = [];
  let step: (() => void) | undefined;
  const save = (s: unknown) => writeFileSync(nibfin.file, JSON.stringify(s));
  /** The command's output; `redeploys` are the Workers it redeployed, after one sign-in. */
  const readBack = (nth: number, redeploys: string[]): ExecResult => {
    const open = d.openItems ?? [];
    const signIn = redeploys.length > 0 || d.idleSignIn === nth;
    const changes = [...(signIn ? ['sign in to Cloudflare'] : []), ...redeploys.map((url) => `redeploy Nibfin Worker ${url}`)];
    const shown = changes.filter((x) => !(d.noRedeployItem && x.startsWith('redeploy')));
    const items = [
      `[confirmed] pull image ${NEW_REF}: present`,
      ...shown.map((x) => `[confirmed] ${x}: ${x.startsWith('redeploy') ? NEW_SHA : 'signed in for this run; nothing stored'}`),
      ...open.map((i) => `[not confirmed] ${i}`),
    ];
    const urls = nth === 2 && d.secondWorkers !== undefined ? d.secondWorkers : [WORKER, ORG_WORKER];
    const workers = urls?.map((url) => `map[build:${NEW_SHA} current:true owner:true url:${url}]`).join(' ');
    const workersLine = workers === undefined ? [] : [`workers: [${workers}]`];
    const notes = nth === 2 && d.secondNote !== undefined ? ['notes:', `  - ${d.secondNote}`] : [];
    const stdout = [`commit: ${NEW_SHA}`, `image: ${NEW_REF}`, ...workersLine, 'items:', ...items.map((i) => `  ${i}`), ...notes, ''].join('\n');
    const progress = changes.flatMap((x) => [`started: ${x}`, `done: ${x}`]);
    return open.length
      ? { code: 1, stdout, stderr: [...progress, 'not_applied: not current after upgrade'].join('\n') }
      : { code: 0, stdout, stderr: progress.join('\n') };
  };
  const upgrade = (options?: GhNibfinOptions) =>
    new Promise<ExecResult>((resolve) => {
      upgrades.push(options);
      const nth = upgrades.length;
      const first = nth === 1;
      const startedAt = kit.now();
      if (first && d.abortsInUpgrade) return h.abort('the scenario ran out of time');
      const finish = () => {
        step = undefined;
        if (d.deviceLogin === nth) return resolve({ code: 1, stdout: '', stderr: DEVICE_LOGIN.join('\n') });
        const redeploys = [...(live === NEW_SHA ? [] : [WORKER]), ...(first && d.redeploysOrg ? [ORG_WORKER] : [])];
        if (!d.workerStaysBehind && (live !== NEW_SHA || (first ? d.firstDeploys : d.secondDeploys))) {
          live = NEW_SHA;
          if (!d.sameDeployment) deployments++;
          if (d.losesVariable) delete vars.NIBFIN_APP_SLUG;
        }
        if (first && d.losesBuild) other = { build: null, reads: Infinity };
        if (!first && d.secondBuild) other = { reads: Infinity, ...d.secondBuild };
        if (first && d.mainMoves) tags.main = `sha256:${'e'.repeat(64)}`;
        if (first && d.opensPull) {
          repo.branches.set('nibfin/upgrade', 'c9');
          repo.pulls.push({ number: 77, state: 'open', head: { ref: 'nibfin/upgrade', sha: 'c9' } } as (typeof repo.pulls)[number]);
        }
        resolve(readBack(nth, redeploys));
      };
      const restart = () => {
        if (running().length && !d.restartsDuringJob) return;
        const kept = nibfin.container?.image as string;
        nibfin.restart();
        if (d.keepsOldImage && nibfin.container) nibfin.container.image = kept;
        step = finish;
      };
      step = () => {
        if (first && d.settingsAfter !== undefined && kit.now() < startedAt + d.settingsAfter * 1000) return;
        if (!first) {
          if (d.secondRestarts) nibfin.restart();
          return finish();
        }
        const s = { ...nibfin.settings(), image: NEW_REF };
        save(d.settings?.(s) ?? s);
        const unit = nibfin.quadletText(NEW_REF);
        nibfin.writeQuadlet(d.unit?.(unit) ?? unit);
        nibfin.reload();
        const job = running()[0];
        if (job && d.swaps === 'image') job.image = NEW_REF;
        if (job && d.swaps === 'container') nibfin.containers.push({ ...job, id: '9'.repeat(64), startedAt: kit.now(), endedAt: kit.now() });
        if (d.builds) images.push({ Id: 'built-image', RepoDigests: [] });
        step = restart;
      };
    });

  const sleep = kit.sleep;
  kit.sleep = async (ms) => {
    await sleep(ms);
    endJobs();
    const next = waiting.shift();
    if (next) startJob(next);
    step?.();
    await new Promise((r) => setImmediate(r));
  };
  const logs: string[] = [];
  const services = createServices('/none', (m) => logs.push(m), d.noCloudflare ? {} : { E2E_CLOUDFLARE_API_TOKEN: CF_TOKEN, E2E_CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT });
  const facts: RunContext['facts'] = (id) => (id === 'nibfin' ? { ...kit.facts(id), commands: [], hostBefore: {} } : undefined);
  const ctx = context(github, {
    facts,
    signal: kit.signal,
    exec: kit.exec,
    secretValues: () => [CF_TOKEN],
    claudeSettings: async () => (d.changesLogin && upgrades.length ? { env: { T: 'other' } } : { env: { T: 's' } }),
    gh: async () => (d.noEarlier ? { code: 1, stdout: '', stderr: 'no attestations found' } : { code: 0, stdout: '', stderr: '' }),
    ghNibfin: async (args, o) => {
      if (args[0] !== 'upgrade') return kit.ghNibfin(args);
      if (args.includes('--help')) return { code: 0, stdout: 'Flags:\n  --yes   skip the confirmation\n', stderr: '' };
      const r = upgrade(o);
      // Only the first upgrade runs beside the scenario; a later one is awaited, so it goes on by itself.
      if (upgrades.length > 1) while (step) step();
      return r;
    },
  });
  return { ...h, kit, ctx, services, upgrades, sent, images, web, delays };
}
