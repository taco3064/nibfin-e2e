import { deepEqual, doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import type { GhNibfinOptions } from '../../src/types.ts';
import {
  CLOUDFLARE_ENV_BLANK,
  RECORD_DESCRIPTION,
  detectCloudflareLogin,
  ghNibfinWithoutCloudflare,
  isOwnWorkerUrl,
  parseWorkerRecord,
  readWorkerGist,
  secretFindings,
} from '../../scenarios/lib/worker-gist.ts';
import { routes } from './fake.ts';

const ME = { login: 'sandbox-bot', id: 4242 };
const FILE = 'nibfin-worker-4242.json';
const record = (over: Record<string, unknown> = {}) => ({
  version: 1,
  owner: { login: ME.login, id: ME.id, type: 'User' },
  workerUrl: 'https://nibfin-4242.acct-sub.workers.dev',
  app: { slug: 'nibfin-sandbox-bot', id: 777, clientId: 'Iv23liExampleClient' },
  ...over,
});
const PEM_VALUE = '-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretbytesXYZ\n-----END RSA PRIVATE KEY-----';

const gistItem = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  description: RECORD_DESCRIPTION,
  public: false,
  owner: { login: ME.login, id: ME.id },
  created_at: '2026-11-30T10:00:00Z',
  updated_at: '2026-12-01T09:00:00Z',
  ...over,
});
const other = (i: number) => ({
  id: `o${i}`,
  description: `notes ${i}`,
  public: true,
  owner: { login: ME.login, id: ME.id },
  created_at: '2026-01-01T00:00:00Z',
});

/** A GitHub fake with the caller, a paged gist list and gist details by id. */
function fake(list: object[], details: Record<string, object> = {}, listStatus?: number) {
  return routes({
    'GET /user': ME,
    'GET /gists': (_b, url) => {
      if (listStatus) return { status: listStatus, data: { message: 'Not Found' } };
      const page = Number(url.searchParams.get('page'));
      return list.slice((page - 1) * 100, page * 100);
    },
    ...Object.fromEntries(Object.entries(details).map(([id, d]) => [`GET /gists/${id}`, d])),
  });
}
const detail = (id: string, files: Record<string, string>, over: Record<string, unknown> = {}) => ({
  ...gistItem(id),
  files: Object.fromEntries(Object.entries(files).map(([n, c]) => [n, { filename: n, content: c, truncated: false }])),
  ...over,
});

test('a valid secret gist is found across two list pages and read to the record', async () => {
  const list = [...Array.from({ length: 100 }, (_, i) => other(i)), gistItem('g1')];
  const { github, calls } = fake(list, { g1: detail('g1', { [FILE]: JSON.stringify(record()) }) });
  const g = await readWorkerGist(github);
  equal(g.id, 'g1');
  equal(g.visibility, 'secret');
  deepEqual(g.owner, ME);
  equal(g.updatedAt, '2026-12-01T09:00:00Z');
  equal(g.listed, 101);
  deepEqual(g.record.problems, []);
  deepEqual(g.record.extraKeys, []);
  equal(g.record.workerUrl, 'https://nibfin-4242.acct-sub.workers.dev');
  deepEqual(g.record.app, { slug: 'nibfin-sandbox-bot', id: 777, clientId: 'Iv23liExampleClient' });
  deepEqual(g.files, [FILE]);
  deepEqual(g.extraFiles, []);
  deepEqual(g.otherRecords, []);
  deepEqual(g.secrets, []);
  ok(calls.includes('GET /gists?per_page=100&page=2'));
  ok(calls.includes('GET /gists/g1'));
});

test('the oldest secret gist of the caller is chosen; others stay in matching', async () => {
  const list = [
    gistItem('newer', { created_at: '2026-12-01T00:00:00Z' }),
    gistItem('older'),
    gistItem('pub', { public: true, created_at: '2026-01-01T00:00:00Z' }),
  ];
  const { github } = fake(list, { older: detail('older', { [FILE]: JSON.stringify(record()) }) });
  const g = await readWorkerGist(github);
  equal(g.id, 'older');
  deepEqual(
    g.matching.map((m) => [m.id, m.visibility]),
    [
      ['newer', 'secret'],
      ['older', 'secret'],
      ['pub', 'public'],
    ],
  );
});

test('a missing field is a problem naming the field', () => {
  const r = parseWorkerRecord(FILE, JSON.stringify(record({ app: { slug: 's' } })), { ownerId: ME.id });
  deepEqual(r.problems, [`${FILE}: app.clientId is missing or empty`]);
});

test('a foreign worker URL, wrong owner and bad version are problems without values', () => {
  const r = parseWorkerRecord(
    FILE,
    JSON.stringify(record({ version: 2, workerUrl: 'https://evil.example.com/nibfin', owner: { login: 'x', id: 1, type: 'Organization' } })),
    { ownerId: ME.id, ownerType: 'User' },
  );
  equal(r.problems.length, 4);
  for (const p of r.problems) doesNotMatch(p, /evil\.example/);
  equal(parseWorkerRecord(FILE, 'not json', { ownerId: ME.id }).problems[0], `${FILE} is not valid JSON`);
  for (const bad of [
    'https://nibfin-4242.acct.workers.dev/path',
    'https://nibfin-4242.acct.workers.dev:8443',
    'https://user@nibfin-4242.acct.workers.dev',
    'https://nibfin-4242.acct.workers.dev?x=1',
    'http://nibfin-4242.acct.workers.dev',
    'https://nibfin-4243.acct.workers.dev',
  ])
    equal(parseWorkerRecord(FILE, JSON.stringify(record({ workerUrl: bad })), { ownerId: ME.id }).problems.length, 1, bad);
});

test('an extra key and an extra file are reported, and the secret-named key is flagged without its value', async () => {
  const withExtra = record({ app: { clientId: 'Iv23liExampleClient', privateKey: 'super-secret-value-123' } });
  const { github } = fake([gistItem('g1')], {
    g1: detail('g1', { [FILE]: JSON.stringify(withExtra), 'notes.txt': 'hello', 'nibfin-worker-99.json': '{}' }),
  });
  const g = await readWorkerGist(github);
  deepEqual(g.record.extraKeys, ['app.privateKey']);
  deepEqual(g.extraFiles, ['notes.txt']);
  deepEqual(g.otherRecords, ['nibfin-worker-99.json']);
  deepEqual(g.secrets, [{ file: FILE, where: 'app.privateKey', kind: 'secret-key-name' }]);
  const shown = JSON.stringify({ secrets: g.secrets, problems: g.record.problems, extra: g.record.extraKeys });
  doesNotMatch(shown, /super-secret-value/);
});

test('a PEM-looking value is flagged by location and never quoted', () => {
  const found = secretFindings({
    [FILE]: JSON.stringify(record({ workerUrl: PEM_VALUE })),
    'key.txt': `intro\n${PEM_VALUE}`,
  });
  deepEqual(found, [
    { file: FILE, where: 'workerUrl', kind: 'pem-block' },
    { file: 'key.txt', where: 'line 2', kind: 'pem-block' },
  ]);
  doesNotMatch(JSON.stringify(found), /MIIE/);
  const r = parseWorkerRecord(FILE, JSON.stringify(record({ workerUrl: PEM_VALUE })), { ownerId: ME.id });
  doesNotMatch(r.problems.join('\n'), /MIIE|BEGIN/);
  deepEqual(secretFindings({ [FILE]: JSON.stringify(record()) }), []);
});

test('a public gist with the description is listed but not chosen, and the failure names it', async () => {
  const { github } = fake([gistItem('pub', { public: true }), other(1)]);
  await rejects(readWorkerGist(github), (err: Error) => {
    match(err.message, /listed 2 gist\(s\) for sandbox-bot/);
    match(err.message, /pub \(public, owner sandbox-bot\)/);
    match(err.message, /run gh nibfin setup/);
    return true;
  });
});

test('with no matching gist the failure lists the descriptions seen', async () => {
  const { github } = fake([other(1), other(2)]);
  await rejects(readWorkerGist(github), /descriptions seen: "notes 1", "notes 2"/);
});

test('a missing owner file names the gist and the files present', async () => {
  const { github } = fake([gistItem('g1')], { g1: detail('g1', { 'nibfin-worker-1.json': '{}' }) });
  await rejects(readWorkerGist(github), /GET \/gists\/g1 has no nibfin-worker-4242\.json; its files are nibfin-worker-1\.json/);
});

test('a truncated record file is a problem', async () => {
  const d = detail('g1', { [FILE]: JSON.stringify(record()) });
  (d.files[FILE] as { truncated: boolean }).truncated = true;
  const { github } = fake([gistItem('g1')], { g1: d });
  const g = await readWorkerGist(github);
  deepEqual(g.truncatedFiles, [FILE]);
  match(g.record.problems[0] as string, /truncated in GET \/gists\/g1/);
});

test('a refused gist list names the call, the status and the gist scope', async () => {
  const { github } = fake([], {}, 403);
  await rejects(readWorkerGist(github), (err: Error) => {
    match(err.message, /GET \/gists returned 403/);
    match(err.message, /E2E_OWNER_TOKEN may lack the scope gist/);
    doesNotMatch(err.message, /\btok\b/);
    return true;
  });
});

test('detectCloudflareLogin quotes device-login lines and passes clean output', () => {
  const wrangler = [
    '\x1b[33mAttempting to login via OAuth...\x1b[0m',
    'Visit https://dash.cloudflare.com/oauth2/auth?response_type=code&client_id=x to log in',
  ].join('\n');
  deepEqual(detectCloudflareLogin(wrangler), {
    line: 'Visit https://dash.cloudflare.com/oauth2/auth?response_type=code&client_id=x to log in',
  });
  deepEqual(detectCloudflareLogin('step: open this URL and approve the Cloudflare sign-in'), {
    line: 'step: open this URL and approve the Cloudflare sign-in',
  });
  deepEqual(detectCloudflareLogin('Cloudflare shows code ABCD-1234'), { line: 'Cloudflare shows code ABCD-1234' });
  deepEqual(detectCloudflareLogin('{"error":{"code":"cloudflare_login_failed"}}'), {
    line: '{"error":{"code":"cloudflare_login_failed"}}',
  });
  equal(detectCloudflareLogin('a'.repeat(300) + ' wrangler login')?.line.length, 200);
  const clean = JSON.stringify({ ok: true, repository: 'o/exec', worker: 'https://nibfin-4242.acct.workers.dev' }, null, 2);
  equal(detectCloudflareLogin(clean), undefined);
  equal(detectCloudflareLogin(''), undefined);
});

test('the runner blanks every Cloudflare variable over the caller and keeps other options', async () => {
  const seen: { args: string[]; options?: GhNibfinOptions }[] = [];
  const ctx = {
    ghNibfin: async (args: string[], options?: GhNibfinOptions): Promise<ExecResult> => {
      seen.push({ args, options });
      return { code: 0, stdout: '{"ok":true}', stderr: 'Visit https://dash.cloudflare.com/oauth2/auth now' } as ExecResult;
    },
  };
  const out = await ghNibfinWithoutCloudflare(ctx, ['status', '--json'], {
    input: 'y\n',
    limitWaited: true,
    env: { CLOUDFLARE_API_TOKEN: 'caller-token', cloudflare_account_id: 'acct', KEEP: '1' },
  });
  const opts = seen[0]?.options;
  deepEqual(seen[0]?.args, ['status', '--json']);
  equal(opts?.input, 'y\n');
  equal(opts?.limitWaited, true);
  deepEqual(opts?.env, { KEEP: '1', ...Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, ''])) });
  deepEqual(out.cloudflareLogin, { line: 'Visit https://dash.cloudflare.com/oauth2/auth now' });
  equal(out.result.code, 0);
});

test('the runner adds back only an explicit token and does not pass the option on', async () => {
  const seen: (GhNibfinOptions | undefined)[] = [];
  const ctx = {
    ghNibfin: async (_args: string[], options?: GhNibfinOptions): Promise<ExecResult> => {
      seen.push(options);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  await ghNibfinWithoutCloudflare(ctx, ['setup', '--yes'], {
    cloudflareToken: 'explicit-token',
    input: 'y\n',
    env: { cloudflare_api_token: 'caller-token', CLOUDFLARE_ACCOUNT_ID: 'acct', KEEP: '1' },
  });
  const blanks = Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, '']));
  deepEqual(seen, [{ input: 'y\n', env: { KEEP: '1', ...blanks, CLOUDFLARE_API_TOKEN: 'explicit-token' } }]);
});

test("isOwnWorkerUrl takes only the Worker of the asked set: without a profile or with the profile's suffix", () => {
  const plain = 'https://nibfin-4242.acct.workers.dev';
  const test = 'https://nibfin-4242-e2e.acct.workers.dev';
  deepEqual([isOwnWorkerUrl(plain, 4242), isOwnWorkerUrl(plain, 4242, ''), isOwnWorkerUrl(plain, 4242, 'e2e')], [true, true, false]);
  deepEqual([isOwnWorkerUrl(test, 4242, 'e2e'), isOwnWorkerUrl(test, 4242), isOwnWorkerUrl(test, 4243, 'e2e')], [true, false, false]);
});
