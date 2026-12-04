import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import { createServices } from '../../src/host/services.ts';
import type { GhNibfinOptions, RunContext } from '../../src/types.ts';
import { imageDigest, takenDigests } from '../../scenarios/management/image-release.ts';
import { context, routes } from './fake.ts';

const PIN = 'sha256:' + '1'.repeat(64);
const OTHER = 'sha256:' + '2'.repeat(64);
const TOKEN = 'cf-token-made-up-value';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const CF = `/client/v4/accounts/${ACCOUNT}/workers`;
const ref = (d: string) => `ghcr.io/taco3064/nibfin@${d}`;
const same = (d: string) => ({ before: { digest: d }, after: { digest: d } });
const item = (d: string) => `  [confirmed] pull image ${ref(d)}: present\n`;
const SETUP = `workerUrl: https://nibfin-1.sub.workers.dev\nitems:\n${item(PIN)}`;
const UPGRADE = `image: ${ref(PIN)}\ncommit: ${'a'.repeat(40)}\nitems:\n${item(PIN)}`;

interface Options {
  mainAtInit?: unknown;
  setup?: Partial<ExecResult>;
  upgrade?: Partial<ExecResult>;
  /** GHCR `:main` at each read of it; the last one stays. An error status is a number. */
  main?: (string | number)[];
  gh?: RunContext['gh'];
  env?: Record<string, string>;
  /** The value of `E2E_APP_READ_TOKEN`; `null` leaves it out. */
  appToken?: string | null;
  /** The answer to the read of the App. */
  app?: object;
  secrets?: { name: string }[];
}

/** image-digest over a complete account; `commands` and `verified` record what it ran. */
async function run(o: Options = {}) {
  const main = [...(o.main ?? [PIN])];
  const cf = (result: unknown) => ({ data: { success: true, result } });
  const vars = { NIBFIN_OWNER: 'owner', NIBFIN_OWNER_ID: '1', NIBFIN_OWNER_TYPE: 'User', NIBFIN_APP_CLIENT_ID: 'Iv1', NIBFIN_APP_SLUG: 'app' };
  const script = `${CF}/scripts/nibfin-1`;
  const web = routes({
    [`GET ${CF}/subdomain`]: cf({ subdomain: 'sub' }),
    [`GET ${script}/settings`]: cf({ bindings: Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })) }),
    [`GET ${script}/secrets`]: cf(o.secrets ?? [{ name: 'NIBFIN_APP_PRIVATE_KEY' }, { name: 'NIBFIN_WEBHOOK_SECRET' }]),
    [`GET ${script}/deployments`]: cf({ deployments: [{ id: 'd1', created_on: '2026-12-01T00:00:00Z' }] }),
    'GET /token': { token: 'anon' },
    'HEAD /v2/taco3064/nibfin/manifests/main': () => {
      const now = main.length > 1 ? main.shift() : main[0];
      return typeof now === 'number' ? { status: now } : { status: 200, headers: { 'docker-content-digest': now as string } };
    },
  });
  const app = routes({ 'GET /apps/app': o.app ?? { id: 7, slug: 'app', client_id: 'Iv1', owner: { id: 1 } } });
  const appToken = o.appToken === undefined ? 'ghs_made-up-app-read-token' : o.appToken;
  const env = {
    ...(o.env ?? { E2E_CLOUDFLARE_API_TOKEN: TOKEN, E2E_CLOUDFLARE_ACCOUNT_ID: ACCOUNT }),
    ...(appToken === null ? {} : { E2E_APP_READ_TOKEN: appToken }),
  };
  const { cloudflareEnv, appReadToken } = createServices('/none', () => {}, env);
  const commands: { args: string[]; options?: GhNibfinOptions }[] = [];
  const verified: string[] = [];
  const mainAtInit = 'mainAtInit' in o ? o.mainAtInit : same(PIN);
  const facts = { commands: [], hostBefore: {}, runnerCount: 4, imageDigest: PIN, ...(mainAtInit === undefined ? {} : { mainAtInit }) };
  const ctx = context(web.github, {
    facts: () => facts,
    secretValues: () => [TOKEN],
    ghNibfin: async (args, options) => {
      commands.push({ args, options });
      return args[0] === 'setup' ? { code: 0, stdout: SETUP, stderr: '', ...o.setup } : { code: 0, stdout: UPGRADE, stderr: '', ...o.upgrade };
    },
    gh: async (args, options) => {
      verified.push(args.join(' '));
      return o.gh ? o.gh(args, options) : { code: 0, stdout: '', stderr: '' };
    },
  });
  const out = await imageDigest({ cloudflareEnv, fetch: web.fetchFn, appReadToken, appGithub: app.github }).run(ctx);
  ok(!out.reason.includes(TOKEN));
  return { out, ran: commands.map((c) => c.args.join(' ')), commands, verified, appCalls: app.calls };
}

const verify = (d: string) => `attestation verify oci://${ref(d)} --repo taco3064/nibfin-core`;

test('image-digest: runner add, setup and upgrade that take the signed :main image pass, verified once', async () => {
  const { out, ran, verified, commands } = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, new RegExp(`^runner add, setup --yes and upgrade --yes each took ${PIN}, which GHCR :main was`));
  deepEqual(ran, ['setup --yes', 'upgrade --yes']);
  deepEqual(verified, [verify(PIN)]);
  for (const c of commands) {
    equal(c.options?.env?.CLOUDFLARE_API_TOKEN, TOKEN);
    equal(c.options?.env?.CLOUDFLARE_ACCOUNT_ID, '');
  }
});

test('image-digest: each command that takes another digest fails R8.7 naming it and both digests', async () => {
  const wrong = (command: string) => `R8.7: ${command} took ${OTHER}, but GHCR :main was ${PIN} right before and right after it`;
  const setup = await run({ setup: { stdout: SETUP.replace(PIN, OTHER) } });
  equal(setup.out.reason, wrong('setup --yes'));
  deepEqual(setup.verified, [verify(PIN), verify(OTHER)]);
  equal((await run({ upgrade: { stdout: UPGRADE.replaceAll(PIN, OTHER) } })).out.reason, wrong('upgrade --yes'));
  equal((await run({ mainAtInit: same(OTHER) })).out.reason, `R8.7: runner add took ${PIN}, but GHCR :main was ${OTHER} right before and right after it`);
  const split = (await run({ upgrade: { stdout: UPGRADE.replace(PIN, OTHER) } })).out;
  equal(split.reason, `R8.7: upgrade --yes names two images: ${PIN} in its "pull image" item and ${OTHER} in its image: line`);
});

test('image-digest: an output without a digest fails R8.7 and quotes it without any private value', async () => {
  const none = (await run({ setup: { code: 1, stdout: '', stderr: `image_unverified for ${TOKEN} of ${ACCOUNT}` } })).out;
  equal(none.status, 'failed');
  match(none.reason, /^R8\.7: the output of setup --yes \(exit code 1\) has no "pull image" item with a digest: image_unverified for \[secret value removed by nibfin-e2e\] of /);
  ok(!none.reason.includes(ACCOUNT));
  match((await run({ upgrade: { stdout: item(PIN) } })).out.reason, /^R8\.7: the output of upgrade --yes \(exit code 0\) has no image: line with a digest: /);
  deepEqual(takenDigests('image: ghcr.io/taco3064/nibfin:main\n'), {});
});

test('image-digest: :main moving during a command, or an unread one, is a precondition naming the command', async () => {
  const setup = (await run({ main: [PIN, OTHER, PIN] })).out;
  match(setup.reason, new RegExp(`^precondition not reached: GHCR :main moved while setup --yes ran: ${PIN} right before, ${OTHER} right after; setup --yes took ${PIN};`));
  // The reads are: around setup, the check before upgrade, around upgrade.
  match((await run({ main: [PIN, PIN, PIN, PIN, OTHER] })).out.reason, /^precondition not reached: GHCR :main moved while upgrade --yes ran: /);
  match((await run({ main: [PIN, 500, PIN] })).out.reason, /^precondition not reached: reading GHCR :main right after setup --yes failed: .* returned 500;/);
  match((await run({ mainAtInit: undefined })).out.reason, /^precondition not reached: no GHCR :main reading was recorded right before runner add; runner add took/);
  const add = (await run({ mainAtInit: { before: { digest: OTHER }, after: { digest: PIN } } })).out;
  match(add.reason, /^precondition not reached: GHCR :main moved while runner add ran: /);
  ok(!add.reason.includes('R8.7'));
});

test('image-digest: upgrade is not run once :main moved past the image nibfin-host runs', async () => {
  const { out, ran } = await run({ main: [PIN, PIN, OTHER] });
  deepEqual(ran, ['setup --yes']);
  match(out.reason, /^precondition not reached: GHCR :main is sha256:2+, runner add took sha256:1+; .*; upgrade was not run$/);
});

test('image-digest: setup is not run on an account that is not in place, and neither command without the variables', async () => {
  const broken = await run({ secrets: [] });
  deepEqual(broken.ran, ['upgrade --yes']);
  match(broken.out.reason, /^precondition not reached: the Worker nibfin-1: the secrets .* are missing .* setup was not run/);
  const none = await run({ env: {} });
  deepEqual([none.ran, none.verified], [[], [verify(PIN)]]);
  equal(none.out.reason, 'precondition not reached: missing environment variable E2E_CLOUDFLARE_API_TOKEN; setup and upgrade were not run');
});

test('image-digest: setup is not run unless the App was shown public with an installation token; upgrade still runs', async () => {
  const cases: [Parameters<typeof run>[0], RegExp, string[]][] = [
    [{ appToken: null }, /^precondition not reached: missing environment variable E2E_APP_READ_TOKEN; setup was not run$/, []],
    [{ appToken: 'ghp_madeUpUserToken' }, /^precondition not reached: E2E_APP_READ_TOKEN must hold the run's own github\.token/, []],
    [{ appToken: 'github_pat_madeUpUserToken' }, /^precondition not reached: E2E_APP_READ_TOKEN must hold the run's own github\.token/, []],
    [{ app: { status: 404, data: {} } }, /^R5\.82: .*not public or no longer exists.*setup was not run$/, ['GET /apps/app']],
    [{ app: { status: 403, data: { message: 'API rate limit exceeded' } } }, /^precondition not reached: .*rate limit exceeded/, ['GET /apps/app']],
  ];
  for (const [options, why, appCalls] of cases) {
    const r = await run(options);
    deepEqual(r.ran, ['upgrade --yes']);
    equal(r.out.status, 'failed');
    match(r.out.reason, why);
    doesNotMatch(r.out.reason, /ghp_|github_pat_/);
    deepEqual(r.appCalls, appCalls);
  }
  for (const appToken of ['ghs_madeUpShortToken', 'ghs_12345_eyJhbGciOi.eyJpc3Mi.c2lnbmF0-_']) {
    const r = await run({ appToken });
    equal(r.out.status, 'passed', r.out.reason);
    deepEqual(r.appCalls, ['GET /apps/app']);
  }
});

test('image-digest: a failed attestation verify is reported, also next to a precondition', async () => {
  const gh: RunContext['gh'] = async () => ({ code: 1, stdout: '', stderr: 'no attestations found' });
  match((await run({ gh })).out.reason, /^R8\.7: gh attestation verify of ghcr\.io\/taco3064\/nibfin@sha256:1+ exited 1: no attestations found$/);
  match((await run({ gh, env: {} })).out.reason, /^precondition not reached: .*; R8\.7: gh attestation verify .* exited 1: no attestations found$/);
});
