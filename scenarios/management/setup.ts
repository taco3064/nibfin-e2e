import { isDeepStrictEqual } from 'node:util';
import type { Env, ExecResult } from '../../src/host/exec.ts';
import { GitHubError } from '../../src/host/github.ts';
import type { GitHub } from '../../src/host/github.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { judgeAppStatus, readAppStatus, shownUrl, usableSlug } from '../lib/app-status.ts';
import { Check, message, precondition, redact, tail } from '../lib/check.ts';
import { redact as redactValues } from '../lib/checks.ts';
import { WORKER_VARS, readWorkerAccount } from '../lib/cloudflare.ts';
import type { WorkerAccount } from '../lib/cloudflare.ts';
import { sameUrl } from '../lib/host-status.ts';
import { detectCloudflareLogin, ghNibfinWithoutCloudflare, readWorkerGist } from '../lib/worker-gist.ts';
import type { GistSummary, WorkerGist } from '../lib/worker-gist.ts';

const NO_CHANGE = 'No change needed';
const SECRET_NAMES = ['NIBFIN_APP_PRIVATE_KEY', 'NIBFIN_WEBHOOK_SECRET'];
/** GitHub's page where a person creates an App, for an account or an organization. */
const CREATE_PAGE = /\/settings\/apps\/new\b/;

export interface Owner {
  login: string;
  id: number;
}

export const workerName = (owner: Owner) => `nibfin-${owner.id}`;

/** The Worker's URL, from the subdomain Cloudflare reports and never from what `setup` or the Worker says. */
export const workerUrlOf = (owner: Owner, subdomain: string) => `https://${workerName(owner)}.${subdomain}.workers.dev`;

/** The account's items in `setup`'s read-back, by their fixed action and target text. */
export const accountItems = (owner: Owner) => ({
  subdomain: 'check or create workers.dev subdomain',
  worker: `check or deploy Nibfin Worker ${workerName(owner)}`,
  app: 'check or create Nibfin App',
  secrets: 'check or write Worker secrets',
  webhook: 'check or sync App webhook',
  installation: 'check or open App installation',
  record: 'record in your secret gist Nibfin Worker record',
});

/**
 * The App as the run's own installation token, which is not its owner's login, reads it; 403 and 404
 * mean that token cannot see it.
 * `permissions` and `events` are as received, because only the owner endpoint's judge needs them and
 * a malformed one must not keep `setup` from running.
 */
export type AppRead =
  | { status: 200; id: number; slug: string; clientId: string; ownerId: number; permissions: unknown; events: unknown }
  | { status: 403 | 404 };

/** The App when it could be read. */
type ReadableApp = Extract<AppRead, { status: 200 }>;

async function readApp(github: GitHub, slug: string): Promise<AppRead> {
  const path = `/apps/${slug}`;
  try {
    const { status, data } = await github.rest<{
      id?: unknown;
      slug?: unknown;
      client_id?: unknown;
      owner?: { id?: unknown } | null;
      permissions?: unknown;
      events?: unknown;
    }>('GET', path, undefined, [404]);
    if (status === 404) return { status };
    const { id, slug: reported, client_id: clientId, permissions, events } = data;
    const ownerId = data.owner?.id;
    if (
      typeof id !== 'number' ||
      typeof reported !== 'string' ||
      typeof clientId !== 'string' ||
      typeof ownerId !== 'number'
    )
      throw new Error(`GitHub GET ${path} returned ${status} without the App's id, slug, client id and owner`);
    return { status: 200, id, slug: reported, clientId, ownerId, permissions, events };
  } catch (error) {
    // GitHub also answers a used-up rate limit with 403, which says nothing about the App.
    if (error instanceof GitHubError && error.status === 403 && !/rate limit/i.test(error.message))
      return { status: 403 };
    throw error;
  }
}

/**
 * The Worker's owner variables that do not name the test owner, each with what was read. The
 * comparison is exact, letter case included, because `setup` redeploys the Worker on any difference.
 */
function ownerProblems({ vars }: WorkerAccount, owner: Owner): string[] {
  const read = (name: (typeof WORKER_VARS)[number], expected: string) =>
    vars[name] === expected
      ? []
      : [`${name} is ${vars[name] === undefined ? 'missing' : `"${vars[name]}"`}, expected "${expected}"`];
  return [
    ...read('NIBFIN_OWNER', owner.login),
    ...read('NIBFIN_OWNER_ID', String(owner.id)),
    ...read('NIBFIN_OWNER_TYPE', 'User'),
  ];
}

const missingSecrets = (account: WorkerAccount) => SECRET_NAMES.filter((n) => !account.secretNames.includes(n));
const listed = (names: string[]) => `[${names.join(', ')}]`;

const notReached = (what: string) =>
  precondition(`${what}. setup was not run; run gh nibfin setup by hand for the test owner`);

/**
 * Why `setup` must not be rerun, or undefined when the account is in the state a finished `setup`
 * leaves. On a broken account an unattended rerun would deploy to the test owner's Worker and then
 * wait for a click on GitHub's create page. `app` is undefined when the Worker names no usable slug.
 */
export function rerunBlocker(account: WorkerAccount, app: AppRead | undefined, owner: Owner): ScenarioOutcome | undefined {
  const worker = workerName(owner);
  if (!account.subdomain) return notReached('the Cloudflare account has no workers.dev subdomain');
  if (!account.exists) return notReached(`Cloudflare has no Worker ${worker}`);
  const problems = ownerProblems(account, owner);
  const clientId = account.vars.NIBFIN_APP_CLIENT_ID;
  const slug = account.vars.NIBFIN_APP_SLUG;
  if (!clientId) problems.push('NIBFIN_APP_CLIENT_ID is missing or empty');
  if (!usableSlug(slug)) problems.push(`NIBFIN_APP_SLUG is ${slug ? `"${slug}", not an App slug` : 'missing or empty'}`);
  const missing = missingSecrets(account);
  if (missing.length)
    problems.push(`the secrets ${listed(missing)} are missing (secret names: ${listed(account.secretNames)})`);
  if (problems.length) return notReached(`the Worker ${worker}: ${problems.join('; ')}`);
  if (!app) return notReached(`the App ${slug} was not read`);
  if (app.status !== 200)
    return {
      status: 'failed',
      reason:
        `R5.82: the App ${slug} is not readable with the run's own token, so it is not public or no longer exists ` +
        `(GET /apps/${slug} answered ${app.status}); setup was not run`,
    };
  if (app.clientId !== clientId)
    return notReached(`the App ${slug} has the client id ${app.clientId}, but the Worker ${worker} names ${clientId}`);
  if (app.ownerId !== owner.id)
    return notReached(`the App ${slug} belongs to the account id ${app.ownerId}, not to ${owner.login} (${owner.id})`);
  return undefined;
}

export interface ReadBackItem {
  confirmed: boolean;
  /** `<action> <target>: <state>`, with the reason when not confirmed. */
  text: string;
}

export interface ReadBack {
  workerUrl?: string;
  items: ReadBackItem[];
}

/** `setup`'s read-back on stdout: the `workerUrl:` line and one line per item. */
export function parseReadBack(stdout: string): ReadBack {
  const out: ReadBack = { items: [] };
  for (const line of stdout.split(/\r?\n/)) {
    const item = /^\s*\[(confirmed|not confirmed)\]\s+(.*?)\s*$/.exec(line);
    if (item) out.items.push({ confirmed: item[1] === 'confirmed', text: item[2] as string });
    else out.workerUrl ??= /^\s*workerUrl:\s*(\S+)\s*$/.exec(line)?.[1];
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
 * Whether a state says nothing was changed. GitHub may hide the App's webhook secret; `setup` then
 * writes the same value again and adds that to the webhook item, which is no change either.
 */
const unchanged = (state: string, webhook: boolean) =>
  state === NO_CHANGE || (webhook && /^No change needed \(secret not readable from GitHub;.*\)$/.test(state));

/** Judges what `setup` read back (R5.80, R5.82–R5.85), against the subdomain Cloudflare reports. */
export function judgeReadBack(c: Check, stdout: string, owner: Owner, subdomain: string): void {
  const { workerUrl, items } = parseReadBack(stdout);
  const labels = accountItems(owner);
  const judge = (rule: string, key: keyof typeof labels, needs: 'confirmed' | 'unchanged') => {
    const label = labels[key];
    const s = stateOf(items, label);
    if ('problem' in s) return c.fail(rule, s.problem);
    const ok = s.confirmed && (needs === 'confirmed' || unchanged(s.state, key === 'webhook'));
    c.that(
      ok,
      rule,
      `"${label}" reads [${s.confirmed ? 'confirmed' : 'not confirmed'}] "${s.state}", expected ` +
        (needs === 'confirmed' ? 'it confirmed' : `[confirmed] "${NO_CHANGE}"`),
    );
  };
  judge('R5.80', 'worker', 'unchanged');
  judge('R5.80', 'app', 'unchanged');
  judge('R5.82', 'installation', 'unchanged');
  judge('R5.83', 'subdomain', 'confirmed');
  judge('R5.83', 'worker', 'confirmed');
  judge('R5.83', 'webhook', 'confirmed');
  const url = workerUrlOf(owner, subdomain);
  c.that(workerUrl === url, 'R5.83', `setup printed the workerUrl ${workerUrl ?? '(none)'}, expected ${url}`);
  judge('R5.84', 'secrets', 'confirmed');
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) judge('R5.85', key, 'unchanged');
  // The other items (this host's image, the sign-in) may read as they like, but none may be unconfirmed.
  const others = items.filter((i) => !i.confirmed && !Object.values(labels).some((l) => i.text.startsWith(`${l}:`)));
  for (const i of others) c.fail('R5.85', `the read-back has [not confirmed] ${i.text}`);
}

/**
 * Judges that the rerun did its Cloudflare steps with the API token from the environment and no
 * device login (R5.92). The sign-in item reads the same with a token and with a device login, so the
 * output is searched for a login, whatever the exit code. `r` must already be hidden as a whole,
 * because the quoted line is cut. A failed command without a login line is judged by its exit code.
 */
export function judgeCloudflareLogin(c: Check, r: ExecResult, owner: Owner): void {
  const login = detectCloudflareLogin(`${r.stdout}\n${r.stderr}`);
  if (login)
    c.fail(
      'R5.92',
      'gh nibfin setup --yes should finish its Cloudflare steps with the API token from the environment and no ' +
        `device login, but its output has the Cloudflare sign-in line "${login.line}"; output read: ${tail(r)}`,
    );
  if (r.code !== 0) return;
  const { items } = parseReadBack(r.stdout);
  const { subdomain, worker } = accountItems(owner);
  for (const label of [subdomain, worker]) {
    const s = stateOf(items, label);
    const problem = 'problem' in s ? s.problem : s.confirmed ? undefined : `it read [not confirmed] ${label}: ${s.state}`;
    if (problem)
      c.fail('R5.92', `gh nibfin setup --yes did not finish the Cloudflare step "${label}" with the API token: ${problem}`);
  }
}

/** Judges what Cloudflare reports after `setup` on its own, and against the state before it. */
export function judgeAccount(c: Check, before: WorkerAccount, after: WorkerAccount, owner: Owner): void {
  const worker = workerName(owner);
  if (c.that(after.exists, 'R5.80', `Cloudflare has no Worker ${worker} after setup`)) {
    for (const p of ownerProblems(after, owner)) c.fail('R5.80', `the Worker ${worker} after setup: ${p}`);
    const missing = missingSecrets(after);
    c.that(
      !missing.length,
      'R5.84',
      `the Worker ${worker} has no secret ${listed(missing)} after setup (secret names: ${listed(after.secretNames)})`,
    );
  }
  const same = (what: string, a: unknown, b: unknown) =>
    c.that(
      isDeepStrictEqual(a, b),
      'R5.85',
      `${what} was ${JSON.stringify(a) ?? 'missing'} before setup and is ${JSON.stringify(b) ?? 'missing'} after it`,
    );
  same('the workers.dev subdomain', before.subdomain, after.subdomain);
  for (const name of WORKER_VARS) same(`the Worker's ${name}`, before.vars[name], after.vars[name]);
  same("the Worker's list of secret names", before.secretNames, after.secretNames);
  const at = (d: WorkerAccount['deployment']) => (d ? `${d.id} (${d.createdOn})` : 'missing');
  c.that(
    before.deployment?.id === after.deployment?.id,
    'R5.85',
    `the latest deployment of ${worker} was ${at(before.deployment)} before setup and is ${at(after.deployment)} after it; ` +
      'a deploy made outside this run would look the same',
  );
}

/** Judges that the App is the same one after `setup`, and still public. */
export function judgeApp(c: Check, before: AppRead, after: AppRead, slug: string): void {
  if (after.status !== 200)
    return c.fail('R5.82', `the App ${slug} is not readable with the run's own token after setup (GET answered ${after.status})`);
  const text = (a: AppRead) => (a.status === 200 ? `id ${a.id}, client id ${a.clientId}` : `unreadable (${a.status})`);
  c.that(
    text(before) === text(after),
    'R5.85',
    `the App ${slug} was ${text(before)} before setup and is ${text(after)} after it`,
  );
}

/** The start of a gist's id. The whole id is the link to a secret gist, and `hider` would hide it. */
const shortId = (g: GistSummary) => `${g.id.slice(0, 8)}…`;
const gistText = (g: GistSummary) =>
  `${shortId(g)} (created ${g.createdAt ?? 'at an unknown time'}, updated ${g.updatedAt ?? 'at an unknown time'})`;
const gistOwner = (g: GistSummary) => `${g.owner.login ?? 'an unknown account'} (${g.owner.id ?? 'no id'})`;

const OTHER_FORM = 'a value of another form (not shown)';
const shownSlug = (slug: string) => (usableSlug(slug) ? `"${slug}"` : OTHER_FORM);
const shownClientId = (id: string) => (/^Iv[\w.-]{1,40}$/.test(id) ? `"${id}"` : OTHER_FORM);

/**
 * Judges the owner's Worker record gist after `setup` (R5.89): the one secret gist it was before,
 * with the Worker's URL and the App's slug and client id, and nothing else. `workerUrl` must come from
 * Cloudflare and `app` from GitHub. Record files of other owners are legitimate, because
 * `setup --org` keeps an organization's record in the same gist.
 */
export function judgeGist(
  c: Check,
  before: WorkerGist,
  after: WorkerGist,
  expected: { owner: Owner; workerUrl: string; app: Pick<ReadableApp, 'slug' | 'clientId'> },
): void {
  const { owner, workerUrl, app } = expected;
  const { record, matching } = after;
  c.that(
    matching.length === 1,
    'R5.89',
    `GET /gists lists ${matching.length} Nibfin Worker record gists after setup, expected 1: ` +
      matching.map((g) => `${gistText(g)}, ${g.visibility}, owned by ${gistOwner(g)}`).join('; '),
  );
  const fail = (problem: string) => c.fail('R5.89', `GET /gists/${shortId(after)} after setup: ${problem}`);
  if (after.visibility !== 'secret') fail(`the gist is ${after.visibility}, expected secret`);
  if (after.owner.id !== owner.id) fail(`the gist belongs to ${gistOwner(after)}, expected ${owner.login} (${owner.id})`);
  if (after.id !== before.id)
    fail(`the record was in the gist ${gistText(before)} before setup and is in the gist ${gistText(after)} after it`);

  // The reader already reports a missing or empty field in `problems`, except a missing slug.
  for (const p of record.problems) fail(p);
  if (record.workerUrl?.trim() && !sameUrl(record.workerUrl, workerUrl))
    fail(`workerUrl is ${shownUrl(record.workerUrl)}, expected ${workerUrl}`);
  const { slug, clientId } = record.app ?? {};
  if (slug === undefined) {
    if (!record.problems.some((p) => p.includes('app.slug'))) fail('not reachable: the record has no app.slug');
  } else if (slug.trim() && slug !== app.slug) fail(`app.slug is ${shownSlug(slug)}, expected "${app.slug}"`);
  if (clientId?.trim() && clientId !== app.clientId)
    fail(`app.clientId is ${shownClientId(clientId)}, expected "${app.clientId}"`);

  if (record.extraKeys.length) fail(`the record has undocumented fields: ${listed(record.extraKeys)} (values not shown)`);
  if (after.extraFiles.length) fail(`the gist has files that are no Worker record: ${listed(after.extraFiles)}`);
  for (const { file, where, kind } of after.secrets)
    fail(`${file} has ${kind === 'pem-block' ? 'a key block' : 'a field named like a secret'} at ${where} (value not shown)`);
  if (after.truncatedFiles.length)
    fail(`GitHub returned ${listed(after.truncatedFiles)} truncated, so they could not be searched completely for secrets`);
}

/**
 * Hides what a reason or a log must not show: the secret values, the Cloudflare account id and any
 * other id of its form, and email addresses, which Cloudflare account names often contain. Apply it
 * to a whole text before the text is shortened, so no part of a value is left at the cut.
 */
export function hider(values: string[]): (text: string) => string {
  return (text) =>
    redact(redactValues(text, values))
      .replace(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/gi, '<id>')
      .replace(/[\w.+%-]+(?:@|%40)[\w-]+(?:\.[\w-]+)+/g, '<email>');
}

/** The test owner's Cloudflare account and App, in the state a finished `setup` leaves. */
interface InPlace {
  before: WorkerAccount;
  app: ReadableApp;
  slug: string;
  readAccount: () => Promise<WorkerAccount>;
}

/**
 * Reads the test owner's Worker and App and returns them only when `setup` may be rerun; otherwise the
 * outcome that says why not (see `rerunBlocker`). Every scenario that runs `setup` calls this first.
 */
export async function readInPlace(
  host: Pick<HostServices, 'fetch' | 'appReadToken' | 'appGithub'>,
  ctx: Pick<RunContext, 'signal'>,
  env: Record<string, string>,
  owner: Owner,
): Promise<InPlace | ScenarioOutcome> {
  // First, so that nothing is read when the App could not be shown to be public anyway.
  try {
    host.appReadToken();
  } catch (error) {
    return precondition(`${message(error)}; setup was not run`);
  }
  const credentials = { token: env.CLOUDFLARE_API_TOKEN ?? '', accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '' };
  const readAccount = () => readWorkerAccount(host.fetch, credentials, workerName(owner), ctx.signal);
  let before: WorkerAccount;
  let app: AppRead | undefined;
  try {
    before = await readAccount();
    const slug = before.vars.NIBFIN_APP_SLUG;
    // The run's installation token reads another App only while it is public.
    if (usableSlug(slug)) app = await readApp(host.appGithub, slug);
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return notReached(`the account could not be read before setup: ${message(error)}`);
  }
  const blocked = rerunBlocker(before, app, owner);
  if (blocked) return blocked;
  // The guard lets only a readable App through.
  return { before, app: app as ReadableApp, slug: before.vars.NIBFIN_APP_SLUG as string, readAccount };
}

/** Reruns `setup` with the Cloudflare API token as its only Cloudflare variable; the output is hidden as a whole. */
export async function setupWithToken(
  ctx: Pick<RunContext, 'ghNibfin'>,
  token: string,
  hide: (text: string) => string,
): Promise<ExecResult> {
  // The runner's own login match is not used: it was cut before anything was hidden.
  const { result: r } = await ghNibfinWithoutCloudflare(ctx, ['setup', '--yes'], { cloudflareToken: token });
  return { code: r.code, stdout: hide(r.stdout), stderr: hide(r.stderr) };
}

type Services = Pick<HostServices, 'env' | 'fetch' | 'appReadToken' | 'appGithub' | 'ownerToken'>;

async function rerun(
  host: Services,
  ctx: RunContext,
  env: Record<string, string>,
  hide: (text: string) => string,
): Promise<ScenarioOutcome> {
  const owner: Owner = { login: await ctx.ownerLogin(), id: await ctx.ownerId() };
  const inPlace = await readInPlace(host, ctx, env, owner);
  if ('status' in inPlace) return inPlace;
  const { before, app, slug, readAccount } = inPlace;
  // The App as GitHub last reported it.
  let reported = app;

  // Without the gist before the command, "the same gist" could not be judged after it.
  let gistBefore: WorkerGist;
  try {
    gistBefore = await readWorkerGist(ctx.github);
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return notReached(`the test owner's Worker record gist could not be read before setup: ${message(error)}`);
  }

  const r = await setupWithToken(ctx, env.CLOUDFLARE_API_TOKEN ?? '', hide);
  const c = new Check();
  let after: WorkerAccount | undefined;
  await c.part('R5.85', async () => {
    after = await readAccount();
    judgeAccount(c, before, after, owner);
  });
  await c.part('R5.85', async () => {
    const appAfter = await readApp(host.appGithub, slug);
    if (appAfter.status === 200) reported = appAfter;
    judgeApp(c, app, appAfter, slug);
  });
  const workerUrl = workerUrlOf(owner, (after ?? before).subdomain);
  await c.part('R5.89', async () =>
    judgeGist(c, gistBefore, await readWorkerGist(ctx.github), { owner, workerUrl, app: reported }),
  );
  // Also after a failed command, because what the Worker reports can explain the failure.
  let webhookSecret: ReturnType<typeof judgeAppStatus>;
  await c.part('R5.88', async () => {
    const answer = await readAppStatus(host.fetch, { workerUrl, ownerId: owner.id, token: host.ownerToken() }, ctx.signal);
    webhookSecret = judgeAppStatus(c, answer, workerUrl, reported);
  });
  if (ctx.signal.aborted) throw ctx.signal.reason;
  c.that(
    !CREATE_PAGE.test(`${r.stdout}\n${r.stderr}`),
    'R5.85',
    `setup opened GitHub's App create page although the App ${slug} exists: ${tail(r)}`,
  );
  judgeCloudflareLogin(c, r, owner);
  // After a failed command the read-back is missing or partial; judging it would report one cause under every rule.
  if (c.that(r.code === 0, 'R5.80', `gh nibfin setup --yes exited ${r.code}: ${tail(r)}`))
    judgeReadBack(c, r.stdout, owner, (after ?? before).subdomain);
  const count = Object.keys(accountItems(owner)).length;
  return c.outcome(
    `gh nibfin setup --yes found the Worker ${workerName(owner)} and the App ${slug} in place: all ${count} account items ` +
      `read "${NO_CHANGE}", and Cloudflare and GitHub show the same state and latest deployment as before. ` +
      'The Cloudflare steps finished with the API token from the environment and no device login. ' +
      "The test owner's one secret gist is the same as before and names this Worker and this App. " +
      "The Worker's owner endpoint reports a usable App private key, the App's slug, the App as installed on the " +
      "test owner's account, approved permissions and events equal to those the App declares on GitHub and this " +
      "Worker's webhook URL, and " +
      (webhookSecret === 'match'
        ? 'that the webhook secret matches. '
        : 'GitHub hides the webhook secret, so its match is not proven. ') +
      'Not proven: ' +
      "the reported installation against GitHub, because only the App's own key can read it there (R5.88), " +
      "the installation's pending-approval state, which would need a version that asks for a new permission and a " +
      'manual click on GitHub (R5.40, R5.81), ' +
      'that a rerun with something to update writes it into the same gist, because nothing was out of date (R5.89), ' +
      "an organization's gist, because the gate has no organization (R5.86), " +
      'that the App private key and webhook secret are only in the Worker (R5.84), and the first attended run (device ' +
      'login and subdomain creation, R5.83)',
  );
}

/**
 * The test owner's Cloudflare API token and account id, read from `E2E_CLOUDFLARE_API_TOKEN` and
 * `E2E_CLOUDFLARE_ACCOUNT_ID` and returned under the names `CLOUDFLARE_API_TOKEN` and
 * `CLOUDFLARE_ACCOUNT_ID`. A command that signs in to Cloudflare without a person (Proposal R5.92)
 * gets only the token, for that one command; the account id is for the harness's own reads. A
 * missing variable throws naming it. Only the scenarios that read Cloudflare need them.
 */
export function cloudflareEnv(env: Env): Record<string, string> {
  const read = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`missing environment variable ${name}`);
    return value;
  };
  return { CLOUDFLARE_API_TOKEN: read('E2E_CLOUDFLARE_API_TOKEN'), CLOUDFLARE_ACCOUNT_ID: read('E2E_CLOUDFLARE_ACCOUNT_ID') };
}

/**
 * Runs a scenario that needs the test owner's Cloudflare variables. A missing one is a precondition
 * naming it, and `hide` (see `hider`) is applied to every reason and error.
 */
export async function withCloudflare(
  host: Pick<HostServices, 'env'>,
  ctx: RunContext,
  run: (env: Record<string, string>, hide: (text: string) => string) => Promise<ScenarioOutcome>,
): Promise<ScenarioOutcome> {
  let env: Record<string, string>;
  try {
    env = cloudflareEnv(host.env);
  } catch (error) {
    return precondition(message(error));
  }
  const hide = hider([...ctx.secretValues(), ...Object.values(env)]);
  try {
    const out = await run(env, hide);
    return { ...out, reason: hide(out.reason) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    // Without the cause, which would carry the unhidden text along.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(hide(message(error)));
  }
}

/**
 * Reruns `gh nibfin setup` for the test owner, whose App and Worker an attended first run created,
 * and checks that everything is in place and that nothing was changed or created. The whole gate
 * depends on this App and its repair can need a person, so this scenario itself only reads, and it
 * runs `setup` only when there is nothing for it to repair (see `rerunBlocker`).
 *
 * With `--yes` there is no preview (Proposal R5.21), so the per-item result is judged in the
 * read-back, and against what Cloudflare and GitHub report before and after. The command gets the
 * Cloudflare API token and no other Cloudflare variable or login, and must not start a device login
 * (R5.92).
 *
 * The Worker's owner endpoint is then read with the test owner's `gh` login: it must report a usable
 * App private key, the App's slug as GitHub reports it, the App as installed on the test owner's
 * account, approved permissions and events equal to those the App declares on GitHub, this Worker's
 * webhook URL, a webhook secret that matches or that GitHub hides, and no key or secret (R5.88).
 *
 * The test owner's gist with the Worker record is read before and after the command. It must be one
 * secret gist, the same one both times, that names the Worker and the App as Cloudflare and GitHub
 * report them and holds nothing else (R5.89).
 *
 * Not covered: the repair of a wrong webhook URL or secret (R5.85, R5.88), because the endpoint can
 * only write the correct values and a mismatch would break the App the whole gate depends on; that the webhook
 * secret matches, when GitHub hides it; a comparison of the reported installation with GitHub, which
 * shows it only to the App's own key (R5.88); the installation's pending-approval state, which would
 * need a version that asks for a new permission and a manual click on GitHub (R5.40, R5.81); the
 * endpoint's "not installed" answer and the install page that `setup` then reopens (R5.85), which would
 * need the App uninstalled and a manual click to install it again (R5.81); the device login and the
 * creation of the subdomain (R5.83), which happen only in the first, attended run; a rerun with neither a token nor a login, which needs
 * a person for the device login; that a rerun with something to update writes it into the same gist
 * (R5.89), because nothing is out of date here and the scenario never damages the gist; the gist of an
 * organization, which the gate does not have (R5.86); and that the two secrets are nowhere but in the
 * Worker (R5.84), which cannot be proven.
 */
export function setup(host: Services): Scenario {
  return {
    id: 'setup',
    rules: ['R5.80', 'R5.82', 'R5.83', 'R5.84', 'R5.85', 'R5.88', 'R5.89', 'R5.92'],
    platforms: ['linux'],
    requires: ['nibfin'],
    run: (ctx) => withCloudflare(host, ctx, (env, hide) => rerun(host, ctx, env, hide)),
  };
}
