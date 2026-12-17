import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseIni,
  parseUnitFiles,
  readLinuxHostState,
  userEnabledUnits,
  userRuntimeDir,
} from '../../src/host/hoststate.ts';
import type { HostRun } from '../../src/host/hoststate.ts';
import { Check, precondition, redact, tail } from '../../scenarios/lib/check.ts';
import { leafCommands, parseHelp, parseRemaining } from '../../scenarios/lib/gh.ts';
import { judgeCommandImage, mainDigest, readMain, requireCurrentImage } from '../../scenarios/lib/image.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { schemaHasField, schemaValidator } from '../../scenarios/lib/schema.ts';
import { waitFor } from '../../scenarios/lib/wait.ts';
import { deferredRunning } from '../../src/host/exec.ts';
import {
  guideTail,
  GUIDE_LINE,
  loginGuide,
  loginRefusal,
  PASTE_PROMPT,
  providerSlots,
  SUCCESS_LINE,
  volumeContainers,
  volumeExists,
  waitForOutput,
} from '../../scenarios/management/login-guide.ts';
import {
  describeLogin,
  isCliLogin,
  loginMiss,
  loginVerdict,
  parseIds,
  pickLogin,
  projectLogin,
  shapeMiss,
} from '../../scenarios/management/login-container.ts';
import type { LoginContainer } from '../../scenarios/management/login-container.ts';
import { LABEL_REPO } from '../../scenarios/lib/containers.ts';
import { readBackProblems, startProblem, windowProblem } from '../../scenarios/management/login-command.ts';
import { claudeLoggedIn, providerLogin } from '../../scenarios/dashboard/support.ts';

const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);

const HELP = `Add Runners

Usage:
  gh nibfin runner add <claude> [flags]

Flags:
      --count int     number of Runners (default 2)
  -h, --help          help for add
  -R, --repo string   repository (default "o/r")
      --yes           skip the confirmation
      --slots int     slots (default 1 on a new host)

Global Flags:
      --verbose   more output
`;

test('help parsing: subcommands without cobra builtins, flags with defaults, without help', () => {
  deepEqual(parseHelp(HELP), {
    commands: [],
    flags: [
      { name: 'count', default: '2', line: '--count int     number of Runners (default 2)' },
      { name: 'repo', default: 'o/r', line: '-R, --repo string   repository (default "o/r")' },
      { name: 'yes', line: '--yes           skip the confirmation' },
      { name: 'slots', default: '1 on a new host', line: '--slots int     slots (default 1 on a new host)' },
      { name: 'verbose', line: '--verbose   more output' },
    ],
  });
  const root =
    'Usage:\n  gh nibfin [command]\n\nAvailable Commands:\n  completion  Generate\n  help        Help\n  runner      Runners\n  status      Status\n\nFlags:\n  -h, --help   help\n';
  deepEqual(parseHelp(root), { commands: ['runner', 'status'], flags: [] });
  const tree = new Map([
    ['', root],
    ['runner', 'Available Commands:\n  add  Add\n'],
    ['runner add', HELP],
    ['status', 'Flags:\n      --json   json\n'],
  ]);
  deepEqual(leafCommands(tree), ['runner add', 'status']);
});

test('the remaining read-back line: present, absent, malformed', () => {
  deepEqual(parseRemaining('plan\nremaining: map[claude:0 scripted:1]\r\n'), { counts: { claude: 0, scripted: 1 } });
  deepEqual(parseRemaining('  remaining: map[]'), { counts: {} });
  const error = (out: string) => (parseRemaining(out) as { error: string }).error;
  equal(error('removed [confirmed]\n'), 'no remaining: line in the output "removed [confirmed]"');
  equal(error('remaining: map[claude:1]\nremaining: map[claude:0]\n'), '2 remaining: lines: "remaining: map[claude:1]", "remaining: map[claude:0]"');
  for (const line of ['remaining: 1', 'remaining: map[claude:x]', 'remaining: map[claude:-1]', 'remaining: map[claude:1 claude:2]', 'remaining: map[claude:1'])
    equal(error(`${line}\n`), `the malformed line "${line}"`);
});

test('Check collects every problem with its rule and hides secrets', async () => {
  const c = new Check();
  equal(c.that(true, 'R1.1', 'never'), true);
  equal(c.that(false, 'R5.1', 'first'), false);
  await c.part('R5.2', async () => {
    throw new Error('at http://127.0.0.1:1/#proof=abc123 with ghp_' + 'a'.repeat(30));
  });
  deepEqual(c.outcome('ok'), {
    status: 'failed',
    reason: 'R5.1: first; R5.2: at http://127.0.0.1:1/#proof=<hidden> with <token>',
  });
  deepEqual(new Check().outcome('all good'), { status: 'passed', reason: 'all good' });
  equal(redact('github_pat_' + 'b'.repeat(30)), '<token>');
  equal(tail({ stdout: 'x'.repeat(1000), stderr: '' }, 10), '…' + 'x'.repeat(10));
  // A token across the cut leaves no part behind.
  equal(tail({ stdout: `ghp_${'A'.repeat(36)} end`, stderr: '' }, 20), '<token> end');
  match(precondition('a moved').reason, /^precondition not reached: a moved$/);
});

test('waitFor returns once the condition holds and fails at the deadline with the last value', async () => {
  let t = 0;
  const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
  let n = 0;
  equal(
    await waitFor(
      async () => ++n,
      (v) => v === 3,
      { what: 'three', deadlineMs: 60_000, intervalMs: 1000, ...clock },
    ),
    3,
  );
  equal(t, 2000);
  t = 0;
  await rejects(
    waitFor(
      async () => 'busy',
      () => false,
      { what: 'idle', deadlineMs: 5000, intervalMs: 2000, ...clock },
    ),
    /timed out after 5 s waiting for idle; last seen: busy/,
  );
  t = 0;
  await rejects(
    waitFor(
      async () => {
        throw new Error('404');
      },
      () => true,
      { what: 'x', deadlineMs: 1000, ...clock },
    ),
    /last seen: error: 404/,
  );
});

function ghcr(digest: string | null, seen: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    seen.push(`${init?.method ?? 'GET'} ${url} ${new Headers(init?.headers).get('authorization') ?? ''}`);
    if (url.startsWith('https://ghcr.io/token')) return new Response(JSON.stringify({ token: 'anon' }));
    return new Response(null, {
      status: digest ? 200 : 404,
      headers: digest ? { 'docker-content-digest': digest } : {},
    });
  };
}

test('the GHCR :main digest is read anonymously; a moved :main is a precondition failure naming both digests', async () => {
  const seen: string[] = [];
  equal(await mainDigest(ghcr(D1, seen)), D1);
  deepEqual(seen, [
    'GET https://ghcr.io/token?scope=repository:taco3064/nibfin:pull ',
    'HEAD https://ghcr.io/v2/taco3064/nibfin/manifests/main Bearer anon',
  ]);
  equal(await requireCurrentImage(D1, ghcr(D1)), undefined);
  deepEqual(await requireCurrentImage(D1, ghcr(D2)), {
    status: 'failed',
    reason: `precondition not reached: GHCR :main is ${D2}, runner add took ${D1}; a newer main image appeared after it`,
  });
  await rejects(mainDigest(ghcr(null)), /returned 404/);
});

test('readMain gives the :main digest or the read error and never rejects', async () => {
  deepEqual(await readMain(ghcr(D1)), { digest: D1 });
  deepEqual(await readMain(ghcr(null)), { error: 'GHCR HEAD taco3064/nibfin:main returned 404' });
  deepEqual(await readMain(async () => new Response(null, { status: 503 })), {
    error: 'GHCR token request returned 503',
  });
  deepEqual(
    await readMain(async () => {
      throw new Error('getaddrinfo ENOTFOUND ghcr.io');
    }),
    { error: 'getaddrinfo ENOTFOUND ghcr.io' },
  );
});

test('judgeCommandImage: equal readings decide; moved, missing or failed readings are a precondition', () => {
  const same = (d: string) => ({ before: { digest: d }, after: { digest: d } });
  deepEqual(judgeCommandImage('setup --yes', D1, same(D1)), { holds: true });
  deepEqual(judgeCommandImage('setup --yes', D1, same(D2)), {
    mismatch: `setup --yes took ${D1}, but GHCR :main was ${D2} right before and right after it`,
  });
  const reason = (around: unknown) => {
    const j = judgeCommandImage('setup --yes', D1, around);
    if (!('precondition' in j)) throw new Error(`expected a precondition, got ${JSON.stringify(j)}`);
    equal(j.precondition.status, 'failed');
    return j.precondition.reason;
  };
  match(
    reason({ before: { digest: D2 }, after: { digest: D1 } }),
    new RegExp(`^precondition not reached: GHCR :main moved while setup --yes ran: ${D2} right before, ${D1} right after; setup --yes took ${D1};`),
  );
  for (const around of [undefined, null, 'x', {}, { after: { digest: D1 } }, { before: { digest: 7 }, after: { digest: D1 } }])
    match(reason(around), /^precondition not reached: no GHCR :main reading was recorded right before setup --yes;/);
  match(reason({ before: { digest: D1 } }), /no GHCR :main reading was recorded right after setup --yes;/);
  match(
    reason({ before: { error: 'GHCR token request returned 503' }, after: { digest: D1 } }),
    /^precondition not reached: reading GHCR :main right before setup --yes failed: GHCR token request returned 503; setup --yes took/,
  );
  match(
    reason({ before: { digest: D1 }, after: { error: 'GHCR HEAD taco3064/nibfin:main returned 500' } }),
    /right after setup --yes failed: GHCR HEAD taco3064\/nibfin:main returned 500;/,
  );
});

test('the schema validator is strict: an unknown keyword fails to compile, a mismatch names the path', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    oneOf: [{ $ref: '#/$defs/V' }],
    $defs: {
      V: {
        type: 'object',
        properties: { a: { type: ['string', 'null'] } },
        required: ['a'],
        additionalProperties: false,
      },
    },
  };
  const v = schemaValidator(schema);
  deepEqual(v({ a: null }), []);
  equal(v({ a: 1 }).length > 0, true);
  match(v({}).join(' '), /must have required property 'a'/);
  throws(() => schemaValidator({ type: 'object', fancyKeyword: true }), /unknown keyword/);
});

test('schemaHasField follows local $defs references and each oneOf branch', () => {
  const schema = {
    oneOf: [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }],
    $defs: {
      A: { type: 'object', properties: { repos: { type: 'array' } } },
      B: { type: 'object', properties: { image: { $ref: '#/$defs/Img' }, ext: { $ref: 'other.json#/x' } } },
      Img: { type: 'object', properties: { ref: { type: 'string' }, latest: { type: 'boolean' } } },
    },
  };
  equal(schemaHasField(schema, ['repos']), true);
  equal(schemaHasField(schema, ['image']), true);
  equal(schemaHasField(schema, ['image', 'latest']), true);
  equal(schemaHasField(schema, ['image', 'set']), false);
  equal(schemaHasField(schema, ['workflows']), false);
  equal(schemaHasField(schema, ['ext']), true);
  equal(schemaHasField(schema, ['ext', 'x']), false);
  equal(schemaHasField({ properties: { a: { properties: { b: {} } } } }, ['a', 'b']), true);
  equal(schemaHasField(null, ['a']), false);
});

test('host state parsing: unit files and .wslconfig', () => {
  deepEqual(parseUnitFiles('a.service enabled enabled\nb.timer static -\n\n2 unit files listed.\n'), [
    { name: 'a.service', state: 'enabled' },
    { name: 'b.timer', state: 'static' },
  ]);
  deepEqual(parseIni('[WSL2]\r\nmemory = 8GB\r\n# c\r\n[experimental]\nx=1\n'), {
    wsl2: { memory: '8GB' },
    experimental: { x: '1' },
  });
  deepEqual(parseIni(null), {});
});

test('host state: the user manager runtime directory defaults to /run/user/<uid>', () => {
  equal(userRuntimeDir({ XDG_RUNTIME_DIR: '/x' }, 1000), '/x');
  equal(userRuntimeDir({}, 1001), '/run/user/1001');
});

test('host state before runner add: without a user manager the units come from the unit files, and no linger reads no', async () => {
  const seen: { argv: string[]; env?: Record<string, string> }[] = [];
  const run: HostRun = async (argv, env) => {
    seen.push({ argv, env });
    if (argv[0] === 'systemctl' && argv[1] === '--global')
      return {
        code: 0,
        stdout: 'gpg-agent.socket enabled enabled\nmine.service disabled enabled\nx.timer static -\n',
        stderr: '',
      };
    if (argv[0] === 'systemctl') return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' };
    return { code: 1, stdout: '', stderr: 'Failed to get user: User runner is not logged in or lingering.' };
  };
  const state = await readLinuxHostState(run, {
    env: { PATH: '/usr/bin:/bin::/usr/bin' },
    uid: 1001,
    user: 'runner',
    exists: () => false,
    systemFiles: () => ['a.service'],
    userEnabled: () => ['mine.service', 'own.timer'],
    now: () => 1234,
  });
  deepEqual(state, {
    platform: 'linux',
    units: [
      { name: 'gpg-agent.socket', state: 'enabled' },
      { name: 'mine.service', state: 'enabled' },
      { name: 'x.timer', state: 'static' },
      { name: 'own.timer', state: 'enabled' },
    ],
    linger: 'no',
    systemFiles: ['a.service'],
    readAt: 1234,
    pathDirs: ['/usr/bin', '/bin'],
  });
  deepEqual(
    seen.map((s) => [s.argv.slice(0, 3).join(' '), s.env]),
    [
      ['systemctl --user list-unit-files', { XDG_RUNTIME_DIR: '/run/user/1001' }],
      ['systemctl --global list-unit-files', undefined],
      ['loginctl show-user runner', { XDG_RUNTIME_DIR: '/run/user/1001' }],
    ],
  );

  const noGlobal: HostRun = async (argv) =>
    argv[0] === 'systemctl'
      ? { code: 1, stdout: '', stderr: argv[1] === '--global' ? 'unreadable' : 'no bus' }
      : { code: 0, stdout: 'no\n', stderr: '' };
  await rejects(
    readLinuxHostState(noGlobal, {
      env: {},
      uid: 1001,
      user: 'runner',
      exists: () => false,
      systemFiles: () => [],
      userEnabled: () => [],
    }),
    /systemctl --global list-unit-files exited 1: unreadable/,
  );
});

test("host state: the user's own enabled units are the entries of its .wants and .requires directories", () => {
  const work = join(import.meta.dirname, '..', '..', '.e2e-work');
  mkdirSync(work, { recursive: true });
  const home = mkdtempSync(join(work, 'test-units-'));
  try {
    deepEqual(userEnabledUnits({}, home), []);
    const dir = join(home, '.config', 'systemd', 'user');
    for (const d of ['default.target.wants', 'sockets.target.requires', 'other.d'])
      mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'default.target.wants', 'b.service'), '');
    writeFileSync(join(dir, 'sockets.target.requires', 'a.socket'), '');
    writeFileSync(join(dir, 'other.d', 'override.conf'), '');
    writeFileSync(join(dir, 'b.service'), '');
    deepEqual(userEnabledUnits({}, home), ['a.socket', 'b.service']);
    deepEqual(userEnabledUnits({ XDG_CONFIG_HOME: join(home, 'none') }, home), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('host state: a running user manager and a lingering user are read, and their failures still throw', async () => {
  const ok: HostRun = async (argv) =>
    argv[0] === 'systemctl'
      ? { code: 0, stdout: 'a.service enabled enabled\n', stderr: '' }
      : { code: 0, stdout: 'yes\n', stderr: '' };
  const opts = { env: { XDG_RUNTIME_DIR: '/r' }, uid: 1001, user: 'runner', systemFiles: () => [], now: () => 5 };
  deepEqual(await readLinuxHostState(ok, { ...opts, exists: () => true }), {
    platform: 'linux',
    units: [{ name: 'a.service', state: 'enabled' }],
    linger: 'yes',
    systemFiles: [],
    readAt: 5,
    pathDirs: [],
  });

  const unitsFail: HostRun = async (argv) =>
    argv[0] === 'systemctl' ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: 'no\n', stderr: '' };
  await rejects(
    readLinuxHostState(unitsFail, { ...opts, exists: (p) => p === '/r/bus' }),
    /systemctl --user list-unit-files exited 1: boom/,
  );

  const lingerFail: HostRun = async (argv) =>
    argv[0] === 'systemctl' ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'bad' };
  await rejects(
    readLinuxHostState(lingerFail, { ...opts, exists: (p) => p === '/var/lib/systemd/linger/runner' }),
    /loginctl show-user runner exited 1: bad/,
  );
});

test('waitFor ends with the abort reason once its signal aborts', async () => {
  const c = new AbortController();
  let reads = 0;
  await rejects(
    waitFor(
      async () => (++reads === 2 && c.abort(new Error('harness budget of 190 min ran out')), 'busy'),
      () => false,
      { what: 'idle', deadlineMs: 60_000, intervalMs: 10, signal: c.signal },
    ),
    /harness budget of 190 min ran out/,
  );
  equal(reads, 2);
});

// ---- login guide output (Proposal R5.30, R5.34) -------------------------------------------

const CGROUP =
  'WARNING: cgroup v2 delegation is missing; see https://rootlesscontaine.rs/getting-started/common/cgroup2/ for how to enable it.';

test('loginGuide: the open and enter code step lines, across CRLF, interleaved stdout and ANSI colour', () => {
  const out = `Preview:\r\n  linger: ok\r\n\x1b[1mopen https://auth.example.com/device\x1b[0m\r\nwaiting for login…\r\n\x1b[33menter code ABCD-12345\x1b[0m\r\n`;
  const g = loginGuide(out);
  equal(g.url, 'https://auth.example.com/device');
  equal(g.code, 'ABCD-12345');
  deepEqual(g.secrets, ['https://auth.example.com/device', 'ABCD-12345']);
  equal(loginGuide('a\ropen https://x.example/a\rb').url, 'https://x.example/a');
});

test('loginGuide: an advisory URL is no guide, but stays a secret', () => {
  const g = loginGuide(`${CGROUP}\n`);
  equal(g.url, undefined);
  equal(GUIDE_LINE.test(CGROUP), false);
  deepEqual(g.secrets, ['https://rootlesscontaine.rs/getting-started/common/cgroup2/']);
});

test('loginGuide: open mid-sentence does not count; GitHub URLs are not secrets', () => {
  const g = loginGuide(
    'please open https://example.com/login in a browser\nsee https://github.com/o/r and https://api.github.com/x and https://objects.githubusercontent.com/y\n',
  );
  equal(g.url, undefined);
  equal(GUIDE_LINE.test('please open https://example.com/login in a browser'), false);
  deepEqual(g.secrets, ['https://example.com/login']);
});

test('loginGuide: an enter code line or a code-shaped token alone is a secret, not a guide', () => {
  const a = loginGuide('enter code WXYZ-9876\n');
  equal(a.url, undefined);
  equal(a.code, 'WXYZ-9876');
  deepEqual(a.secrets, ['WXYZ-9876']);
  const b = loginGuide('Your one-time code: QRST-5678 (expires in 15 minutes)\n');
  equal(b.url, undefined);
  equal(b.code, undefined);
  deepEqual(b.secrets, ['QRST-5678']);
});

test('guideTail hides every login value before cutting, and strips ANSI', () => {
  const out =
    `x`.repeat(50) + `\n\x1b[1mopen https://auth.example/device?user_code=ABCD-EFGH\x1b[0m\nenter code ABCD-EFGH\n`;
  const t = guideTail(out, 40);
  equal(t.includes('auth.example'), false);
  equal(t.includes('ABCD'), false);
  equal(t.includes('\x1b'), false);
  match(t, /^…/);
  match(guideTail(out), /open <redacted>/);
  equal(guideTail(`${CGROUP}`).includes('rootlesscontaine'), false);
});

test('SUCCESS_LINE matches a finished login, not "not logged in"', () => {
  equal(SUCCESS_LINE.test('Successfully logged in'), true);
  equal(SUCCESS_LINE.test('login complete'), true);
  equal(SUCCESS_LINE.test('claude: not logged in'), false);
});

/** A child whose output and exit the test drives. */
function drivenChild() {
  let out = '';
  let exited = false;
  const waiters = new Set<() => void>();
  return {
    write: (s: string) => void (out += s),
    exit() {
      exited = true;
      for (const w of waiters) w();
    },
    output: () => out,
    // Like a real child: a pattern already in the output resolves at once.
    waitFor: (p: RegExp, ms: number) =>
      new Promise<RegExpExecArray>((resolve, reject) => {
        const m = new RegExp(p.source, p.flags.replace('g', '')).exec(out);
        if (m) return resolve(m);
        if (exited) return reject(new Error('exited'));
        const t = setTimeout(() => reject(new Error('timeout')), ms);
        waiters.add(() => (clearTimeout(t), reject(new Error('exited'))));
      }),
  };
}

test('waitForOutput: found when the step line streams in, exited when the child ends first, timeout otherwise', async () => {
  const find = (o: string) => loginGuide(o).url;
  const a = drivenChild();
  setTimeout(() => a.write(`${CGROUP}\n`), 5);
  setTimeout(() => a.write('open https://auth.example/d\n'), 20);
  deepEqual(await waitForOutput(a, find, 2000, { pollMs: 5 }), { end: 'found', value: 'https://auth.example/d' });
  a.exit();

  const b = drivenChild();
  b.write(`${CGROUP}\n`);
  setTimeout(() => b.exit(), 10);
  deepEqual(await waitForOutput(b, find, 2000, { pollMs: 5 }), { end: 'exited' });

  const c = drivenChild();
  setTimeout(() => (c.write('open https://auth.example/late\n'), c.exit()), 10);
  deepEqual(await waitForOutput(c, find, 2000, { pollMs: 50 }), { end: 'found', value: 'https://auth.example/late' });

  const d = drivenChild();
  deepEqual(await waitForOutput(d, find, 30, { pollMs: 5 }), { end: 'timeout' });
  d.exit();

  const e = drivenChild();
  const ac = new AbortController();
  ac.abort();
  deepEqual(await waitForOutput(e, find, 2000, { pollMs: 5, signal: ac.signal }), { end: 'aborted' });
  e.exit();
});

test("waitForOutput: the deadline counts from the child's real start, not from a rate-limit wait before it", async () => {
  const find = (o: string) => loginGuide(o).url;
  // The start waits 80 ms (as for a rate-limit reset), longer than the 40 ms deadline; the
  // child then prints the step line after 10 ms of its own.
  const late = drivenChild();
  const child = deferredRunning(new Promise((r) => setTimeout(r, 80)), () => {
    setTimeout(() => late.write('open https://auth.example/after-wait\n'), 10);
    return { ...late, stop: async () => ({ code: 0, stdout: '', stderr: '' }) };
  });
  deepEqual(await waitForOutput(child, find, 40, { pollMs: 5 }), { end: 'found', value: 'https://auth.example/after-wait' });
  late.exit();

  // Stopped before it started: it never prints, so it ends as exited, not as a timeout.
  const never = deferredRunning(new Promise((r) => setTimeout(r, 20)), () => {
    throw new Error('must not start');
  });
  await never.stop();
  deepEqual(await waitForOutput(never, find, 2000, { pollMs: 5 }), { end: 'exited' });

  // An abort during the wait before the start ends the wait at once.
  const ac = new AbortController();
  const slow = deferredRunning(new Promise((r) => setTimeout(r, 2000)), () => {
    throw new Error('must not start');
  });
  setTimeout(() => ac.abort(), 10);
  deepEqual(await waitForOutput(slow, find, 50, { pollMs: 5, signal: ac.signal }), { end: 'aborted' });
  await slow.stop();
});

test("providerSlots sums one provider's nibfin-host slots; untrusted slots are undefined", () => {
  const status = (host: unknown) =>
    parseHostStatus(JSON.stringify({ host: { nibfinHost: host }, nibfin: { path: '/p', host: 'present' } }));
  const base = { installed: true, service: 'active', slots: [], jobs: [] };
  const claude = status({ ...base, slots: [{ provider: 'claude', total: 2, busy: 0 }] });
  equal(providerSlots(claude, 'claude'), 2);
  equal(providerSlots(claude, 'other'), 0);
  const zero = status({ ...base, slots: [{ provider: 'other', total: 0, busy: 0 }] });
  equal(providerSlots(zero, 'other'), 0);
  const several = status({
    ...base,
    slots: [
      { provider: 'claude', total: 1, busy: 0 },
      { provider: 'claude', total: 2, busy: 1 },
    ],
  });
  equal(providerSlots(several, 'claude'), 3);
  equal(providerSlots(status(undefined), 'claude'), undefined);
  equal(providerSlots(status({ ...base, installed: false }), 'claude'), undefined);
  equal(providerSlots(status({ ...base, installed: null }), 'claude'), undefined);
  equal(providerSlots(status({ ...base, error: { code: 'x', message: 'y' } }), 'claude'), undefined);
});

test('providerLogin: true, false and undefined; claudeLoggedIn keeps its results', () => {
  const s = {
    providers: [
      { provider: 'claude', loggedIn: true },
      { provider: 'other', loggedIn: false, error: 'x' },
    ],
  };
  equal(providerLogin(s, 'claude'), true);
  equal(providerLogin(s, 'other'), false);
  equal(providerLogin({ providers: [{ provider: 'claude', loggedIn: true }] }, 'other'), undefined);
  equal(providerLogin({ logins: { other: { loggedIn: 'not logged in' } } }, 'other'), false);
  equal(providerLogin({ logins: { other: { signedIn: 'yes' } } }, 'other'), true);
  equal(claudeLoggedIn(s), true);
  equal(claudeLoggedIn({ providers: [{ provider: 'claude', loggedIn: false }] }), false);
  equal(claudeLoggedIn({ claude: { login: 'logged-in' } }), true);
  equal(claudeLoggedIn({ providers: [{ provider: 'other', loggedIn: true }] }), false);
  equal(claudeLoggedIn({}), false);
});

// ---- login-command (Proposal R5.34) ----------------------------------------------

test('loginGuide: a Claude re-login guide, with the paste prompt left without a newline', () => {
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=abc-123&state=xyz789';
  const out = `Preview:\n  login claude: logs in again when already logged in\n\x1b[1mopen ${url}\x1b[0m\npaste the code shown in your browser: `;
  const g = loginGuide(out);
  equal(g.url, url);
  equal(g.secrets.includes(url), true);
  equal(PASTE_PROMPT.test(out), true);
  equal(guideTail(out).includes('claude.ai/oauth'), false);
});

test('loginRefusal: the no_stations refusal for the named provider, with a non-zero exit and no guide', () => {
  const refusal = 'no_stations: no claude jobs for me on gate-host; add a station first: gh nibfin station add claude\n';
  deepEqual(loginRefusal(1, refusal, 'claude'), { refused: true, guide: false, code: true });
  deepEqual(loginRefusal(0, refusal, 'claude'), { refused: false, guide: false, code: true });
  deepEqual(loginRefusal(1, 'podman_failed: podman run exited 125: image not known\n', 'claude'), {
    refused: false,
    guide: false,
    code: false,
  });
  deepEqual(loginRefusal(1, `${refusal}open https://auth.example.com/device\n`, 'claude'), {
    refused: false,
    guide: true,
    code: true,
  });
  deepEqual(loginRefusal(1, `${refusal}paste the code shown in your browser: `, 'claude'), {
    refused: false,
    guide: true,
    code: true,
  });
  deepEqual(loginRefusal(1, '\x1b[31mno_stations: no claude jobs on h;\x1b[0m\r\n', 'claude'), {
    refused: true,
    guide: false,
    code: true,
  });
  // Named by the command alone: refused, but without the error code.
  deepEqual(loginRefusal(1, 'see: gh nibfin station add claude\r\n', 'claude'), { refused: true, guide: false, code: false });
  // The earlier runner wording names neither the code nor the station command.
  deepEqual(
    loginRefusal(1, 'no_runners: no claude runners on gate-host; add runners first: gh nibfin runner add claude\n', 'claude'),
    { refused: false, guide: false, code: false },
  );
  // The provider argument counts: a refusal for another provider is no claude refusal.
  deepEqual(
    loginRefusal(1, 'no_stations: no other jobs on h; add a station first: gh nibfin station add other\n', 'claude'),
    { refused: false, guide: false, code: true },
  );
  // "claudex" is another word.
  deepEqual(loginRefusal(1, 'no_stations: no claudex jobs\n', 'claude'), { refused: false, guide: false, code: true });
});

test('volumeExists and volumeContainers read podman through exec', async () => {
  const calls: string[][] = [];
  const ctx = (code: number, stdout = '') =>
    ({
      exec: async (argv: string[]) => (calls.push(argv), { code, stdout, stderr: code === 125 ? 'boom' : '' }),
    }) as unknown as Parameters<typeof volumeExists>[0];
  equal(await volumeExists(ctx(0), 'v1'), true);
  equal(await volumeExists(ctx(1), 'v1'), false);
  await rejects(volumeExists(ctx(125), 'v1'), /podman volume exists v1 exited 125: boom/);
  deepEqual(calls[0], ['podman', 'volume', 'exists', 'v1']);
  deepEqual(await volumeContainers(ctx(0, 'aaa\n bbb \n\n'), 'v2'), ['aaa', 'bbb']);
  deepEqual(calls.at(-1), ['podman', 'ps', '-a', '--filter', 'volume=v2', '--format', '{{.ID}}']);
  await rejects(volumeContainers(ctx(125), 'v2'), /podman ps -a --filter volume=v2 exited 125/);
});

// ---- login-command: the login container (Proposal R6.11) -------------------------

const JOB_IMAGE = 'a'.repeat(64);
const OTHER_IMAGE = 'b'.repeat(64);

/** A `podman container inspect` document shaped like gh-nibfin's Claude login container. */
function inspectDoc(
  over: {
    id?: string;
    image?: string;
    digest?: string;
    entrypoint?: unknown;
    cmd?: unknown;
    tty?: boolean;
    stdin?: boolean;
    running?: boolean;
    labels?: Record<string, string>;
  } = {},
) {
  return [
    {
      Id: over.id ?? '1234567890ab' + 'c'.repeat(52),
      Image: over.image ?? JOB_IMAGE,
      ImageName: 'ghcr.io/taco3064/nibfin:main',
      ImageDigest: over.digest ?? D1,
      Config: {
        Entrypoint: 'entrypoint' in over ? over.entrypoint : ['/usr/bin/tini', '--'],
        Cmd: 'cmd' in over ? over.cmd : ['claude', 'auth', 'login'],
        Tty: over.tty ?? false,
        OpenStdin: over.stdin ?? true,
        Env: ['PATH=/usr/bin', 'OPENAI_API_KEY=sk-secret-value', 'NIBFIN_GITHUB_TOKEN=ghp_secretsecretsecretsecret'],
        Labels: over.labels ?? { 'org.opencontainers.image.source': 'x' },
      },
      State: { Running: over.running ?? true },
      HostConfig: { Memory: 0 },
    },
  ];
}

const login = (over: Parameters<typeof inspectDoc>[0] = {}): LoginContainer =>
  projectLogin(inspectDoc(over)) as LoginContainer;

test('projectLogin keeps only the allowlisted fields; Entrypoint as an array or a string; Env never appears', () => {
  const c = login();
  deepEqual(c, {
    id: '1234567890ab' + 'c'.repeat(52),
    imageName: 'ghcr.io/taco3064/nibfin:main',
    imageId: JOB_IMAGE,
    imageDigest: D1,
    argv: ['/usr/bin/tini', '--', 'claude', 'auth', 'login'],
    tty: false,
    openStdin: true,
    running: true,
    job: false,
  });
  equal(JSON.stringify(c).includes('secret'), false);
  deepEqual(login({ entrypoint: '/entry.sh', cmd: ['claude', 'auth', 'login'] }).argv, ['/entry.sh', 'claude', 'auth', 'login']);
  deepEqual(login({ entrypoint: null, cmd: null }).argv, []);
  equal(login({ labels: { [LABEL_REPO]: 'o/r' } }).job, true);
  deepEqual(projectLogin({ Config: null }), {
    id: '',
    imageName: '',
    imageId: '',
    imageDigest: '',
    argv: [],
    tty: false,
    openStdin: false,
    running: false,
    job: false,
  });
  equal(projectLogin([]), undefined);
  equal(projectLogin(null), undefined);
});

test('isCliLogin: claude auth login with its documented flags only', () => {
  equal(isCliLogin(['claude', 'auth', 'login']), true);
  equal(isCliLogin(['claude', 'auth', 'login', '--sso']), true);
  equal(isCliLogin(['claude', 'auth', 'login', '--console', '--email', 'a@example.com']), true);
  equal(isCliLogin(['/usr/bin/tini', '--', 'claude', 'auth', 'login']), true);
  equal(isCliLogin(['/usr/local/bin/claude', 'auth', 'login']), true);
  equal(isCliLogin(['claude', 'auth', 'status']), false);
  equal(isCliLogin(['claude', 'auth', 'logout']), false);
  equal(isCliLogin(['claude', 'auth', 'login', '--email']), false);
  equal(isCliLogin(['claude', 'auth', 'login', '--unknown']), false);
  equal(isCliLogin(['claude', 'auth', 'login', 'extra']), false);
  equal(isCliLogin(['claude', 'login']), false);
  equal(isCliLogin(['claude', 'exec', 'auth', 'login']), false);
  equal(isCliLogin(['nibfin-login', 'claude']), false);
  equal(isCliLogin(['myclaude', 'auth', 'login']), false);
  equal(isCliLogin([]), false);
});

test('pickLogin matches only a non-Job, running, interactive claude login from the Jobs image id', () => {
  const ok = login({ id: 'f'.repeat(64) });
  deepEqual(pickLogin([ok], JOB_IMAGE), { match: ok, problems: [] });
  equal(pickLogin([login({ tty: true, stdin: false })], `sha256:${JOB_IMAGE}`).match?.tty, true);
  deepEqual(pickLogin([], JOB_IMAGE), { problems: [] });

  const other = login({ id: '1'.repeat(64), image: OTHER_IMAGE });
  const flat = login({ id: '2'.repeat(64), stdin: false, tty: false, cmd: ['claude', 'auth', 'login'] });
  const status = login({ id: '3'.repeat(64), stdin: false, cmd: ['claude', 'auth', 'status'] });
  const job = login({ id: '4'.repeat(64), labels: { [LABEL_REPO]: 'o/r' } });
  const stopped = login({ id: '5'.repeat(64), running: false });
  const r = pickLogin([other, flat, status, job, stopped], JOB_IMAGE);
  equal(r.match, undefined);
  equal(r.problems.length, 5);
  match(
    r.problems[0] ?? '',
    /^container 111111111111 image ghcr\.io\/taco3064\/nibfin:main \(sha256:1+, id bbbbbbbbbbbb\) command "\/usr\/bin\/tini -- claude auth login" Tty=false OpenStdin=true: image id differs from the Jobs' image id aaaaaaaaaaaa$/,
  );
  match(
    r.problems[1] ?? '',
    /^container 222222222222 .* command "\/usr\/bin\/tini -- claude auth login" Tty=false OpenStdin=false: not interactive$/,
  );
  match(
    r.problems[2] ?? '',
    /^container 333333333333 .*"\/usr\/bin\/tini -- claude auth status" Tty=false OpenStdin=false: not interactive, not the CLI's own login/,
  );
  match(r.problems[3] ?? '', /^container 444444444444 .*: carries the Job label io\.github\.taco3064\.nibfin\.repo$/);
  match(r.problems[4] ?? '', /: not running$/);
  // A later match still wins; earlier misses stay as evidence.
  const later = pickLogin([status, ok], JOB_IMAGE);
  equal(later.match, ok);
  equal(later.problems.length, 1);
  match(
    describeLogin(projectLogin({}) as LoginContainer),
    /^container \(none\) image \(none\) \(no digest, id \(none\)\) command "" Tty=false OpenStdin=false$/,
  );
});

test('shapeMiss holds the misses of loginMiss except the image id', () => {
  const status = login({ stdin: false, cmd: ['claude', 'auth', 'status'], image: OTHER_IMAGE });
  equal(shapeMiss(login({ image: OTHER_IMAGE })), undefined);
  equal(shapeMiss(status), "not interactive, not the CLI's own login (claude auth login)");
  equal(loginMiss(status, JOB_IMAGE), `${shapeMiss(status)}, image id differs from the Jobs' image id aaaaaaaaaaaa`);
  equal(loginMiss(login(), JOB_IMAGE), undefined);
});

test("loginVerdict: a login-shaped candidate from any image other than the Jobs', even a moved :main, is an R6.11 failure; the observation always stays", async () => {
  const CUR_IMAGE = 'd'.repeat(64);
  const D3 = 'sha256:' + '3'.repeat(64);
  const ref = `ghcr.io/taco3064/nibfin@${D1}`;
  const base = { ref, jobImageId: JOB_IMAGE, hostDigest: D1, volume: 'nibfin-home-claude', waitText: 'within 60 s' };
  const r611 =
    /^R6\.11: expected an interactive container from the Jobs' image ghcr\.io\/taco3064\/nibfin@sha256:1+ running the CLI's own login \(claude auth login\) while the guide was shown; observed: /;
  const reasons: string[] = [];
  const verdict = (input: Partial<Parameters<typeof loginVerdict>[0]>) => {
    const { failure } = loginVerdict({ ...base, seen: [], ...input });
    reasons.push(failure);
    return failure;
  };

  // Proven by the container's ImageDigest.
  const byDigest = login({ id: '7'.repeat(64), image: CUR_IMAGE, digest: D2 });
  const rs = verdict({ seen: [byDigest], current: { digest: await mainDigest(ghcr(D2)) } });
  match(rs, r611);
  equal(rs.startsWith('run state:'), false, rs);
  match(
    rs,
    /; observed: container 777777777777 .*: image id differs from the Jobs' image id aaaaaaaaaaaa within 60 s \(GHCR :main is sha256:2+, nibfin-host runs sha256:1+; login candidate container 777777777777 image ghcr\.io\/taco3064\/nibfin:main \(sha256:2+, id dddddddddddd\) .* is from the current :main, not from the Jobs' image ghcr\.io\/taco3064\/nibfin@sha256:1+\)$/,
  );
  // Proven by the local image id of ghcr.io/taco3064/nibfin@<current>, with a platform digest.
  const byId = login({ id: '8'.repeat(64), image: CUR_IMAGE, digest: D3 });
  const rsId = verdict({ seen: [byId], current: { digest: D2, imageId: `sha256:${CUR_IMAGE}` } });
  match(rsId, r611);
  equal(rsId.startsWith('run state:'), false, rsId);
  match(
    rsId,
    /observed: container 888888888888 .* within 60 s \(GHCR :main is sha256:2+, nibfin-host runs sha256:1+; login candidate container 888888888888 image ghcr\.io\/taco3064\/nibfin:main \(sha256:3+, id dddddddddddd\) .* is from the current :main, not from the Jobs' image /,
  );

  // From neither the Jobs' image nor the current :main.
  const other = login({ id: '9'.repeat(64), image: OTHER_IMAGE, digest: D3 });
  const neither = verdict({ seen: [other], current: { digest: D2, imageId: CUR_IMAGE } });
  match(neither, r611);
  match(
    neither,
    /observed: container 999999999999 .*: image id differs .* within 60 s \(GHCR :main is sha256:2+, nibfin-host runs sha256:1+; no login candidate is from it\)$/,
  );
  // Current image not present locally and the digest differs: no candidate is proven from it.
  match(verdict({ seen: [byId], current: { digest: D2 } }), r611);

  // :main has not moved.
  const still = verdict({ seen: [byDigest], current: { digest: await mainDigest(ghcr(D1)) } });
  match(still, r611);
  match(still, /observed: container 777777777777 .* within 60 s$/);

  // GHCR cannot be read.
  const error = await mainDigest(ghcr(null)).then(
    () => '',
    (e: Error) => e.message,
  );
  const unread = verdict({ seen: [other], current: { error } });
  match(unread, r611);
  match(
    unread,
    /observed: container 999999999999 .* within 60 s \(GHCR :main could not be read to rule out a newer image: GHCR HEAD taco3064\/nibfin:main returned 404\)$/,
  );

  // From the current image but not login-shaped.
  const status = login({
    id: '6'.repeat(64),
    image: CUR_IMAGE,
    digest: D2,
    stdin: false,
    cmd: ['claude', 'auth', 'status'],
  });
  const notLogin = verdict({ seen: [status], current: { digest: D2, imageId: CUR_IMAGE } });
  match(notLogin, r611);
  match(notLogin, /container 666666666666 .*not interactive, not the CLI's own login/);

  // Nothing seen.
  equal(
    verdict({ waitText: 'before the command exited' }),
    `R6.11: expected an interactive container from the Jobs' image ${ref} running the CLI's own login (claude auth login) while the guide was shown; observed: no running container mounting nibfin-home-claude before the command exited`,
  );

  for (const r of reasons) equal(/secret|OPENAI_API_KEY|PATH=/.test(r), false, r);
});

test('parseIds reads podman ps --no-trunc --format {{.ID}} output', () => {
  deepEqual(parseIds(`${'a'.repeat(64)}\n\n  ${'b'.repeat(64)}  \n`), ['a'.repeat(64), 'b'.repeat(64)]);
  deepEqual(parseIds(''), []);
  deepEqual(parseIds('\n'), []);
});

test('login-command: start, window and read-back checks (Proposal R5.34, R8.27)', () => {
  const status = (slots: { provider: string; total: number; busy: number }[], link = 'connected') =>
    parseHostStatus(
      JSON.stringify({
        host: { nibfinHost: { installed: true, service: 'active', link: { state: link }, slots, jobs: [] } },
        nibfin: { path: '/p', host: 'present' },
      }),
    );
  const scripted = status([{ provider: 'scripted', total: 4, busy: 0 }]);
  const onClaude = status([{ provider: 'claude', total: 4, busy: 0 }]);
  const unreadable = parseHostStatus(JSON.stringify({ host: {}, nibfin: { path: '/p', host: 'present' } }));
  const loggedIn = { providers: [{ provider: 'claude', loggedIn: true }] };
  const loggedOut = { providers: [{ provider: 'claude', loggedIn: false }] };

  // 0 claude slots on a scripted host is the gate state the refusal check needs.
  equal(startProblem(scripted, loggedIn), undefined);
  match(startProblem(onClaude, loggedIn) ?? '', /shows claude on this host.s station \(4 concurrent job/);
  match(startProblem(scripted, loggedOut) ?? '', /not report claude logged in/);
  match(startProblem(unreadable, loggedIn) ?? '', /no readable nibfin-host station/);

  equal(windowProblem(onClaude), undefined);
  match(windowProblem(scripted) ?? '', /no claude on this host.s station/);
  equal(
    windowProblem(
      status([
        { provider: 'claude', total: 2, busy: 0 },
        { provider: 'other', total: 1, busy: 0 },
      ]),
    ),
    undefined,
  );

  deepEqual(readBackProblems(scripted, loggedIn, true), []);
  deepEqual(readBackProblems(scripted, loggedOut, true), ['claude is no longer logged in']);
  const down = status([{ provider: 'scripted', total: 4, busy: 0 }], 'disconnected');
  match(readBackProblems(down, loggedIn, true)[0] ?? '', /was serving before but/);
  deepEqual(readBackProblems(down, loggedIn, false), []);
});
