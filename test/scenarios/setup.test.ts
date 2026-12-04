import { deepEqual, doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import { createGitHub } from '../../src/host/github.ts';
import { createServices } from '../../src/host/services.ts';
import type { GhNibfinOptions } from '../../src/types.ts';
import { Check } from '../../scenarios/lib/check.ts';
import { readWorkerAccount } from '../../scenarios/lib/cloudflare.ts';
import type { WorkerAccount } from '../../scenarios/lib/cloudflare.ts';
import { CLOUDFLARE_ENV_BLANK, RECORD_DESCRIPTION, readWorkerGist } from '../../scenarios/lib/worker-gist.ts';
import {
  accountItems,
  hider,
  judgeAccount,
  judgeCloudflareLogin,
  judgeGist,
  judgeReadBack,
  parseReadBack,
  rerunBlocker,
  setup,
  stateOf,
} from '../../scenarios/management/setup.ts';
import { context, routes } from './fake.ts';
import type { Handler } from './fake.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'cf-token-made-up-value';
const OWNER = { login: 'Owner', id: 42 };
const WORKER = 'nibfin-42';
const SLUG = 'nibfin-owner';
const CF = `/client/v4/accounts/${ACCOUNT}`;
const SCRIPT = `${CF}/workers/scripts/${WORKER}`;
const KEY_VALUE = 'a-private-key-value';
const GH_TOKEN = 'gh-login-made-up-value';
const APP_TOKEN = 'ghs_made-up-app-read-token';
const STATUS = 'GET /app/status';

const cf = (result: unknown) => ({ data: { success: true, errors: [], messages: [], result } });
const cfError = (status: number, code: number, text: string) => ({
  status,
  data: { success: false, errors: [{ code, message: text }], messages: [], result: null },
});
const text = (name: string, value: string) => ({ type: 'plain_text', name, text: value });
const VARS = {
  NIBFIN_OWNER: 'Owner',
  NIBFIN_OWNER_ID: '42',
  NIBFIN_OWNER_TYPE: 'User',
  NIBFIN_APP_CLIENT_ID: 'Iv23made-up',
  NIBFIN_APP_SLUG: SLUG,
};
const SECRETS = ['NIBFIN_APP_PRIVATE_KEY', 'NIBFIN_WEBHOOK_SECRET'];
const deployment = (id: string) => ({ id, created_on: '2026-12-01T00:00:00Z' });

/** What the App declares on GitHub and its installation has approved. */
const GRANTS = { permissions: { checks: 'read', contents: 'write' }, events: ['issues', 'push'] };

/** What the Worker's owner endpoint answers when everything is in place. */
const appStatus = (secret = 'match') => ({
  key: 'usable',
  installed: true,
  hook: { url: `https://${WORKER}.sub.workers.dev/webhook`, url_matches: true, secret },
  app: { slug: SLUG, id: 7 },
  ...GRANTS,
});

/** Gist ids have the form of a Cloudflare account id, which the hider replaces. */
const GIST = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const GIST_2 = 'ffeeddccbbaa99887766554433221100';
const RECORD_FILE = 'nibfin-worker-42.json';
const RECORD = {
  version: 1,
  owner: { login: 'Owner', id: 42, type: 'User' },
  workerUrl: `https://${WORKER}.sub.workers.dev`,
  app: { slug: SLUG, id: 7, clientId: VARS.NIBFIN_APP_CLIENT_ID },
};
const gistItem = (id = GIST, over: object = {}) => ({
  id,
  description: RECORD_DESCRIPTION,
  public: false,
  owner: { login: 'Owner', id: 42 },
  created_at: '2026-11-30T10:00:00Z',
  updated_at: '2026-12-01T09:00:00Z',
  ...over,
});
/** One gist as `GET /gists/{id}` answers it. */
const gistDetail = (record: unknown = RECORD, files: Record<string, object> = {}, item: object = gistItem()) => ({
  ...item,
  files: { [RECORD_FILE]: { filename: RECORD_FILE, content: JSON.stringify(record), truncated: false }, ...files },
});
/** The test owner's GitHub answers with the record gist in place. */
const gistRoutes = () => ({
  'GET /user': OWNER,
  // As data, because a bare list would be read as one answer by the fake.
  'GET /gists': { data: [gistItem()] },
  [`GET /gists/${GIST}`]: gistDetail(),
});

/** A complete Cloudflare account, its Worker's owner endpoint and the owner's gist; `over` replaces single answers. */
const account = (over: Record<string, Handler | object> = {}) =>
  routes({
    [`GET ${CF}/workers/subdomain`]: cf({ subdomain: 'sub' }),
    [`GET ${SCRIPT}/settings`]: cf({
      bindings: [
        ...Object.entries(VARS).map(([k, v]) => text(k, v)),
        text('OTHER', 'not kept'),
        { type: 'secret_text', name: SECRETS[0] },
      ],
    }),
    [`GET ${SCRIPT}/secrets`]: cf(
      [...SECRETS].reverse().map((name) => ({ name, type: 'secret_text', text: KEY_VALUE })),
    ),
    [`GET ${SCRIPT}/deployments`]: cf({ deployments: [deployment('d2'), deployment('d1')] }),
    [STATUS]: appStatus(),
    ...gistRoutes(),
    ...over,
  });

const SNAPSHOT: WorkerAccount = {
  subdomain: 'sub',
  exists: true,
  vars: VARS,
  secretNames: SECRETS,
  deployment: { id: 'd2', createdOn: '2026-12-01T00:00:00Z' },
};
const credentials = { token: TOKEN, accountId: ACCOUNT };

test('the reader keeps the named variables, the secret names and the latest deployment, and no secret value', async () => {
  const a = account();
  const seen: RequestInit[] = [];
  const hosts = new Set<string>();
  const fetchFn: typeof fetch = async (input, init) => {
    seen.push(init ?? {});
    hosts.add(new URL(String(input)).host);
    return a.fetchFn(input, init);
  };
  const read = await readWorkerAccount(fetchFn, credentials, WORKER);
  deepEqual(read, SNAPSHOT);
  ok(!JSON.stringify(read).includes(KEY_VALUE));
  deepEqual([...hosts], ['api.cloudflare.com']);
  equal(a.calls.length, 4);
  ok(seen.every((i) => i.method === 'GET' && i.redirect === 'manual'));
  equal(new Headers(seen[0]?.headers).get('authorization'), `Bearer ${TOKEN}`);
});

test('a Worker Cloudflare does not know is read as missing', async () => {
  const a = account({ [`GET ${SCRIPT}/settings`]: cfError(404, 10007, 'This Worker does not exist') });
  deepEqual(await readWorkerAccount(a.fetchFn, credentials, WORKER), {
    subdomain: 'sub',
    exists: false,
    vars: {},
    secretNames: [],
  });
});

test("a refused call keeps Cloudflare's code and hides the account id; every other failure throws too", async () => {
  const refused = account({ [`GET ${SCRIPT}/secrets`]: cfError(403, 10000, `Authentication error for ${ACCOUNT}`) });
  await rejects(readWorkerAccount(refused.fetchFn, credentials, WORKER), {
    message: `Cloudflare GET /accounts/<account>/workers/scripts/${WORKER}/secrets returned 403: 10000 Authentication error for <account>`,
  });
  const none = account({ [`GET ${CF}/workers/subdomain`]: cfError(404, 10007, 'no subdomain') });
  await rejects(readWorkerAccount(none.fetchFn, credentials, WORKER), /workers\/subdomain returned 404: 10007 no subdomain/);
  const moved = account({ [`GET ${CF}/workers/subdomain`]: { status: 302, data: {} } });
  await rejects(readWorkerAccount(moved.fetchFn, credentials, WORKER), /returned 302/);
  const empty = account({ [`GET ${SCRIPT}/deployments`]: cf({ deployments: [] }) });
  await rejects(readWorkerAccount(empty.fetchFn, credentials, WORKER), /returned 200 without a latest deployment/);
  const down: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  };
  await rejects(readWorkerAccount(down, credentials, WORKER), /subdomain got no response: ECONNRESET/);
});

test('an account id or Worker name that does not fit a path is refused before any call', async () => {
  const a = account();
  await rejects(readWorkerAccount(a.fetchFn, { token: TOKEN, accountId: '../x' }, WORKER), {
    message: 'E2E_CLOUDFLARE_ACCOUNT_ID is not 32 hexadecimal characters',
  });
  await rejects(readWorkerAccount(a.fetchFn, credentials, 'nibfin-0'), /not a Nibfin Worker name/);
  deepEqual(a.calls, []);
});

const APP = { status: 200, id: 7, slug: SLUG, clientId: 'Iv23made-up', ownerId: 42, ...GRANTS } as const;

test('the guard lets only a complete account through and names what differs', () => {
  equal(rerunBlocker(SNAPSHOT, APP, OWNER), undefined);
  const cases: [Partial<WorkerAccount>, RegExp][] = [
    [{ subdomain: '' }, /no workers\.dev subdomain/],
    [{ exists: false }, /no Worker nibfin-42/],
    [{ vars: { ...VARS, NIBFIN_OWNER: 'other' } }, /NIBFIN_OWNER is "other", expected "Owner"/],
    [{ vars: { ...VARS, NIBFIN_OWNER: 'owner' } }, /NIBFIN_OWNER is "owner", expected "Owner"/],
    [{ vars: { ...VARS, NIBFIN_OWNER_ID: '43' } }, /NIBFIN_OWNER_ID is "43", expected "42"/],
    [{ vars: { ...VARS, NIBFIN_OWNER_TYPE: undefined } }, /NIBFIN_OWNER_TYPE is missing/],
    [{ vars: { ...VARS, NIBFIN_APP_CLIENT_ID: '' } }, /NIBFIN_APP_CLIENT_ID is missing/],
    [{ vars: { ...VARS, NIBFIN_APP_SLUG: undefined } }, /NIBFIN_APP_SLUG is missing/],
    [{ vars: { ...VARS, NIBFIN_APP_SLUG: '../user' } }, /NIBFIN_APP_SLUG is "\.\.\/user", not an App slug/],
    [{ secretNames: ['NIBFIN_WEBHOOK_SECRET'] }, /\[NIBFIN_APP_PRIVATE_KEY\] are missing \(secret names: \[NIBFIN_WEBHOOK_SECRET\]\)/],
    [{ secretNames: ['NIBFIN_APP_PRIVATE_KEY'] }, /\[NIBFIN_WEBHOOK_SECRET\] are missing/],
  ];
  for (const [over, why] of cases) {
    const out = rerunBlocker({ ...SNAPSHOT, ...over }, APP, OWNER);
    equal(out?.status, 'failed');
    match(out?.reason ?? '', /^precondition not reached: .*run gh nibfin setup by hand/);
    match(out?.reason ?? '', why);
  }
  match(rerunBlocker(SNAPSHOT, { ...APP, clientId: 'Iv23other' }, OWNER)?.reason ?? '', /client id Iv23other/);
  match(rerunBlocker(SNAPSHOT, { ...APP, ownerId: 9 }, OWNER)?.reason ?? '', /belongs to the account id 9/);
  for (const status of [403, 404] as const)
    match(
      rerunBlocker(SNAPSHOT, { status }, OWNER)?.reason ?? '',
      new RegExp(`^R5\\.82: the App ${SLUG} is not readable with the run's own token.*answered ${status}`),
    );
});

const LABELS = accountItems(OWNER);
const line = (label: string, state = 'No change needed', mark = 'confirmed') => `  [${mark}] ${label}: ${state}`;
/** `setup`'s output with everything in place; `over` replaces an account item's line, or drops it with ''. */
const output = (over: Partial<Record<keyof typeof LABELS, string>> = {}, url = `https://${WORKER}.sub.workers.dev`) =>
  [
    `workerUrl: ${url}`,
    'items:',
    line('set up for account Owner', 'signed in'),
    line(`pull image ghcr.io/taco3064/nibfin@sha256:${'a'.repeat(64)}`, 'present'),
    line('sign in to Cloudflare', 'signed in for this run; nothing stored'),
    ...Object.entries(LABELS).map(([k, label]) => over[k as keyof typeof LABELS] ?? line(label)),
    '',
  ].join('\n');
const judged = (stdout: string) => {
  const c = new Check();
  judgeReadBack(c, stdout, OWNER, 'sub');
  return c.problems;
};

test('the read-back is parsed into the Worker URL and one item per line', () => {
  const r = parseReadBack(output({ app: line(LABELS.app, 'missing (timeout)', 'not confirmed') }).replaceAll('\n', '\r\n'));
  equal(r.workerUrl, `https://${WORKER}.sub.workers.dev`);
  equal(r.items.length, 10);
  deepEqual(stateOf(r.items, LABELS.app), { confirmed: false, state: 'missing (timeout)' });
  deepEqual(stateOf(r.items, LABELS.worker), { confirmed: true, state: 'No change needed' });
  deepEqual(parseReadBack('').items, []);
});

test('everything in place passes, also when GitHub hides the webhook secret', () => {
  deepEqual(judged(output()), []);
  const hidden = 'No change needed (secret not readable from GitHub; written again)';
  deepEqual(judged(output({ webhook: line(LABELS.webhook, hidden) })), []);
  // Only the webhook item may carry that note.
  equal(judged(output({ record: line(LABELS.record, hidden) })).length, 1);
});

test('a changed, unconfirmed, missing or repeated item is a problem that quotes what was read', () => {
  const rules = (problems: string[]) => problems.map((p) => p.split(':')[0]);
  const updated = judged(output({ webhook: line(LABELS.webhook, 'updated') }));
  deepEqual(rules(updated), ['R5.85']);
  match(updated[0] ?? '', /"check or sync App webhook" reads \[confirmed\] "updated"/);

  const open = judged(output({ webhook: line(LABELS.webhook, 'unknown (worker_unreachable)', 'not confirmed') }));
  deepEqual(rules(open), ['R5.83', 'R5.85']);
  match(open[0] ?? '', /worker_unreachable/);

  const selected = judged(output({ installation: line(LABELS.installation, 'installed on selected repositories') }));
  deepEqual(rules(selected), ['R5.82', 'R5.85']);
  match(selected[0] ?? '', /installed on selected repositories/);

  const missing = judged(output({ secrets: '' }));
  deepEqual(rules(missing), ['R5.84', 'R5.85']);
  match(missing[0] ?? '', /lists "check or write Worker secrets" not at all; lines read: \[confirmed\] set up for/);

  const twice = judged(output({ app: `${line(LABELS.app)}\n${line(LABELS.app, 'created')}` }));
  deepEqual(rules(twice), ['R5.80', 'R5.85']);
  match(twice[0] ?? '', /2 times/);

  const other = judged(output() + line('sign in to Cloudflare elsewhere', 'unknown (x)', 'not confirmed'));
  deepEqual(other, ['R5.85: the read-back has [not confirmed] sign in to Cloudflare elsewhere: unknown (x)']);
});

test('another Worker URL, or none, fails R5.83', () => {
  deepEqual(judged(output({}, 'https://nibfin-42.else.workers.dev')), [
    'R5.83: setup printed the workerUrl https://nibfin-42.else.workers.dev, expected https://nibfin-42.sub.workers.dev',
  ]);
  match(judged(output().replace(/^workerUrl.*\n/, '')).join(), /^R5\.83: setup printed the workerUrl \(none\)/);
});

/** What gh-nibfin prints on stderr without a terminal: with a token, and during a device login. */
const PROGRESS = 'started: sign in to Cloudflare\n';
const DEVICE_URL = 'open https://dash.cloudflare.com/oauth2/device/verify';
const DEVICE_LOGIN = `${PROGRESS}${DEVICE_URL}\nenter code ABCD-1234\n`;
const loginProblems = (result: Partial<ExecResult>) => {
  const c = new Check();
  judgeCloudflareLogin(c, { code: 0, stdout: output(), stderr: PROGRESS, ...result }, OWNER);
  return c.problems;
};

test('a rerun that used the token has no R5.92 problem, and a failure without a login is left to the exit code', () => {
  deepEqual(loginProblems({}), []);
  deepEqual(loginProblems({ code: 1, stdout: '', stderr: `${PROGRESS}cloudflare_api_failed: GET /accounts returned 403` }), []);
});

test('a device-login prompt fails R5.92 and is quoted, whatever the exit code', () => {
  for (const result of [{ code: 0 }, { code: 1, stdout: '' }]) {
    const problems = loginProblems({ ...result, stderr: DEVICE_LOGIN });
    equal(problems.length, 1);
    match(problems[0] ?? '', /^R5\.92: gh nibfin setup --yes should .*API token from the environment and no device login/);
    ok(problems[0]?.includes(`"${DEVICE_URL}"`), problems[0]);
    match(problems[0] ?? '', /output read: .*enter code ABCD-1234$/s);
  }
});

test('wrangler login output fails R5.92', () => {
  const failed = 'cloudflare_login_failed: wrangler login exited with status 1';
  const problems = loginProblems({ code: 1, stdout: '', stderr: `${PROGRESS}${failed}\n` });
  equal(problems.length, 1);
  ok(problems[0]?.startsWith('R5.92: ') && problems[0].includes(`"${failed}"`), problems[0]);
});

test('an unconfirmed or missing subdomain or Worker item fails R5.92', () => {
  for (const key of ['subdomain', 'worker'] as const) {
    const open = loginProblems({ stdout: output({ [key]: line(LABELS[key], 'unknown (timeout)', 'not confirmed') }) });
    deepEqual(open, [
      `R5.92: gh nibfin setup --yes did not finish the Cloudflare step "${LABELS[key]}" with the API token: ` +
        `it read [not confirmed] ${LABELS[key]}: unknown (timeout)`,
    ]);
    const missing = loginProblems({ stdout: output({ [key]: '' }) });
    equal(missing.length, 1);
    match(missing[0] ?? '', /^R5\.92: .* not at all; lines read: \[confirmed\] set up for/);
  }
});

test('the account is compared with the state before: a new deployment names both ids and times', () => {
  const problems = (after: WorkerAccount) => {
    const c = new Check();
    judgeAccount(c, SNAPSHOT, after, OWNER);
    return c.problems;
  };
  deepEqual(problems(structuredClone(SNAPSHOT)), []);
  const redeployed = problems({ ...SNAPSHOT, deployment: { id: 'd3', createdOn: '2026-12-04T00:00:00Z' } });
  equal(redeployed.length, 1);
  match(redeployed[0] ?? '', /^R5\.85: .*d2 \(2026-12-01T00:00:00Z\).*d3 \(2026-12-04T00:00:00Z\).*outside this run/);
  match(problems({ ...SNAPSHOT, vars: { ...VARS, NIBFIN_APP_SLUG: 'second' } }).join(), /NIBFIN_APP_SLUG was "nibfin-owner".*"second"/);
  match(problems({ ...SNAPSHOT, secretNames: [] }).join(), /R5\.84: .*has no secret/);
  match(problems({ subdomain: 'sub', exists: false, vars: {}, secretNames: [] }).join(), /R5\.80: Cloudflare has no Worker/);
});

test('the hider removes secret values, 32-hex ids and email addresses, and keeps image digests', () => {
  const digest = `ghcr.io/taco3064/nibfin@sha256:${'a'.repeat(64)}`;
  equal(
    hider([TOKEN])(`${TOKEN} ${ACCOUNT.toUpperCase()} Some.One+x@mail.example.com's Account ${digest}`),
    `[secret value removed by nibfin-e2e] <id> <email>'s Account ${digest}`,
  );
});

/** GitHub as the run's installation token reaches it: only the App. */
const appRoutes = (over: Record<string, Handler | object> = {}) =>
  routes({
    [`GET /apps/${SLUG}`]: { id: 7, client_id: VARS.NIBFIN_APP_CLIENT_ID, slug: SLUG, owner: { login: 'Owner', id: 42 }, ...GRANTS },
    ...over,
  });

/** Runs the scenario over the fakes; `calls` records every `gh nibfin` command with its options. */
async function run(
  options: {
    cloudflare?: ReturnType<typeof account>;
    app?: ReturnType<typeof routes>;
    /** The value of `E2E_APP_READ_TOKEN`; `null` leaves it out. */
    appToken?: string | null;
    result?: Partial<ExecResult>;
    env?: Record<string, string>;
  } = {},
) {
  const calls: { args: string[]; options?: GhNibfinOptions }[] = [];
  const cloudflare = options.cloudflare ?? account();
  const app = options.app ?? appRoutes();
  const appToken = options.appToken === undefined ? APP_TOKEN : options.appToken;
  const env = {
    ...(options.env ?? { E2E_CLOUDFLARE_API_TOKEN: TOKEN, E2E_CLOUDFLARE_ACCOUNT_ID: ACCOUNT, E2E_OWNER_TOKEN: GH_TOKEN }),
    ...(appToken === null ? {} : { E2E_APP_READ_TOKEN: appToken }),
  };
  const logs: string[] = [];
  const services = createServices('/none', (m) => logs.push(m), env);
  const scenario = setup({
    cloudflareEnv: services.cloudflareEnv,
    fetch: cloudflare.fetchFn,
    appReadToken: services.appReadToken,
    appGithub: app.github,
    ownerToken: services.ownerToken,
  });
  const out = await scenario.run(
    context(createGitHub(() => 'tok', cloudflare.fetchFn), {
      ownerLogin: async () => OWNER.login,
      ownerId: async () => OWNER.id,
      secretValues: () => [TOKEN, GH_TOKEN],
      log: (m) => logs.push(m),
      ghNibfin: async (args, o) => {
        calls.push({ args, options: o });
        return { code: 0, stdout: output(), stderr: '', ...options.result };
      },
    }),
  );
  return { out, calls, cloudflare, app, logs };
}

test('setup reruns once with the token as its only Cloudflare value and passes on an unchanged account', async () => {
  const r = await run();
  equal(r.out.status, 'passed', r.out.reason);
  deepEqual(r.calls, [
    {
      args: ['setup', '--yes'],
      options: { env: { ...Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, ''])), CLOUDFLARE_API_TOKEN: TOKEN } },
    },
  ]);
  // Two reads of four Cloudflare calls and three gist calls each, and one call to the Worker's owner endpoint.
  equal(r.cloudflare.calls.length, 15);
  equal(r.cloudflare.calls.filter((c) => c === `GET /gists/${GIST}`).length, 2);
  equal(r.cloudflare.calls.filter((c) => c === STATUS).length, 1);
  ok(r.cloudflare.calls.every((c) => c.startsWith('GET ')));
  // The run's token reads the App before and after the command, and calls nothing else.
  deepEqual(r.app.calls, [`GET /apps/${SLUG}`, `GET /apps/${SLUG}`]);
  match(r.out.reason, /Worker nibfin-42 and the App nibfin-owner in place: all 7 account items.*no device login\. The test owner's one secret gist is the same as before and names this Worker and this App\. The Worker's owner endpoint/);
  match(
    r.out.reason,
    /usable App private key, the App's slug, the App as installed on the test owner's account, approved permissions and events equal to those the App declares on GitHub and this Worker's webhook URL, and that the webhook secret matches\. Not proven: the reported installation against GitHub/,
  );
  match(r.out.reason, /the installation's pending-approval state, .* \(R5\.40, R5\.81\)/);
  match(r.out.reason, /nothing was out of date \(R5\.89\).*no organization \(R5\.86\)/);
});

test('a webhook secret GitHub hides passes and is named as not proven', async () => {
  const r = await run({ cloudflare: account({ [STATUS]: appStatus('hidden') }) });
  equal(r.out.status, 'passed', r.out.reason);
  match(r.out.reason, /GitHub hides the webhook secret, so its match is not proven\./);
  doesNotMatch(r.out.reason, /secret matches/);
});

test('a refused or wrong answer of the owner endpoint fails R5.88 and shows no token', async () => {
  const refused = { status: 403, data: { code: 'NOT_OWNER', message: `not the owner: ${GH_TOKEN}` } };
  const r = await run({ cloudflare: account({ [STATUS]: refused }) });
  equal(r.out.status, 'failed');
  match(r.out.reason, /^R5\.88: GET https:\/\/nibfin-42\.sub\.workers\.dev\/app\/status returned 403: NOT_OWNER not the owner: /);
  for (const shown of [r.out.reason, ...r.logs]) ok(!shown.includes(GH_TOKEN), shown);
  const wrong = await run({ cloudflare: account({ [STATUS]: appStatus('mismatch') }) });
  match(wrong.out.reason, /^R5\.88: .*hook\.secret is "mismatch"/);
  equal(wrong.out.status, 'failed');
  const notInstalled = await run({ cloudflare: account({ [STATUS]: { ...appStatus(), installed: false } }) });
  equal(notInstalled.out.status, 'failed');
  match(notInstalled.out.reason, /^R5\.88: GET https:\/\/nibfin-42\.sub\.workers\.dev\/app\/status: installed is false, expected true/);
});

test('an installation that has not approved what the App declares fails R5.88 with the item', async () => {
  const r = await run({ cloudflare: account({ [STATUS]: { ...appStatus(), permissions: { contents: 'write' } } }) });
  equal(r.out.status, 'failed');
  match(r.out.reason, /^R5\.88: GET .*\/app\/status: .*\(GET \/apps\/nibfin-owner\): checks: read \(approved: none\)\. .*approval \(R5\.40\)/);
});

test('an App answer without permissions and events lets setup run and then fails R5.88', async () => {
  const bare = { id: 7, client_id: VARS.NIBFIN_APP_CLIENT_ID, slug: SLUG, owner: { login: 'Owner', id: 42 } };
  const r = await run({ app: appRoutes({ [`GET /apps/${SLUG}`]: bare }) });
  equal(r.calls.length, 1);
  equal(r.out.status, 'failed');
  match(r.out.reason, /^R5\.88: .*GET \/apps\/nibfin-owner has no permissions; R5\.88: .*GET \/apps\/nibfin-owner has no events$/);
});

test('each host gets only its own token: GitHub and the Worker a GitHub login, Cloudflare the Cloudflare token', async () => {
  const a = account();
  const sent = new Set<string>();
  const fetchFn: typeof fetch = async (input, init) => {
    sent.add(`${new URL(String(input)).host} ${new Headers(init?.headers).get('authorization')}`);
    return a.fetchFn(input, init);
  };
  equal((await run({ cloudflare: { ...a, fetchFn } })).out.status, 'passed');
  // `tok` is the token of the GitHub client the context gets in these tests.
  deepEqual([...sent].sort(), [`api.cloudflare.com Bearer ${TOKEN}`, 'api.github.com Bearer tok', `${WORKER}.sub.workers.dev Bearer ${GH_TOKEN}`]);
});

test('an endpoint read that follows a failed second Cloudflare read uses the subdomain read before', async () => {
  let reads = 0;
  const r = await run({
    cloudflare: account({
      [`GET ${CF}/workers/subdomain`]: () => (++reads === 1 ? cf({ subdomain: 'sub' }) : cfError(500, 1, 'down')),
    }),
  });
  ok(r.cloudflare.calls.includes(STATUS));
  doesNotMatch(r.out.reason, /R5\.88/);
});

test('a missing Cloudflare variable is a named precondition before any call', async () => {
  const r = await run({ env: { E2E_CLOUDFLARE_API_TOKEN: TOKEN } });
  deepEqual(r.out, {
    status: 'failed',
    reason: 'precondition not reached: missing environment variable E2E_CLOUDFLARE_ACCOUNT_ID',
  });
  deepEqual([r.calls, r.cloudflare.calls, r.app.calls], [[], [], []]);
});

test('setup is not run on an account that is not in place', async () => {
  const limited = { status: 403, data: { message: 'API rate limit exceeded' } };
  const recased = cf({ bindings: Object.entries({ ...VARS, NIBFIN_OWNER: 'owner' }).map(([k, v]) => text(k, v)) });
  const cases: [Parameters<typeof run>[0], RegExp][] = [
    // `setup` would redeploy the Worker when the owner's login differs only in letter case.
    [{ cloudflare: account({ [`GET ${SCRIPT}/settings`]: recased }) }, /^precondition.*NIBFIN_OWNER is "owner", expected "Owner"/],
    [{ cloudflare: account({ [`GET ${SCRIPT}/settings`]: cfError(404, 10007, 'none') }) }, /^precondition.*no Worker nibfin-42/],
    [{ cloudflare: account({ [`GET ${SCRIPT}/secrets`]: cf([]) }) }, /^precondition.*secrets \[NIBFIN_APP_PRIVATE_KEY, /],
    [{ cloudflare: account({ [`GET ${CF}/workers/subdomain`]: cfError(404, 10007, 'none') }) }, /^precondition.*workers\/subdomain returned 404: 10007/],
    [{ app: appRoutes({ [`GET /apps/${SLUG}`]: { status: 404, data: {} } }) }, /^R5\.82: .*not public or no longer exists/],
    [{ app: appRoutes({ [`GET /apps/${SLUG}`]: { status: 403, data: { message: 'Forbidden' } } }) }, /^R5\.82: .*answered 403/],
    // A used-up rate limit is no statement about the App.
    [{ app: appRoutes({ [`GET /apps/${SLUG}`]: limited }) }, /^precondition.*rate limit exceeded/],
    [{ app: appRoutes({ [`GET /apps/${SLUG}`]: { status: 429, data: { message: 'Too Many Requests' } } }) }, /^precondition.*returned 429/],
  ];
  for (const [options, why] of cases) {
    const r = await run(options);
    equal(r.out.status, 'failed');
    match(r.out.reason, why);
    deepEqual(r.calls, []);
    ok(!r.cloudflare.calls.includes(STATUS));
  }
});

test('without the App read token, or with another kind of value, nothing is read and setup is not run', async () => {
  const cases: [string | null, RegExp][] = [
    [null, /^precondition not reached: missing environment variable E2E_APP_READ_TOKEN; setup was not run$/],
    ['  ', /^precondition not reached: missing environment variable E2E_APP_READ_TOKEN; setup was not run$/],
    // A user's token, such as the owner's own, would read a private App too.
    ['ghp_madeUpUserToken', /^precondition not reached: E2E_APP_READ_TOKEN must hold the run's own github\.token.*; setup was not run$/],
    ['github_pat_madeUpUserToken', /^precondition not reached: E2E_APP_READ_TOKEN must hold the run's own github\.token.*; setup was not run$/],
  ];
  for (const [appToken, why] of cases) {
    const r = await run({ appToken });
    equal(r.out.status, 'failed');
    match(r.out.reason, why);
    if (appToken?.trim()) ok(!r.out.reason.includes(appToken), r.out.reason);
    deepEqual([r.calls, r.cloudflare.calls, r.app.calls], [[], [], []]);
  }
});

test('both formats of an installation token are accepted', async () => {
  for (const appToken of ['ghs_madeUpShortToken', 'ghs_12345_eyJhbGciOi.eyJpc3Mi.c2lnbmF0-_']) {
    const r = await run({ appToken });
    equal(r.out.status, 'passed', r.out.reason);
  }
});

test("a failed command keeps the product's code, is reported once and shows no private value", async () => {
  const r = await run({
    result: {
      code: 1,
      stdout: '',
      stderr: `GET /accounts/${ACCOUNT}/workers failed for someone@example.com with ${TOKEN}\n${'x'.repeat(560)} cloudflare_account_ambiguous`,
    },
  });
  equal(r.out.status, 'failed');
  match(r.out.reason, /^R5\.80: gh nibfin setup --yes exited 1: .*cloudflare_account_ambiguous$/s);
  for (const hidden of [ACCOUNT, TOKEN, TOKEN.slice(-8), 'someone@example.com']) {
    ok(!r.out.reason.includes(hidden), `the reason shows ${hidden}`);
    ok(!r.logs.join('\n').includes(hidden), `the log shows ${hidden}`);
  }
  // The state after the failure is still read, the gist and the owner endpoint included, and adds no problem.
  equal(r.cloudflare.calls.length, 15);
});

test('a device login fails the scenario and its quoted line shows no private value, also across the cut', async () => {
  const email = 'someone@example.com';
  const plain = await run({ result: { stderr: `${DEVICE_URL}?a=${ACCOUNT}&t=${TOKEN} for ${email}` } });
  equal(plain.out.status, 'failed');
  match(plain.out.reason, /^R5\.92: .*sign-in line "open https:\/\/dash\.cloudflare\.com\/oauth2\/device\/verify\?a=\[secret value removed/);
  for (const value of [TOKEN, ACCOUNT, email]) {
    // The quoted line is cut at 200 characters, in the middle of the value.
    const start = `${DEVICE_URL}?`;
    const pad = 'x'.repeat(200 - start.length - 11) + ' ';
    const crossing = await run({ result: { stderr: `${start}${pad}${value} end` } });
    match(crossing.out.reason, /^R5\.92: /);
    for (const { out, logs } of [plain, crossing])
      for (const shown of [out.reason, ...logs])
        ok(!shown.includes(value.slice(0, 8)), `the start of ${value} is shown: ${shown}`);
  }
});

test('a change Cloudflare or GitHub shows after setup fails although the read-back claims none', async () => {
  let reads = 0;
  const redeployed = await run({
    cloudflare: account({ [`GET ${SCRIPT}/deployments`]: () => cf({ deployments: [deployment(`d${++reads}`)] }) }),
  });
  match(redeployed.out.reason, /^R5\.85: the latest deployment of nibfin-42 was d1 .* and is d2 /);
  let apps = 0;
  const replaced = await run({
    app: appRoutes({
      [`GET /apps/${SLUG}`]: () => ({ data: { id: ++apps, slug: SLUG, client_id: VARS.NIBFIN_APP_CLIENT_ID, owner: { id: 42 }, ...GRANTS } }),
    }),
  });
  match(replaced.out.reason, /^R5\.85: the App nibfin-owner was id 1, .* and is id 2, /);
  const created = await run({ result: { stderr: 'open https://github.com/settings/apps/new?state=x' } });
  match(created.out.reason, /^R5\.85: setup opened GitHub's App create page/);
});

test('a read that fails after setup is reported without the account id or an email address', async () => {
  let reads = 0;
  const r = await run({
    cloudflare: account({
      [`GET ${CF}/workers/subdomain`]: () =>
        ++reads === 1 ? cf({ subdomain: 'sub' }) : cfError(403, 9109, `no access to a@b.example (${ACCOUNT})`),
    }),
  });
  match(r.out.reason, /^R5\.85: Cloudflare GET .*returned 403: 9109 no access to <email> \(<account>\)$/);
  doesNotMatch(r.out.reason, new RegExp(ACCOUNT));
});

const readGist = (over: Record<string, Handler | object> = {}) => readWorkerGist(routes({ ...gistRoutes(), ...over }).github);
/** The problems of a gist that was in place before `setup` and answers with `over` after it. */
async function gistProblems(over: Record<string, Handler | object> = {}): Promise<string[]> {
  const c = new Check();
  const expected = { owner: OWNER, workerUrl: RECORD.workerUrl, app: APP };
  judgeGist(c, await readGist(), await readGist(over), expected);
  return c.problems;
}
const withRecord = (record: unknown, files: Record<string, object> = {}) =>
  gistProblems({ [`GET /gists/${GIST}`]: gistDetail(record, files) });
const GIST_CALL = 'R5.89: GET /gists/a1b2c3d4… after setup: ';

test('an unchanged gist passes, also with the record of another owner in it', async () => {
  deepEqual(await gistProblems(), []);
  deepEqual(await withRecord({ ...RECORD, workerUrl: `${RECORD.workerUrl}/` }), []);
  const organization = { ...RECORD, owner: { login: 'org', id: 99, type: 'Organization' } };
  deepEqual(await withRecord(RECORD, { 'nibfin-worker-99.json': { content: JSON.stringify(organization) } }), []);
});

test('a second, a public or another gist fails R5.89 and no reason has a full gist id', async () => {
  const second = gistItem(GIST_2, { created_at: '2026-12-04T00:00:00Z' });
  const two = await gistProblems({ 'GET /gists': { data: [second, gistItem()] } });
  equal(two.length, 1);
  match(two[0] ?? '', /^R5\.89: GET \/gists lists 2 Nibfin Worker record gists after setup, expected 1: ffeeddcc… \(created 2026-12-04T00:00:00Z, .*\), secret, owned by Owner \(42\); a1b2c3d4… /);

  const open = await gistProblems({ [`GET /gists/${GIST}`]: gistDetail(RECORD, {}, gistItem(GIST, { public: true })) });
  deepEqual(open, [`${GIST_CALL}the gist is public, expected secret`]);

  const moved = await gistProblems({
    'GET /gists': { data: [second] },
    [`GET /gists/${GIST_2}`]: gistDetail(RECORD, {}, second),
  });
  equal(moved.length, 1);
  match(moved[0] ?? '', /was in the gist a1b2c3d4… \(created 2026-11-30.*\) before setup and is in the gist ffeeddcc… \(created 2026-12-04/);

  const c = new Check();
  const gist = await readGist();
  judgeGist(c, gist, { ...gist, owner: { login: 'other', id: 9 } }, { owner: OWNER, workerUrl: RECORD.workerUrl, app: APP });
  deepEqual(c.problems, [`${GIST_CALL}the gist belongs to other (9), expected Owner (42)`]);

  for (const p of [...two, ...open, ...moved]) ok(!p.includes(GIST) && !p.includes(GIST_2), p);
});

test('a record value that differs from Cloudflare or GitHub fails with the field, the value and the expected one', async () => {
  const app = (over: object) => withRecord({ ...RECORD, app: { ...RECORD.app, ...over } });
  deepEqual(await withRecord({ ...RECORD, workerUrl: 'https://nibfin-42.else.workers.dev' }), [
    `${GIST_CALL}workerUrl is https://nibfin-42.else.workers.dev/, expected ${RECORD.workerUrl}`,
  ]);
  deepEqual(await app({ slug: 'nibfin-other' }), [`${GIST_CALL}app.slug is "nibfin-other", expected "nibfin-owner"`]);
  deepEqual(await app({ clientId: 'Iv23other' }), [`${GIST_CALL}app.clientId is "Iv23other", expected "Iv23made-up"`]);
  deepEqual(await app({ slug: 'private value', clientId: 'private value' }), [
    `${GIST_CALL}app.slug is a value of another form (not shown), expected "nibfin-owner"`,
    `${GIST_CALL}app.clientId is a value of another form (not shown), expected "Iv23made-up"`,
  ]);
  const query = await withRecord({ ...RECORD, workerUrl: `${RECORD.workerUrl}/?k=private` });
  match(query.join('\n'), /workerUrl is https:\/\/nibfin-42\.sub\.workers\.dev\/ \(the rest is not shown\), expected/);
  doesNotMatch(query.join('\n'), /private/);
});

test('a missing or empty record field is one problem and is not inferred', async () => {
  const app = (over: object) => withRecord({ ...RECORD, app: { ...RECORD.app, ...over } });
  const reader = (problem: string) => [`${GIST_CALL}${RECORD_FILE}: ${problem}`];
  deepEqual(await app({ slug: undefined }), [`${GIST_CALL}not reachable: the record has no app.slug`]);
  for (const slug of ['', ' ', 7]) deepEqual(await app({ slug }), reader('app.slug is empty or not a string'));
  for (const clientId of [undefined, ' ']) deepEqual(await app({ clientId }), reader('app.clientId is missing or empty'));
  for (const workerUrl of [undefined, ' '])
    deepEqual(await withRecord({ ...RECORD, workerUrl }), reader('workerUrl is missing or empty'));
});

test('anything outside the record fails by its place and never shows a value', async () => {
  const extra = await withRecord({ ...RECORD, note: 'private-value' }, { 'notes.txt': { content: 'private-value' } });
  deepEqual(extra, [
    `${GIST_CALL}the record has undocumented fields: [note] (values not shown)`,
    `${GIST_CALL}the gist has files that are no Worker record: [notes.txt]`,
  ]);
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEmadeup\n-----END RSA PRIVATE KEY-----';
  const secrets = await withRecord({ ...RECORD, app: { ...RECORD.app, webhookSecret: 'private-value' } }, { 'key.pem': { content: pem } });
  ok(secrets.includes(`${GIST_CALL}${RECORD_FILE} has a field named like a secret at app.webhookSecret (value not shown)`));
  ok(secrets.includes(`${GIST_CALL}key.pem has a key block at line 1 (value not shown)`));
  doesNotMatch([...extra, ...secrets].join('\n'), /private-value|MIIE|BEGIN/);
  const cut = await withRecord(RECORD, { 'nibfin-worker-99.json': { content: '{}', truncated: true } });
  deepEqual(cut, [
    `${GIST_CALL}GitHub returned [nibfin-worker-99.json] truncated, so they could not be searched completely for secrets`,
  ]);
});

test('setup is not run when the gist is missing or refused before it', async () => {
  const cases: [Handler | object, RegExp][] = [
    [{ data: [] }, /GET \/gists listed 0 gist\(s\) for Owner and none is a secret gist/],
    [{ status: 403, data: { message: 'Resource not accessible' } }, /GET \/gists returned 403; E2E_OWNER_TOKEN may lack the scope gist/],
  ];
  for (const [answer, why] of cases) {
    const r = await run({ cloudflare: account({ 'GET /gists': answer }) });
    equal(r.out.status, 'failed');
    match(r.out.reason, /^precondition not reached: the test owner's Worker record gist could not be read before setup: /);
    match(r.out.reason, why);
    match(r.out.reason, /setup was not run; run gh nibfin setup by hand/);
    deepEqual(r.calls, []);
    ok(!r.cloudflare.calls.includes(STATUS));
  }
});

test('a gist replaced during setup fails R5.89, and the final reason tells the two apart', async () => {
  let reads = 0;
  const second = gistItem(GIST_2, { created_at: '2026-12-04T00:00:00Z' });
  const r = await run({
    cloudflare: account({
      'GET /gists': () => ({ data: [++reads === 1 ? gistItem() : second] }),
      [`GET /gists/${GIST_2}`]: gistDetail(RECORD, {}, second),
    }),
  });
  equal(r.out.status, 'failed');
  match(r.out.reason, /^R5\.89: GET \/gists\/ffeeddcc… after setup: the record was in the gist a1b2c3d4… .* and is in the gist ffeeddcc… [^;]*$/);
  ok(!r.out.reason.includes(GIST) && !r.out.reason.includes(GIST_2));
});

test('the gist and the endpoint are compared with the App read before setup when the read after it fails', async () => {
  let reads = 0;
  const answer = { id: 7, client_id: VARS.NIBFIN_APP_CLIENT_ID, slug: SLUG, owner: { login: 'Owner', id: 42 }, ...GRANTS };
  const r = await run({
    app: appRoutes({ [`GET /apps/${SLUG}`]: () => (++reads === 1 ? { data: answer } : { status: 404, data: {} }) }),
  });
  match(r.out.reason, /^R5\.82: the App nibfin-owner is not readable with the run's own token after setup/);
  doesNotMatch(r.out.reason, /R5\.8[89]/);
});
